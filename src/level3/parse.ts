// NEXRAD Level III (WSR-88D RPG product) decoder.
// Implements the message header, product description block, bzip2-compressed
// symbology blocks, and the image packets used by the gridded/radial products:
//   packet 16      digital radial data array (8-bit, super-res)
//   packet 0xAF1F  run-length-encoded radials (16-level legacy products)
//   packet 0xBA0F / 0xBA07  run-length-encoded raster (composite products)
// Reference: NWS ICD for the RPG to Class 1 User (2620001).

import { bunzip } from './bunzip.ts';

export interface L3Base {
  code: number;
  lat: number;
  lon: number;
  heightFt: number;
  opMode: number;
  vcp: number;
  volumeTime: number; // epoch ms
  genTime: number;
  elevNum: number;
  /** product-dependent parameters p1..p10 (signed halfwords) */
  p: number[];
  /** threshold halfwords 31..46 (raw, unsigned) */
  thr: number[];
}

export interface L3Radial extends L3Base {
  kind: 'radial';
  elevAngle: number; // degrees
  nRadials: number; // uniform rows covering 360°
  nBins: number;
  firstBin: number;
  gateKm: number;
  /** true when the product reports no data (e.g. "No precipitation detected") */
  empty?: boolean;
  /** nRadials * nBins codes, row r covers azimuth [r*360/nRadials, (r+1)*360/nRadials) */
  data: Uint8Array;
}

export interface L3Raster extends L3Base {
  kind: 'raster';
  nRows: number;
  nCols: number;
  cellKm: number;
  /** offset of grid's upper-left corner from the radar, in km (x east, y south) */
  x0Km: number;
  y0Km: number;
  data: Uint8Array; // nRows * nCols, row 0 = northernmost
}

export type L3Product = L3Radial | L3Raster;

const COMPRESSED_CODES = new Set([
  32, 94, 99, 134, 135, 138, 149, 152, 153, 154, 155, 159, 161, 163, 165, 167, 168, 170, 172, 173, 174, 175,
  176, 177, 178, 179, 180, 182, 186, 193, 195, 202,
]);

/** Gate spacing in km for products whose header range-scale is not meaningful. */
const GATE_OVERRIDE: Record<number, number> = {
  153: 0.25, 154: 0.25, 155: 0.25, 159: 0.25, 161: 0.25, 163: 0.25, 165: 0.25, 177: 0.25,
  94: 1, 99: 0.25, 134: 1, 135: 1, 138: 1, 32: 1, 170: 0.25, 172: 0.25, 173: 0.25, 174: 0.25, 175: 0.25,
  19: 1, 20: 2, 27: 1, 56: 1, 78: 2, 79: 2, 80: 2, 169: 2, 171: 2, 30: 1, 25: 0.25, 28: 0.25,
  180: 0.15, 182: 0.15, 186: 0.3, 181: 0.15, 183: 0.15,
};

function findMessageStart(buf: Uint8Array): number {
  // Products usually carry a WMO header ("SDUS53 KDMX 180123\r\r\nN0BDMX\r\r\n"),
  // sometimes preceded by an SOH + sequence line. The binary message starts
  // right after the AWIPS id line.
  const isText = buf[0] === 0x01 || (buf[0] >= 0x41 && buf[0] <= 0x5a);
  if (!isText) return 0;
  let last = 0;
  for (let i = 0; i < Math.min(buf.length - 3, 80); i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0d && buf[i + 2] === 0x0a) {
      last = i + 3;
      // The binary header begins with a small product code (< 256) => high byte 0
      if (buf[last] === 0x00 && buf[last + 18] === 0xff && buf[last + 19] === 0xff) return last;
    }
  }
  return last;
}

export function parseLevel3(input: ArrayBuffer | Uint8Array): L3Product {
  let buf = input instanceof Uint8Array ? input : new Uint8Array(input);
  const start = findMessageStart(buf);
  buf = buf.subarray(start);
  let dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const hw = (n: number) => dv.getInt16((n - 1) * 2); // 1-indexed halfword, signed
  const uhw = (n: number) => dv.getUint16((n - 1) * 2);
  const int32 = (n: number) => dv.getInt32((n - 1) * 2);

  const code = hw(1);
  if (hw(10) !== -1) throw new Error('Bad product description block divider');

  const p = [hw(27), hw(28), hw(30), hw(47), hw(48), hw(49), hw(50), hw(51), hw(52), hw(53)];
  const thr: number[] = [];
  for (let i = 31; i <= 46; i++) thr.push(uhw(i));

  const base: L3Base = {
    code,
    lat: int32(11) / 1000,
    lon: int32(13) / 1000,
    heightFt: hw(15),
    opMode: hw(17),
    vcp: hw(18),
    volumeTime: ((uhw(21) - 1) * 86400 + (dv.getUint32(42) >>> 0)) * 1000,
    genTime: ((uhw(24) - 1) * 86400 + (dv.getUint32(48) >>> 0)) * 1000,
    elevNum: hw(29),
    p,
    thr,
  };

  const symOffset = int32(55) * 2;

  // bzip2-compressed payload: everything after the 120-byte header+PDB.
  if (COMPRESSED_CODES.has(code) && uhw(51) === 1) {
    const out = bunzip(buf.subarray(120));
    const merged = new Uint8Array(120 + out.length);
    merged.set(buf.subarray(0, 120), 0);
    merged.set(out, 120);
    buf = merged;
    dv = new DataView(buf.buffer);
  }

  if (symOffset === 0) throw new Error(`Product ${code} has no symbology block`);
  let o = symOffset;
  if (dv.getInt16(o) !== -1 || dv.getInt16(o + 2) !== 1) throw new Error('Bad symbology block header');
  const nLayers = dv.getInt16(o + 8);
  o += 10;

  for (let layer = 0; layer < nLayers; layer++) {
    if (dv.getInt16(o) !== -1) break;
    const layerLen = dv.getInt32(o + 2);
    let po = o + 6;
    const layerEnd = po + layerLen;
    while (po < layerEnd) {
      const pcode = dv.getUint16(po);
      if (pcode === 16) return decodeDigitalRadial(dv, po, base);
      if (pcode === 0xaf1f) return decodeRleRadial(dv, po, base);
      if (pcode === 0xba0f || pcode === 0xba07) return decodeRaster(dv, po, base);
      if (pcode === 28) return decodeGenericRadial(dv, po, base);
      // Skip unknown packet: generic packets carry their byte length in hw2
      const len = dv.getUint16(po + 2);
      po += 4 + len;
    }
    o = layerEnd;
  }
  // Products such as accumulations carry only a text packet ("No precipitation
  // detected") when there is nothing to show: return an empty image.
  return {
    ...base,
    kind: 'radial',
    elevAngle: 0,
    nRadials: 360,
    nBins: 1,
    firstBin: 0,
    gateKm: 1,
    data: new Uint8Array(360),
    empty: true,
  };
}

function gateFor(base: L3Base, scaleRaw: number): number {
  return GATE_OVERRIDE[base.code] ?? (scaleRaw > 0 ? scaleRaw / 1000 : 1);
}

function elevationFor(base: L3Base): number {
  // p3 (halfword 30) holds the elevation angle * 10 for elevation-based products.
  const e = base.p[2] / 10;
  return e > -1 && e < 30 ? e : 0.5;
}

interface RawRadial {
  az: number;
  width: number;
  bins: Uint8Array;
}

function toUniform(radials: RawRadial[], nBins: number): { data: Uint8Array; nRadials: number } {
  let minW = 999;
  for (const r of radials) if (r.width > 0.05 && r.width < minW) minW = r.width;
  const nRadials = minW < 0.75 ? 720 : 360;
  const step = 360 / nRadials;
  const data = new Uint8Array(nRadials * nBins);
  // Paint each radial into the uniform rows it overlaps (by center).
  for (const r of radials) {
    const w = r.width > 0.05 ? r.width : step;
    const a0 = r.az;
    const a1 = r.az + w;
    let i0 = Math.round(a0 / step);
    let i1 = Math.round(a1 / step);
    if (i1 <= i0) i1 = i0 + 1;
    for (let i = i0; i < i1; i++) {
      const row = ((i % nRadials) + nRadials) % nRadials;
      data.set(r.bins.subarray(0, nBins), row * nBins);
    }
  }
  return { data, nRadials };
}

function decodeDigitalRadial(dv: DataView, o: number, base: L3Base): L3Radial {
  const firstBin = dv.getInt16(o + 2);
  const nBins = dv.getInt16(o + 4);
  const scale = dv.getInt16(o + 10);
  const nRad = dv.getInt16(o + 12);
  o += 14;
  const radials: RawRadial[] = [];
  const u8 = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
  for (let r = 0; r < nRad; r++) {
    const nBytes = dv.getInt16(o);
    const az = dv.getInt16(o + 2) / 10;
    const width = dv.getInt16(o + 4) / 10;
    o += 6;
    const bins = new Uint8Array(nBins);
    bins.set(u8.subarray(o, o + Math.min(nBytes, nBins)));
    o += nBytes + (nBytes & 1);
    radials.push({ az, width, bins });
  }
  const { data, nRadials } = toUniform(radials, nBins);
  return {
    ...base,
    kind: 'radial',
    elevAngle: elevationFor(base),
    nRadials,
    nBins,
    firstBin,
    gateKm: gateFor(base, scale),
    data,
  };
}

function decodeRleRadial(dv: DataView, o: number, base: L3Base): L3Radial {
  const firstBin = dv.getInt16(o + 2);
  const nBins = dv.getInt16(o + 4);
  const scale = dv.getInt16(o + 10);
  const nRad = dv.getInt16(o + 12);
  o += 14;
  const radials: RawRadial[] = [];
  for (let r = 0; r < nRad; r++) {
    const nHalf = dv.getInt16(o);
    const az = dv.getInt16(o + 2) / 10;
    const width = dv.getInt16(o + 4) / 10;
    o += 6;
    const bins = new Uint8Array(nBins);
    let b = 0;
    for (let k = 0; k < nHalf * 2; k++) {
      const v = dv.getUint8(o + k);
      const run = v >> 4;
      const color = v & 0x0f;
      for (let q = 0; q < run && b < nBins; q++) bins[b++] = color;
    }
    o += nHalf * 2;
    radials.push({ az, width, bins });
  }
  const { data, nRadials } = toUniform(radials, nBins);
  return {
    ...base,
    kind: 'radial',
    elevAngle: elevationFor(base),
    nRadials,
    nBins,
    firstBin,
    gateKm: gateFor(base, scale),
    data,
  };
}

function decodeRaster(dv: DataView, o: number, base: L3Base): L3Raster {
  const iStart = dv.getInt16(o + 6);
  const jStart = dv.getInt16(o + 8);
  const xScale = dv.getInt16(o + 10);
  const nRows = dv.getInt16(o + 18);
  o += 22;
  const rows: Uint8Array[] = [];
  let nCols = 0;
  for (let r = 0; r < nRows; r++) {
    const nBytes = dv.getInt16(o);
    o += 2;
    const row: number[] = [];
    for (let k = 0; k < nBytes; k++) {
      const v = dv.getUint8(o + k);
      const run = v >> 4;
      const color = v & 0x0f;
      for (let q = 0; q < run; q++) row.push(color);
    }
    o += nBytes;
    nCols = Math.max(nCols, row.length);
    rows.push(Uint8Array.from(row));
  }
  const data = new Uint8Array(nRows * nCols);
  rows.forEach((row, r) => data.set(row, r * nCols));
  // Raster products are 1 km (NCR) or 4 km (NET/NVL) cells; i/j start are
  // expressed in units of 1/4 km relative to the radar for 4 km products.
  const cellKm = xScale > 0 ? xScale : 1;
  const x0Km = iStart * cellKm;
  const y0Km = jStart * cellKm;
  return { ...base, kind: 'raster', nRows, nCols, cellKm, x0Km, y0Km, data };
}

/** Packet 28: XDR-encoded generic radial product (e.g. DPR, product 176). */
function decodeGenericRadial(dv: DataView, o: number, base: L3Base): L3Radial {
  let x = o + 8;
  const int = () => { const v = dv.getInt32(x); x += 4; return v; };
  const flt = () => { const v = dv.getFloat32(x); x += 4; return v; };
  const str = () => { const n = int(); x += (n + 3) & ~3; };
  const params = () => {
    const n = int();
    int();
    for (let i = 0; i < n; i++) { str(); str(); if (i < n - 1) int(); }
  };
  str(); str(); // name, description
  int(); int(); int(); // code, type, product time
  str(); // radar name
  flt(); flt(); flt(); // lat, lon, height
  int(); int(); // volume time, elevation time
  const elev = flt();
  int(); int(); int(); int(); int(); int(); // vol num, op mode, vcp, elev num, compression, size
  params();
  const nComp = int();
  int();
  for (let c = 0; c < nComp; c++) {
    const type = int();
    if (type !== 1) throw new Error('Generic product: unsupported component ' + type);
    str(); // description
    const gateKm = flt() / 1000;
    const firstKm = flt() / 1000;
    params();
    const nRad = int();
    const radials: RawRadial[] = [];
    let nBins = 0;
    for (let r = 0; r < nRad; r++) {
      const az = flt();
      flt(); // elevation
      const width = flt();
      const bins = int();
      str(); // attributes
      const n = int();
      nBins = Math.max(nBins, n);
      const arr = new Uint8Array(n);
      for (let k = 0; k < n; k++) {
        const raw = int();
        // DPR: rate in 1/1000 in/hr -> level 2 + hundredths of in/hr (0 = none)
        if (raw > 0) arr[k] = Math.min(255, 2 + Math.round(raw / 10));
      }
      void bins;
      radials.push({ az, width, bins: arr });
    }
    const { data, nRadials } = toUniform(radials, nBins);
    return {
      ...base,
      code: 176,
      kind: 'radial',
      elevAngle: elev,
      nRadials,
      nBins,
      firstBin: Math.round(firstKm / gateKm),
      gateKm,
      data,
    };
  }
  throw new Error('Generic product without radial component');
}
