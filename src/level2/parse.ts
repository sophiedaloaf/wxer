// NEXRAD Level II (Archive II, message 31) decoding and volume assembly.
//
// File layout: a 24-byte volume header ("AR2V0006.NNN" + date/time + ICAO),
// then LDM records, each a big-endian int32 length (negative on the last
// record) followed by one bzip2 stream. Decompressed, a record is a run of
// messages, each preceded by a 12-byte CTM header; message 31 is variable
// length (size field = halfwords) and everything else sits in 2432-byte slots.

import { bunzip } from '../level3/bunzip.ts';

/** Moments we keep, normalized to one byte each (0 = no data, 1 = range folded). */
export const MOMENTS = ['REF', 'VEL', 'ZDR', 'RHO'] as const;
export type Moment = (typeof MOMENTS)[number];

/** Byte encoding of each normalized moment: value = (code - offset) / scale. */
export const ENCODING: Record<Moment, { scale: number; offset: number }> = {
  REF: { scale: 2, offset: 66 }, // dBZ, 0.5 dB steps from -32
  VEL: { scale: 2, offset: 129 }, // m/s, 0.5 m/s steps
  ZDR: { scale: 16, offset: 128 }, // dB, 1/16 dB steps over ±7.9
  RHO: { scale: 300, offset: -60.5 }, // correlation coefficient
};

export function decodeValue(m: Moment, code: number): number {
  const e = ENCODING[m];
  return (code - e.offset) / e.scale;
}

/** Split a Level II file into its bzip2 records. */
export function splitRecords(buf: Uint8Array): { start: number; end: number }[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out: { start: number; end: number }[] = [];
  let pos = 24;
  while (pos + 4 <= buf.length) {
    const n = Math.abs(dv.getInt32(pos));
    pos += 4;
    if (!n || pos + n > buf.length) break;
    out.push({ start: pos, end: pos + n });
    pos += n;
  }
  return out;
}

export interface MomentPack {
  gates: Uint16Array;
  firstKm: Float32Array;
  gateKm: Float32Array;
  offs: Uint32Array;
  data: Uint8Array;
}

/** All radials of one record, packed into typed arrays for cheap transfer. */
export interface RadialPack {
  n: number;
  /** per radial: elevNum, elevAngle, azimuth, azSpacing (deg), epoch ms, highest speed it can tell (m/s, 0: unknown) */
  hdr: Float64Array;
  moments: Partial<Record<Moment, MomentPack>>;
  site?: { lat: number; lon: number; heightM: number; vcp: number };
}

export const HDR = 6;

/** Decompress and parse one record. */
export function parseRecord(compressed: Uint8Array): RadialPack {
  const raw = bunzip(compressed);
  const d = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const hdr: number[] = [];
  const acc: Record<string, { gates: number[]; first: number[]; gate: number[]; offs: number[]; chunks: Uint8Array[]; len: number }> = {};
  let site: RadialPack['site'];
  let n = 0;
  let p = 0;
  while (p + 28 <= raw.length) {
    const size = d.getUint16(p + 12);
    const type = raw[p + 15];
    if (type !== 31) {
      p += 2432;
      continue;
    }
    const next = p + 12 + size * 2;
    if (size < 30 || next > raw.length) break;
    const b = p + 28;
    const ms = d.getUint32(b + 4);
    const date = d.getUint16(b + 8);
    const az = d.getFloat32(b + 12);
    const azSp = raw[b + 20] === 1 ? 0.5 : 1;
    const elevNum = raw[b + 22];
    const elev = d.getFloat32(b + 24);
    const nb = Math.min(10, d.getUint16(b + 30));
    let any = false;
    let nyq = 0;
    for (let i = 0; i < nb; i++) {
      const bp = b + d.getUint32(b + 32 + i * 4);
      if (bp + 28 > next) continue;
      const kind = raw[bp];
      const name = String.fromCharCode(raw[bp + 1], raw[bp + 2], raw[bp + 3]);
      if (kind === 0x52 && name === 'VOL' && !site) {
        site = {
          lat: d.getFloat32(bp + 8),
          lon: d.getFloat32(bp + 12),
          heightM: d.getInt16(bp + 16) + d.getUint16(bp + 18),
          vcp: d.getUint16(bp + 40),
        };
        continue;
      }
      if (kind === 0x52 && name === 'RAD') nyq = d.getInt16(bp + 16) / 100;
      if (kind !== 0x44 || !(MOMENTS as readonly string[]).includes(name)) continue;
      const m = name as Moment;
      const gates = d.getUint16(bp + 8);
      const first = d.getUint16(bp + 10) / 1000;
      const gate = d.getUint16(bp + 12) / 1000;
      const word = raw[bp + 19];
      const scale = d.getFloat32(bp + 20);
      const offset = d.getFloat32(bp + 24);
      if (!gates || !gate || !scale || bp + 28 + (gates * word) / 8 > next) continue;
      const enc = ENCODING[m];
      const out = new Uint8Array(gates);
      const src = bp + 28;
      const same = word === 8 && scale === enc.scale && offset === enc.offset;
      if (same) out.set(raw.subarray(src, src + gates));
      else
        for (let g = 0; g < gates; g++) {
          const r = word === 16 ? d.getUint16(src + g * 2) : raw[src + g];
          if (r < 2) {
            out[g] = r;
            continue;
          }
          const v = (r - offset) / scale;
          const c = Math.round(v * enc.scale + enc.offset);
          out[g] = c < 2 ? 2 : c > 255 ? 255 : c;
        }
      const a = (acc[m] ??= { gates: [], first: [], gate: [], offs: [], chunks: [], len: 0 });
      // pad radials that lack this moment so indices line up with hdr
      while (a.gates.length < n) {
        a.gates.push(0);
        a.first.push(0);
        a.gate.push(0);
        a.offs.push(a.len);
      }
      a.gates.push(gates);
      a.first.push(first);
      a.gate.push(gate);
      a.offs.push(a.len);
      a.chunks.push(out);
      a.len += gates;
      any = true;
    }
    if (any) {
      hdr.push(elevNum, elev, az, azSp, (date - 1) * 86400000 + ms, nyq);
      n++;
    }
    p = next;
  }
  const moments: RadialPack['moments'] = {};
  for (const [m, a] of Object.entries(acc)) {
    while (a.gates.length < n) {
      a.gates.push(0);
      a.first.push(0);
      a.gate.push(0);
      a.offs.push(a.len);
    }
    const data = new Uint8Array(a.len);
    let o = 0;
    for (const c of a.chunks) {
      data.set(c, o);
      o += c.length;
    }
    moments[m as Moment] = {
      gates: Uint16Array.from(a.gates),
      firstKm: Float32Array.from(a.first),
      gateKm: Float32Array.from(a.gate),
      offs: Uint32Array.from(a.offs),
      data,
    };
  }
  return { n, hdr: Float64Array.from(hdr), moments, site };
}

// ---------------------------------------------------------------------------
// Volume assembly

export const ROWS = 720; // 0.5° azimuth rows
export const GATE0_KM = 2.125;
export const GATE_KM = 0.25;

export interface VolumeMoment {
  /** gates per row */
  width: number;
  /** [tilt][row][gate] */
  data: Uint8Array;
  /** velocity: the highest speed each tilt can tell, m/s (faster wraps around; 0: unknown) */
  nyq?: number[];
}

export interface Volume {
  site: string;
  lat: number;
  lon: number;
  /** antenna height above sea level, meters */
  antennaM: number;
  vcp: number;
  /** volume start, epoch ms */
  time: number;
  /** elevation angle of each tilt (degrees, ascending) */
  tilts: number[];
  /** scan start time per tilt, epoch ms */
  tiltTimes: number[];
  moments: Partial<Record<Moment, VolumeMoment>>;
  maxRangeKm: number;
}

interface Cut {
  elevNum: number;
  angles: number[];
  radials: { pack: RadialPack; i: number }[];
  gates: Partial<Record<Moment, number>>;
  t0: number;
}

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s[s.length >> 1];
};

export function assembleVolume(site: string, packs: RadialPack[]): Volume {
  const cuts = new Map<number, Cut>();
  let meta: RadialPack['site'];
  for (const pack of packs) {
    meta ??= pack.site;
    for (let i = 0; i < pack.n; i++) {
      const h = i * HDR;
      const en = pack.hdr[h];
      let c = cuts.get(en);
      if (!c) cuts.set(en, (c = { elevNum: en, angles: [], radials: [], gates: {}, t0: pack.hdr[h + 4] }));
      c.angles.push(pack.hdr[h + 1]);
      c.radials.push({ pack, i });
      c.t0 = Math.min(c.t0, pack.hdr[h + 4]);
      for (const m of MOMENTS) {
        const g = pack.moments[m]?.gates[i] ?? 0;
        if (g > (c.gates[m] ?? 0)) c.gates[m] = g;
      }
    }
  }
  if (!meta) throw new Error('Level II: no site metadata');
  // Cluster cuts by elevation: split cuts (surveillance + Doppler) and SAILS
  // repeats of the same angle become one tilt.
  const list = [...cuts.values()]
    .filter((c) => c.radials.length > 100)
    .map((c) => ({ c, angle: median(c.angles) }))
    .sort((a, b) => a.angle - b.angle);
  const tiltsCuts: { angle: number; cuts: Cut[] }[] = [];
  for (const { c, angle } of list) {
    const last = tiltsCuts[tiltsCuts.length - 1];
    if (last && angle - last.angle < 0.2) {
      last.cuts.push(c);
      last.angle = (last.angle * (last.cuts.length - 1) + angle) / last.cuts.length;
    } else tiltsCuts.push({ angle, cuts: [c] });
  }
  const T = tiltsCuts.length;
  const moments: Volume['moments'] = {};
  let maxRange = 0;
  for (const m of MOMENTS) {
    // best cut per tilt: most gates; on a tie prefer the latest (freshest SAILS)
    const pick = tiltsCuts.map(({ cuts: cs }) =>
      cs.filter((c) => c.gates[m]).sort((a, b) => b.gates[m]! - a.gates[m]! || b.t0 - a.t0)[0],
    );
    if (!pick.some(Boolean)) continue;
    let width = 0;
    for (const c of pick) if (c) width = Math.max(width, c.gates[m]!);
    const data = new Uint8Array(T * ROWS * width);
    const filled = new Uint8Array(T * ROWS);
    pick.forEach((c, t) => {
      if (!c) return;
      for (const { pack, i } of c.radials) {
        const mp = pack.moments[m];
        if (!mp || !mp.gates[i]) continue;
        const az = pack.hdr[i * HDR + 2];
        const sp = pack.hdr[i * HDR + 3];
        const r0 = Math.floor((((az - sp / 2) % 360) + 360) % 360 / 0.5 + 0.5);
        const nRows = Math.round(sp / 0.5);
        const gates = mp.gates[i];
        const off = mp.offs[i];
        const first = mp.firstKm[i];
        const gk = mp.gateKm[i];
        const direct = Math.abs(first - GATE0_KM) < 1e-3 && Math.abs(gk - GATE_KM) < 1e-3;
        for (let k = 0; k < nRows; k++) {
          const row = (r0 + k) % ROWS;
          const base = (t * ROWS + row) * width;
          if (direct) data.set(mp.data.subarray(off, off + Math.min(gates, width)), base);
          else
            for (let g = 0; g < width; g++) {
              const src = Math.round((GATE0_KM + g * GATE_KM - first) / gk);
              if (src >= 0 && src < gates) data[base + g] = mp.data[off + src];
            }
          filled[t * ROWS + row] = 1;
        }
        maxRange = Math.max(maxRange, first + gates * gk);
      }
      // patch single missing rows from a neighbour
      for (let r = 0; r < ROWS; r++) {
        if (filled[t * ROWS + r]) continue;
        const nb = filled[t * ROWS + ((r + 1) % ROWS)] ? (r + 1) % ROWS : filled[t * ROWS + ((r + ROWS - 1) % ROWS)] ? (r + ROWS - 1) % ROWS : -1;
        if (nb >= 0) data.copyWithin((t * ROWS + r) * width, (t * ROWS + nb) * width, (t * ROWS + nb + 1) * width);
      }
    });
    moments[m] = { width, data };
    if (m === 'VEL') moments[m].nyq = pick.map((c) => (c ? median(c.radials.map(({ pack, i }) => pack.hdr[i * HDR + 5])) : 0));
  }
  const tiltTimes = tiltsCuts.map(({ cuts: cs }) => Math.min(...cs.map((c) => c.t0)));
  return {
    site,
    lat: meta.lat,
    lon: meta.lon,
    antennaM: meta.heightM,
    vcp: meta.vcp,
    time: Math.min(...tiltTimes),
    tilts: tiltsCuts.map((t) => +t.angle.toFixed(2)),
    tiltTimes,
    moments,
    maxRangeKm: maxRange,
  };
}

// ---------------------------------------------------------------------------
// Geometry shared by the CPU sampler (cross-sections) and the shader.

export const RE_KM = 6371 * (4 / 3);
const DEG = Math.PI / 180;

export const LOOKUP_MIN = -1; // degrees
export const LOOKUP_STEP = 0.01;
export const LOOKUP_N = 2400; // -1° .. 23°

/**
 * Elevation-angle → fractional tilt index table. Between two tilts the index
 * interpolates linearly; within half a beamwidth outside the lowest/highest
 * tilt it clamps; elsewhere it is -1 (no coverage).
 */
export function tiltLookup(tilts: number[], halfBeam = 0.5): Float32Array {
  const out = new Float32Array(LOOKUP_N).fill(-1);
  const T = tilts.length;
  for (let k = 0; k < LOOKUP_N; k++) {
    const e = LOOKUP_MIN + k * LOOKUP_STEP;
    if (e < tilts[0] - halfBeam || e > tilts[T - 1] + halfBeam) continue;
    if (e <= tilts[0]) out[k] = 0;
    else if (e >= tilts[T - 1]) out[k] = T - 1;
    else {
      let i = 0;
      while (tilts[i + 1] < e) i++;
      out[k] = i + (e - tilts[i]) / (tilts[i + 1] - tilts[i]);
    }
  }
  return out;
}

/** Elevation angle (deg) and slant range (km) to a point at ground distance s and height h above the antenna. */
export function beamGeometry(sKm: number, hKm: number): [elevDeg: number, slantKm: number] {
  const phi = sKm / RE_KM;
  const R = RE_KM + hKm;
  const x = R * Math.sin(phi);
  const y = R * Math.cos(phi) - RE_KM;
  return [Math.atan2(y, x) / DEG, Math.hypot(x, y)];
}

/** Byte code of moment m at (azimuth°, ground km, height km MSL); 0 when no data. Linear between tilts by value. */
export function sampleVolume(vol: Volume, m: Moment, lookup: Float32Array, azDeg: number, sKm: number, zKm: number): number {
  const mm = vol.moments[m];
  if (!mm) return 0;
  const [elev, r] = beamGeometry(sKm, zKm - vol.antennaM / 1000);
  const k = Math.round((elev - LOOKUP_MIN) / LOOKUP_STEP);
  if (k < 0 || k >= LOOKUP_N) return 0;
  const f = lookup[k];
  if (f < 0) return 0;
  const g = Math.floor((r - GATE0_KM) / GATE_KM + 0.5);
  if (g < 0 || g >= mm.width) return 0;
  const row = Math.floor((((azDeg % 360) + 360) % 360) / 0.5) % ROWS;
  const t0 = Math.floor(f);
  const t1 = Math.min(t0 + 1, vol.tilts.length - 1);
  const w = f - t0;
  const a = mm.data[(t0 * ROWS + row) * mm.width + g];
  const b = mm.data[(t1 * ROWS + row) * mm.width + g];
  if (a < 2 && b < 2) return a || b;
  if (a < 2) return w > 0.5 ? b : 0;
  if (b < 2) return w < 0.5 ? a : 0;
  return Math.round(a + (b - a) * w);
}
