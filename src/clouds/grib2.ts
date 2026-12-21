// A minimal GRIB2 reader for one message on a regular lat/lon grid (template 3.0) packed
// with complex packing and spatial differencing (template 5.3), as NCEP's GFS 0.25°
// files are. No bitmap is supported (GFS cloud fields have none).

export interface Grib2Field {
  ni: number; // columns (longitudes)
  nj: number; // rows (latitudes)
  lat1: number; // degrees, first row
  lon1: number; // degrees, first column
  di: number; // degrees between columns
  dj: number; // degrees between rows (sign: + when rows run south → north)
  values: Float32Array; // row-major, ni × nj
}

/** sign-and-magnitude integer, as GRIB2 stores signed numbers */
function sm(v: number, bits: number) {
  const s = 2 ** (bits - 1);
  return v >= s ? -(v - s) : v;
}

class Bits {
  pos = 0; // in bits
  constructor(private b: Uint8Array, start: number) {
    this.pos = start * 8;
  }
  read(n: number): number {
    let v = 0;
    for (let k = 0; k < n; k++) {
      const p = this.pos++;
      v = v * 2 + ((this.b[p >> 3] >> (7 - (p & 7))) & 1);
    }
    return v;
  }
  align() {
    this.pos = (this.pos + 7) & ~7;
  }
}

export function decodeGrib2(buf: ArrayBuffer): Grib2Field {
  const b = new Uint8Array(buf);
  const dv = new DataView(buf);
  if (String.fromCharCode(b[0], b[1], b[2], b[3]) !== 'GRIB') throw new Error('not GRIB');
  let o = 16;
  let grid: Omit<Grib2Field, 'values'> | null = null;
  let s5 = -1;
  let s7 = -1;
  let s7len = 0;
  let bitmap = 255;
  while (o + 4 < b.length) {
    if (b[o] === 0x37 && b[o + 1] === 0x37 && b[o + 2] === 0x37 && b[o + 3] === 0x37) break;
    const len = dv.getUint32(o);
    const n = b[o + 4];
    if (n === 3) {
      if (dv.getUint16(o + 12) !== 0) throw new Error('GRIB2: grid template ' + dv.getUint16(o + 12));
      const ni = dv.getUint32(o + 30);
      const nj = dv.getUint32(o + 34);
      const lat1 = sm(dv.getUint32(o + 46), 32) / 1e6;
      const lon1 = sm(dv.getUint32(o + 50), 32) / 1e6;
      const lat2 = sm(dv.getUint32(o + 55), 32) / 1e6;
      const di = dv.getUint32(o + 63) / 1e6;
      const djAbs = dv.getUint32(o + 67) / 1e6;
      grid = { ni, nj, lat1, lon1, di, dj: lat2 >= lat1 ? djAbs : -djAbs };
    } else if (n === 5) s5 = o;
    else if (n === 6) bitmap = b[o + 5];
    else if (n === 7) {
      s7 = o + 5;
      s7len = len - 5;
    }
    o += len;
  }
  if (!grid || s5 < 0 || s7 < 0) throw new Error('GRIB2: incomplete message');
  if (bitmap !== 255) throw new Error('GRIB2: bitmaps are not supported');
  const npts = dv.getUint32(s5 + 5);
  const tmpl = dv.getUint16(s5 + 9);
  if (tmpl !== 3 && tmpl !== 2) throw new Error('GRIB2: data template ' + tmpl);
  const R = dv.getFloat32(s5 + 11);
  const E = sm(dv.getUint16(s5 + 15), 16);
  const D = sm(dv.getUint16(s5 + 17), 16);
  const nbits = b[s5 + 19];
  const missMgmt = b[s5 + 22];
  if (missMgmt !== 0) throw new Error('GRIB2: missing-value management is not supported');
  const NG = dv.getUint32(s5 + 31);
  const refW = b[s5 + 35];
  const bitsW = b[s5 + 36];
  const refL = dv.getUint32(s5 + 37);
  const incL = b[s5 + 41];
  const lastL = dv.getUint32(s5 + 42);
  const bitsL = b[s5 + 46];
  const order = tmpl === 3 ? b[s5 + 47] : 0;
  const extra = tmpl === 3 ? b[s5 + 48] : 0;

  const bits = new Bits(b.subarray(0, s7 + s7len), s7);
  const first: number[] = [];
  let minsd = 0;
  if (order > 0) {
    for (let k = 0; k < order; k++) first.push(sm(bits.read(extra * 8), extra * 8));
    minsd = sm(bits.read(extra * 8), extra * 8);
  }
  const gref = new Uint32Array(NG);
  for (let g = 0; g < NG; g++) gref[g] = bits.read(nbits);
  bits.align();
  const gw = new Uint8Array(NG);
  for (let g = 0; g < NG; g++) gw[g] = refW + bits.read(bitsW);
  bits.align();
  const gl = new Uint32Array(NG);
  for (let g = 0; g < NG; g++) gl[g] = refL + incL * bits.read(bitsL);
  gl[NG - 1] = lastL;
  bits.align();

  const x = new Float64Array(npts);
  let k = 0;
  for (let g = 0; g < NG; g++) {
    const w = gw[g];
    const r = gref[g];
    for (let m = 0; m < gl[g] && k < npts; m++) x[k++] = r + (w ? bits.read(w) : 0);
  }
  // undo the spatial differencing
  if (order === 1) {
    x[0] = first[0];
    for (let i = 1; i < npts; i++) x[i] = x[i] + minsd + x[i - 1];
  } else if (order === 2) {
    x[0] = first[0];
    x[1] = first[1];
    for (let i = 2; i < npts; i++) x[i] = x[i] + minsd + 2 * x[i - 1] - x[i - 2];
  }
  const values = new Float32Array(npts);
  const e2 = 2 ** E;
  const d10 = 10 ** -D;
  for (let i = 0; i < npts; i++) values[i] = (R + x[i] * e2) * d10;
  return { ...grid, values };
}
