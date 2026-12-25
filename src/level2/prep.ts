// CPU preparation of Level II volumes for rendering, run in a worker.
//
// - smoothMoment: display smoothing of a moment in native polar space
// - polarOccupancy: coarse min/max grid used by the ray marcher to jump over
//   empty space
// - compositeRef / motionBetween: column-max reflectivity on a Cartesian grid
//   and the storm-motion field between two volumes (block matching)
// - buildMix: a "what the clouds look like" volume derived from all moments,
//   resampled to a Cartesian grid with precomputed sun and sky lighting

import type { StormCell } from './storms.ts';
import { blockMatch, denseField, downsample, median, type Vec } from '../nowcast/motion.ts';
import { GATE0_KM, GATE_KM, LOOKUP_MIN, LOOKUP_N, LOOKUP_STEP, RE_KM, ROWS, tiltLookup, type Moment } from './parse.ts';

const DEG = Math.PI / 180;
const EARTH_KM = 6371;
const CIRCUMFERENCE_M = 2 * Math.PI * 6371008.8;

/** Occupancy grid resolution for polar fields (x, y over [-R, R], z over [0, top]). */
export const OCC_XY = 128;
export const OCC_Z = 32;

// ---------------------------------------------------------------------------
// Local frame: the renderer works in km relative to the radar in Web Mercator,
// scaled at the radar latitude (x east, y north). These convert between that
// frame and true great-circle (distance, azimuth) from the radar.

export interface Site {
  lat: number;
  lon: number;
}

export function mercK(lat: number) {
  // km → mercator units at the radar latitude (MapLibre's meterInMercatorCoordinateUnits × 1000)
  return 1000 / (CIRCUMFERENCE_M * Math.cos(lat * DEG));
}
export const mercX = (lon: number) => (lon + 180) / 360;
export const mercY = (lat: number) => (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * DEG) / 2))) / 360;

/** local km (x east, y north) → [ground distance km, azimuth deg] */
export function localToPolar(site: Site, X: number, Y: number): [number, number] {
  const k = mercK(site.lat);
  const mx = mercX(site.lon) + X * k;
  const my = mercY(site.lat) - Y * k;
  const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * my)));
  const lon = mx * 2 * Math.PI - Math.PI;
  const p1 = site.lat * DEG;
  const dl = lon - site.lon * DEG;
  const dp = lat - p1;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(lat) * Math.sin(dl / 2) ** 2;
  const s = 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(a)));
  const az = Math.atan2(Math.sin(dl) * Math.cos(lat), Math.cos(p1) * Math.sin(lat) - Math.sin(p1) * Math.cos(lat) * Math.cos(dl));
  return [s, ((az / DEG) + 360) % 360];
}

/** [ground distance km, azimuth rad] → local km */
export function polarToLocal(site: Site, s: number, az: number): [number, number] {
  const p1 = site.lat * DEG;
  const d = s / EARTH_KM;
  const lat = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(az));
  const lon = site.lon * DEG + Math.atan2(Math.sin(az) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(lat));
  const k = mercK(site.lat);
  const mx = (lon + Math.PI) / (2 * Math.PI);
  const my = (Math.PI - Math.log(Math.tan(Math.PI / 4 + lat / 2))) / (2 * Math.PI);
  return [(mx - mercX(site.lon)) / k, -(my - mercY(site.lat)) / k];
}

/** Beam centre height above the antenna (km) at slant range r and elevation el (rad). */
const beamH = (r: number, el: number) => Math.sqrt(r * r + RE_KM * RE_KM + 2 * r * RE_KM * Math.sin(el)) - RE_KM;
/** Ground distance (km) at slant range r and elevation el (rad). */
const beamS = (r: number, el: number) => RE_KM * Math.asin((r * Math.cos(el)) / (RE_KM + beamH(r, el)));

// ---------------------------------------------------------------------------

/**
 * 5×3 (gate × azimuth) mean over valid bins only. Removes the radial-to-radial
 * speckle that otherwise streaks vertically between tilts. A bin needs at least
 * 6 valid neighbours to stay filled, which also drops isolated noise. Empty
 * bins get a neutral value so bilinear blending fades out instead of
 * inventing values (CC → ~1.0, ZDR → 0 dB).
 */
export function smoothMoment(data: Uint8Array, W: number, T: number, m: Moment): Uint8Array {
  const out = new Uint8Array(data.length);
  const empty = neutralCode(m);
  const sum = new Uint16Array(ROWS * W);
  const cnt = new Uint8Array(ROWS * W);
  for (let t = 0; t < T; t++) {
    const base = t * ROWS * W;
    for (let r = 0; r < ROWS; r++) {
      const o = base + r * W;
      const so = r * W;
      // sliding 5-gate window
      let s = 0;
      let c = 0;
      for (let k = 0; k < Math.min(2, W); k++) {
        const v = data[o + k];
        if (v > 1) {
          s += v;
          c++;
        }
      }
      for (let g = 0; g < W; g++) {
        const add = g + 2 < W ? data[o + g + 2] : 0;
        if (add > 1) {
          s += add;
          c++;
        }
        if (g - 3 >= 0) {
          const sub = data[o + g - 3];
          if (sub > 1) {
            s -= sub;
            c--;
          }
        }
        sum[so + g] = s;
        cnt[so + g] = c;
      }
    }
    for (let r = 0; r < ROWS; r++) {
      const a = ((r + ROWS - 1) % ROWS) * W;
      const b = r * W;
      const c2 = ((r + 1) % ROWS) * W;
      const o = base + r * W;
      for (let g = 0; g < W; g++) {
        const c = cnt[a + g] + cnt[b + g] + cnt[c2 + g];
        out[o + g] = c >= 6 ? Math.round((sum[a + g] + sum[b + g] + sum[c2 + g]) / c) : empty;
      }
    }
  }
  return out;
}

export function neutralCode(m: Moment) {
  return m === 'RHO' ? 240 : m === 'ZDR' ? 128 : 0;
}

/**
 * Echo top (km MSL): the height below which all but 0.1% of the ≥ 15 dBZ bins
 * lie. A percentile instead of the single highest bin, so sidelobes and noise
 * at the high tilts don't stretch the volume box.
 */
export function echoTopKm(ref: Uint8Array, W: number, tilts: number[], antKm: number): number {
  const BIN = 0.25;
  const NB = 100;
  const hist = new Float64Array(NB);
  const thresh = 66 + 2 * 15;
  let total = 0;
  for (let t = 0; t < tilts.length; t++) {
    const el = tilts[t] * DEG;
    const base = t * ROWS * W;
    const perGate = new Uint32Array(W);
    for (let r = 0; r < ROWS; r++) {
      const row = base + r * W;
      for (let g = 0; g < W; g++) if (ref[row + g] >= thresh) perGate[g]++;
    }
    for (let g = 0; g < W; g++) {
      if (!perGate[g]) continue;
      const h = beamH(GATE0_KM + g * GATE_KM, el) + antKm;
      hist[Math.min(NB - 1, Math.max(0, Math.floor(h / BIN)))] += perGate[g];
      total += perGate[g];
    }
  }
  if (!total) return 3;
  const need = Math.max(30, total * 0.001);
  let acc = 0;
  for (let b = NB - 1; b >= 0; b--) {
    acc += hist[b];
    if (acc >= need) return Math.max(3, Math.min(20, (b + 1) * BIN));
  }
  return 3;
}

// ---------------------------------------------------------------------------
// Occupancy: per coarse cell the min and max byte code of any bin that can
// influence it (RG8; empty cells are min 255, max 0). The shader tests the
// [min, max] interval against the codes the transfer function makes visible.

function dilateMinMax(occ: Uint8Array, nx: number, ny: number, nz: number) {
  // 3×3×3 dilation: max of max, min of min (separable, three passes)
  const tmp = new Uint8Array(occ.length);
  const pass = (src: Uint8Array, dst: Uint8Array, stride: number, n: number, idx: (i: number) => number) => {
    for (let i = 0; i < occ.length / 2; i++) {
      const c = idx(i);
      let mn = src[i * 2];
      let mx = src[i * 2 + 1];
      if (c > 0) {
        mn = Math.min(mn, src[(i - stride) * 2]);
        mx = Math.max(mx, src[(i - stride) * 2 + 1]);
      }
      if (c < n - 1) {
        mn = Math.min(mn, src[(i + stride) * 2]);
        mx = Math.max(mx, src[(i + stride) * 2 + 1]);
      }
      dst[i * 2] = mn;
      dst[i * 2 + 1] = mx;
    }
  };
  pass(occ, tmp, 1, nx, (i) => i % nx);
  pass(tmp, occ, nx, ny, (i) => Math.floor(i / nx) % ny);
  pass(occ, tmp, nx * ny, nz, (i) => Math.floor(i / (nx * ny)));
  occ.set(tmp);
}

export function polarOccupancy(data: Uint8Array, W: number, tilts: number[], antKm: number, site: Site, R: number, top: number): Uint8Array {
  const NX = OCC_XY;
  const NZ = OCC_Z;
  const occ = new Uint8Array(NX * NX * NZ * 2);
  for (let i = 0; i < occ.length; i += 2) occ[i] = 255;
  const T = tilts.length;
  // (row, ground km) → occupancy column index, at 1 km ground resolution
  const NS = Math.ceil(R) + 2;
  const colOf = new Int32Array(ROWS * NS);
  for (let r = 0; r < ROWS; r++) {
    const az = (r + 0.5) * 0.5 * DEG;
    for (let s = 0; s < NS; s++) {
      const [x, y] = polarToLocal(site, s, az);
      const cx = Math.floor(((x + R) / (2 * R)) * NX);
      const cy = Math.floor(((y + R) / (2 * R)) * NX);
      colOf[r * NS + s] = cx < 0 || cy < 0 || cx >= NX || cy >= NX ? -1 : cy * NX + cx;
    }
  }
  const zc0 = new Int16Array(W);
  const zc1 = new Int16Array(W);
  const sIdx = new Int32Array(W);
  for (let t = 0; t < T; t++) {
    // a tilt influences the elevations up to its neighbours (the shader blends between them)
    const el = tilts[t] * DEG;
    const lo = (t > 0 ? tilts[t - 1] : tilts[0] - 0.5) * DEG;
    const hi = (t < T - 1 ? tilts[t + 1] : tilts[T - 1] + 0.5) * DEG;
    for (let g = 0; g < W; g++) {
      const r = GATE0_KM + g * GATE_KM;
      const z0 = beamH(r, lo) + antKm;
      const z1 = beamH(r, hi) + antKm;
      zc0[g] = Math.max(0, Math.floor((z0 / top) * NZ));
      zc1[g] = Math.min(NZ - 1, Math.floor((z1 / top) * NZ));
      const s = Math.round(beamS(r, el));
      sIdx[g] = s < NS ? s : -1;
    }
    for (let row = 0; row < ROWS; row++) {
      const o = (t * ROWS + row) * W;
      const co = row * NS;
      for (let g = 0; g < W; g++) {
        const v = data[o + g];
        if (v < 2) continue;
        const si = sIdx[g];
        if (si < 0) continue;
        const col = colOf[co + si];
        if (col < 0) continue;
        for (let z = zc0[g]; z <= zc1[g]; z++) {
          const k = (z * NX * NX + col) * 2;
          if (v < occ[k]) occ[k] = v;
          if (v > occ[k + 1]) occ[k + 1] = v;
        }
      }
    }
  }
  dilateMinMax(occ, NX, NX, NZ);
  return occ;
}

// ---------------------------------------------------------------------------
// Composite reflectivity and motion

export const COMP_N = 512;
const NO_ECHO = -15;

export interface Composite {
  grid: Float32Array; // dBZ, row 0 = north
  n: number;
  cellKm: number;
  rKm: number;
}

/** Column-max reflectivity (dBZ) on a COMP_N² grid in true east/north km. */
export function compositeRef(ref: Uint8Array, W: number, tilts: number[], maxRangeKm: number): Composite {
  const N = COMP_N;
  const R = Math.min(maxRangeKm, 240);
  const cell = (2 * R) / N;
  const grid = new Float32Array(N * N).fill(NO_ECHO);
  const T = tilts.length;
  const cosE = tilts.map((e) => Math.cos(e * DEG));
  const els = tilts.map((e) => e * DEG);
  for (let j = 0; j < N; j++) {
    const y = R - (j + 0.5) * cell;
    for (let i = 0; i < N; i++) {
      const x = -R + (i + 0.5) * cell;
      const s = Math.hypot(x, y);
      if (s > R) continue;
      let az = Math.atan2(x, y);
      if (az < 0) az += 2 * Math.PI;
      const row = Math.floor((az / (2 * Math.PI)) * ROWS) % ROWS;
      const phi = s / RE_KM;
      let best = 0;
      for (let t = 0; t < T; t++) {
        const r = (RE_KM * Math.sin(phi)) / Math.cos(els[t] + phi);
        const g = Math.round((r - GATE0_KM) / GATE_KM);
        if (g < 0 || g >= W) continue;
        // ignore echoes above ~14 km (sidelobes/noise at high tilts close in)
        if (r * Math.sin(els[t]) > 14 && cosE[t] < 1) continue;
        const c = ref[(t * ROWS + row) * W + g];
        if (c > best) best = c;
      }
      if (best >= 2) grid[j * N + i] = Math.max(NO_ECHO, (best - 66) / 2);
    }
  }
  return { grid, n: N, cellKm: cell, rKm: R };
}

export interface MotionField {
  /** RG: east, north km/min; m×m, row 0 = south (texture orientation) */
  field: Float32Array;
  m: number;
  rKm: number;
  meanKmh: number;
  dirDeg: number; // direction of travel, from north
  vectors: number;
}

/**
 * Refine coarse block-matching vectors on the full-resolution grids: search
 * ±3 fine cells around the coarse estimate with sub-cell parabolic fitting.
 * Removes most of the coarse grid's sub-cell bias.
 */
function refineVectors(vecs: Vec[], a: Float32Array, b: Float32Array, N: number, coarse: number): Vec[] {
  const S = 3;
  const half = 5 * coarse; // same footprint as the coarse block
  const W = 2 * S + 1;
  const ssd = new Float64Array(W * W);
  const out: Vec[] = [];
  for (const v of vecs) {
    const cx = Math.round((v.x + 0.5) * coarse);
    const cy = Math.round((v.y + 0.5) * coarse);
    const bu = Math.round(v.u * coarse);
    const bv = Math.round(v.v * coarse);
    if (cx - half - S + bu < 0 || cy - half - S + bv < 0 || cx + half + S - bu >= N || cy + half + S - bv >= N) continue;
    if (cx - half - S - Math.abs(bu) < 0 || cx + half + S + Math.abs(bu) >= N || cy - half - S - Math.abs(bv) < 0 || cy + half + S + Math.abs(bv) >= N) continue;
    let best = Infinity;
    let iu = 0;
    let iv = 0;
    for (let dv = -S; dv <= S; dv++)
      for (let du = -S; du <= S; du++) {
        const ou = bu + du;
        const ov = bv + dv;
        let sum = 0;
        for (let y = cy - half; y < cy + half; y += 2) {
          const ro = y * N;
          const ra = (y - ov) * N - ou;
          for (let x = cx - half; x < cx + half; x += 2) {
            const d = b[ro + x] - a[ra + x];
            sum += d * d;
          }
        }
        ssd[(dv + S) * W + du + S] = sum;
        if (sum < best) {
          best = sum;
          iu = du;
          iv = dv;
        }
      }
    if (Math.abs(iu) === S || Math.abs(iv) === S) {
      out.push(v); // refinement ran off its window: keep the coarse estimate
      continue;
    }
    const at = (du: number, dv: number) => ssd[(dv + S) * W + du + S];
    let fu = iu;
    let fv = iv;
    {
      const l = at(iu - 1, iv), c = at(iu, iv), r = at(iu + 1, iv);
      const den = l - 2 * c + r;
      if (den > 0) fu += (0.5 * (l - r)) / den;
    }
    {
      const l = at(iu, iv - 1), c = at(iu, iv), r = at(iu, iv + 1);
      const den = l - 2 * c + r;
      if (den > 0) fv += (0.5 * (l - r)) / den;
    }
    out.push({ ...v, u: (bu + fu) / coarse, v: (bv + fv) / coarse });
  }
  return out;
}

export function motionBetween(a: Composite, b: Composite, dtMin: number): MotionField {
  const N = a.n;
  const coarse = 4;
  const m = N / coarse;
  const ca = downsample(a.grid, N, coarse);
  const cb = downsample(b.grid, N, coarse);
  const cellC = a.cellKm * coarse;
  // search radius: up to ~160 km/h
  const search = Math.max(3, Math.min(12, Math.ceil(((160 / 60) * dtMin) / cellC)));
  const vecs: Vec[] = refineVectors(blockMatch(ca, cb, m, 10, 3, search), a.grid, b.grid, N, coarse);
  const per = vecs.map((v) => ({ x: v.x, y: v.y, u: v.u / dtMin, v: v.v / dtMin, w: Math.sqrt(v.w) }));
  const mu = median(per.map((v) => v.u));
  const mv = median(per.map((v) => v.v));
  const dev = per.map((v) => Math.hypot(v.u - mu, v.v - mv));
  const mad = median(dev) || 0.05;
  const good = per.filter((_, i) => dev[i] < Math.max(4 * mad, 0.12));
  const set = good.length >= 3 ? good : [{ x: m / 2, y: m / 2, u: good.length ? mu : 0, v: good.length ? mv : 0, w: 1 }];
  const { cu, cv } = denseField(set, N, coarse);
  // coarse cells/min (v = southward) → km/min east/north, flipped so row 0 is south
  const field = new Float32Array(m * m * 2);
  for (let j = 0; j < m; j++)
    for (let i = 0; i < m; i++) {
      const src = j * m + i;
      const dst = ((m - 1 - j) * m + i) * 2;
      field[dst] = cu[src] * cellC;
      field[dst + 1] = -cv[src] * cellC;
    }
  const gu = mu * cellC * 60;
  const gv = -mv * cellC * 60;
  return {
    field,
    m,
    rKm: a.rKm,
    meanKmh: good.length ? Math.hypot(gu, gv) : 0,
    dirDeg: ((Math.atan2(gu, gv) / DEG) + 360) % 360,
    vectors: good.length,
  };
}

// ---------------------------------------------------------------------------
// Mix: realistic cloud volume

export const MIX_N = 512;
export const MIX_DZ = 0.3;

export interface MixInput {
  ref: Uint8Array; // smoothed
  refW: number;
  zdr?: Uint8Array; // smoothed
  rho?: Uint8Array; // smoothed
  dopW: number;
  tilts: number[];
  antKm: number;
  site: Site;
  maxRangeKm: number;
  time: number;
  baseKm: number; // cloud base above ground
  topKm: number;
  /** the supercells in it (storms.ts): each gets its updraft tower */
  cells?: StormCell[];
  /** reflectivity limits (dBZ): weaker echo is left out, stronger is capped */
  minDbz?: number;
  maxDbz?: number;
  /** finer cells, and no lighting: for the ray-traced export (src/render/CloudTracer.ts) */
  fine?: boolean;
  /** finer cells, lit: the Ultra graphics preset, once the picture holds still */
  hd?: boolean;
}

export interface MixResult {
  rgba: Uint8Array; // R extinction, G sun transmittance, B material, A sky visibility (fine: just R extinction, G material)
  n: number;
  nz: number;
  rKm: number;
  dz: number;
  occ: Uint8Array;
  occDims: [number, number, number];
  sun: [number, number]; // azimuth, elevation (deg) used for lighting
  /** 0 by day … 1 at night (real sun ≥ 6° below the horizon): clouds are drawn dim then */
  night: number;
  /** n×n sunlight reaching the ground through the whole column (255 = clear), softened */
  shadow: Uint8Array;
}

/** Material codes (B channel) */
export const MAT = { cloud: 0, rain: 85, hail: 170, debris: 255 };

/** Approximate solar azimuth/elevation (deg). */
export function sunPosition(time: number, lat: number, lon: number): [number, number] {
  const d = time / 86400000 + 2440587.5 - 2451545.0;
  const g = (357.529 + 0.98560028 * d) * DEG;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG;
  const e = (23.439 - 0.00000036 * d) * DEG;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const ha = (gmst * 15 + lon) * DEG - ra;
  const la = lat * DEG;
  const el = Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(ha));
  const az = Math.atan2(-Math.sin(ha), Math.tan(dec) * Math.cos(la) - Math.sin(la) * Math.cos(ha));
  return [((az / DEG) + 360) % 360, el / DEG];
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const ramp = (x: number, a: number, b: number) => clamp01((x - a) / (b - a));
const smooth = (x: number, a: number, b: number) => {
  const t = ramp(x, a, b);
  return t * t * (3 - 2 * t);
};

/** Separable box max (dilate) or min (erode) over one N×N level, inside [i0,i1]×[j0,j1]. */
function morph2d(src: Uint8Array, off: number, N: number, r: number, isMax: boolean, tmp: Uint8Array, i0: number, i1: number, j0: number, j1: number) {
  // The most (or least) in a window comes from windows half as wide, doubled until two of
  // them side by side cover it: a handful of passes whatever the radius.
  const W = i1 - i0 + 1, H = j1 - j0 + 1, len = 2 * r + 1;
  const none = isMax ? 0 : 255;
  const a = new Uint8Array(W + 2 * r);
  for (let j = 0; j < H; j++) {
    const row = off + (j0 + j) * N + i0;
    const out = (j0 + j) * N + i0;
    a.fill(none, 0, r);
    a.fill(none, W + r);
    let any = 0;
    for (let i = 0; i < W; i++) any |= a[i + r] = src[row + i];
    if (!any) {
      tmp.fill(0, out, out + W);
      continue;
    }
    let w = 1;
    for (; w * 2 <= len; w *= 2) {
      const n = a.length - w;
      if (isMax) for (let i = 0; i < n; i++) { if (a[i + w] > a[i]) a[i] = a[i + w]; }
      else for (let i = 0; i < n; i++) if (a[i + w] < a[i]) a[i] = a[i + w];
    }
    const d = len - w;
    if (isMax) for (let i = 0; i < W; i++) tmp[out + i] = a[i] > a[i + d] ? a[i] : a[i + d];
    else for (let i = 0; i < W; i++) tmp[out + i] = a[i] < a[i + d] ? a[i] : a[i + d];
  }
  // north-south the same way, whole rows at a time (in memory order: columns took several times longer)
  const b = new Uint8Array(W * (H + 2 * r)).fill(none);
  for (let j = 0; j < H; j++) b.set(tmp.subarray((j0 + j) * N + i0, (j0 + j) * N + i0 + W), (j + r) * W);
  let w = 1;
  for (; w * 2 <= len; w *= 2) {
    const n = b.length - w * W, o = w * W;
    if (isMax) for (let i = 0; i < n; i++) { if (b[i + o] > b[i]) b[i] = b[i + o]; }
    else for (let i = 0; i < n; i++) if (b[i + o] < b[i]) b[i] = b[i + o];
  }
  const d = (len - w) * W;
  for (let j = 0; j < H; j++) {
    const out = off + (j0 + j) * N + i0, q = j * W;
    if (isMax) for (let i = 0; i < W; i++) src[out + i] = b[q + i] > b[q + d + i] ? b[q + i] : b[q + d + i];
    else for (let i = 0; i < W; i++) src[out + i] = b[q + i] < b[q + d + i] ? b[q + i] : b[q + d + i];
  }
}

/**
 * Take out rays: interference and the sun at the horizon fill a few neighbouring beams for
 * tens of km while the beams beside them are empty. Weak echo only, and not where the
 * correlation says rain, so a thin line of storms pointing at the radar stays.
 */
function dropSpikes(ref: Uint8Array, W: number, T: number, rho: Uint8Array | undefined, dopW: number): Uint8Array {
  const LEN = 80; // gates: 20 km
  const SIDE = 6; // rows: 3°
  const nb = Math.floor(W / LEN);
  let out = ref;
  const fill = new Float32Array(ROWS * nb);
  const weak = new Uint8Array(ROWS * nb);
  for (let t = 0; t < T; t++) {
    for (let r = 0; r < ROWS; r++)
      for (let b = 0; b < nb; b++) {
        let n = 0, z = 0, c = 0, nc = 0;
        for (let g = b * LEN; g < (b + 1) * LEN; g++) {
          const v = ref[(t * ROWS + r) * W + g];
          if (v < 60) continue;
          n++;
          z += v;
          const cc = rho && g < dopW ? rho[(t * ROWS + r) * dopW + g] : 240;
          if (cc !== 240) {
            c += cc;
            nc++;
          }
        }
        fill[r * nb + b] = n / LEN;
        // mean under 30 dBZ, and correlation under 0.95 or mostly missing
        weak[r * nb + b] = n && z / n < 126 && (nc < n * 0.3 || c / nc < 224.5) ? 1 : 0;
      }
    for (let r = 0; r < ROWS; r++)
      for (let b = 0; b < nb; b++) {
        if (!weak[r * nb + b] || fill[r * nb + b] < 0.7) continue;
        if (fill[((r + SIDE) % ROWS) * nb + b] > 0.25 || fill[((r + ROWS - SIDE) % ROWS) * nb + b] > 0.25) continue;
        if (out === ref) out = ref.slice();
        // (with the ragged ray either side)
        for (let d = -1; d <= 1; d++) {
          const o = (t * ROWS + ((r + d + ROWS) % ROWS)) * W + b * LEN;
          out.fill(0, o, o + LEN);
        }
      }
  }
  return out;
}

/** Take out specks: patches of weak echo a few km across that touch nothing else (seen from above). */
function dropSpecks(P: Uint8Array, Zc: Uint8Array, N: number, NZ: number, cell: number) {
  const NN = N * N;
  const top = new Uint8Array(NN); // strongest echo of each column
  for (let k = 0; k < NZ; k++) for (let c = 0, v = k * NN; c < NN; c++, v++) if (P[v] && Zc[v] > top[c]) top[c] = Zc[v];
  const done = new Uint8Array(NN);
  const minCells = 20 / (cell * cell); // km²
  for (let s = 0; s < NN; s++) {
    if (!top[s] || done[s]) continue;
    const patch = [s];
    done[s] = 1;
    let max = 0;
    for (let q = 0; q < patch.length; q++) {
      const c = patch[q];
      if (top[c] > max) max = top[c];
      const i = c % N, j = (c - i) / N;
      for (let dj = -1; dj <= 1; dj++)
        for (let di = -1; di <= 1; di++) {
          const n = (j + dj) * N + i + di;
          if (i + di < 0 || i + di >= N || j + dj < 0 || j + dj >= N || !top[n] || done[n]) continue;
          done[n] = 1;
          patch.push(n);
        }
    }
    if (patch.length >= minCells || max >= 66 + 2 * 40) continue; // (a small strong cell is a young storm)
    for (const c of patch) for (let k = 0; k < NZ; k++) P[k * NN + c] = Zc[k * NN + c] = 0;
  }
}

/**
 * Smooth the finished cloud grid (1-2-1 along each axis), so its cells don't show as
 * notches and steps in the cloud edges. Light and material are averaged over cloudy cells
 * only and carried one cell outward: blending with the zeros of empty ones darkened the rims.
 */
function softenMix(rgba: Uint8Array, N: number, NZ: number) {
  const NN = N * N;
  type Level = { f: Float32Array; any: boolean };
  const mk = (): Level => ({ f: new Float32Array(NN * 5), any: false });
  const row = new Float32Array(NN * 5);
  const rowAny = new Uint8Array(N);
  // one level smoothed east-west and north-south: extinction, light ×2 and material (summed over cloudy cells), cloudy share
  const flat = (k: number, out: Level) => {
    if (out.any) out.f.fill(0);
    out.any = false;
    if (k >= NZ) return;
    for (let j = 0; j < N; j++) {
      rowAny[j] = 0;
      const o0 = (k * NN + j * N) * 4;
      for (let i = 0; i < N; i++) {
        const o = o0 + i * 4;
        const e = rgba[o];
        if (!e) continue;
        if (!rowAny[j]) row.fill(0, j * N * 5, (j + 1) * N * 5);
        rowAny[j] = 1;
        for (let d = -1; d <= 1; d++) {
          if (i + d < 0 || i + d >= N) continue;
          const w = d ? 0.25 : 0.5;
          const q = (j * N + i + d) * 5;
          row[q] += w * e;
          row[q + 1] += w * rgba[o + 1];
          row[q + 2] += w * rgba[o + 2];
          row[q + 3] += w * rgba[o + 3];
          row[q + 4] += w;
        }
      }
    }
    for (let j = 0; j < N; j++) {
      if (!rowAny[j]) continue;
      out.any = true;
      for (let d = -1; d <= 1; d++) {
        if (j + d < 0 || j + d >= N) continue;
        const w = d ? 0.25 : 0.5;
        const a = j * N * 5, b = (j + d) * N * 5;
        for (let q = 0; q < N * 5; q++) out.f[b + q] += w * row[a + q];
      }
    }
  };
  let below = mk(), here = mk(), above = mk();
  flat(0, here);
  for (let k = 0; k < NZ; k++) {
    flat(k + 1, above);
    if (below.any || here.any || above.any) {
      const A = below.f, B = here.f, C = above.f;
      // (the lowest level has nothing under it: it stands in for itself)
      const wa = k ? 0.25 : 0, wb = k ? 0.5 : 0.75;
      for (let c = 0; c < NN; c++) {
        const q = c * 5;
        const n = wa * A[q + 4] + wb * B[q + 4] + 0.25 * C[q + 4];
        if (n <= 0) continue;
        const o = (k * NN + c) * 4;
        rgba[o] = Math.round(wa * A[q] + wb * B[q] + 0.25 * C[q]);
        for (let m = 1; m < 4; m++) rgba[o + m] = Math.round((wa * A[q + m] + wb * B[q + m] + 0.25 * C[q + m]) / n);
      }
    }
    [below, here, above] = [here, above, below];
  }
}

const scratch: Uint8Array[] = [];
export function buildMix(inp: MixInput): MixResult {
  const fine = !!inp.fine;
  const hd = !!inp.hd && !fine;
  const N = fine ? MIX_N * 2 : hd ? MIX_N * 1.5 : MIX_N;
  const R = Math.min(inp.maxRangeKm, 200);
  const cell = (2 * R) / N;
  const dz = fine || hd ? 0.2 : MIX_DZ;
  const NZ = Math.min(fine || hd ? 96 : 64, Math.ceil(Math.min(inp.topKm + 1, 19) / dz));
  const NN = N * N;
  // (fine grids reuse theirs: a quarter gigabyte of new arrays per scan piled up faster
  // than the browser cleared them away)
  const grid = (i: number) => {
    if (!fine && !hd) return new Uint8Array(NN * NZ);
    if (!(scratch[i]?.length >= NN * NZ)) scratch[i] = new Uint8Array(NN * 96);
    return scratch[i].fill(0);
  };
  const P = grid(0); // hydrometeor presence
  const Zc = grid(1); // reflectivity code
  const M = grid(2); // material flags: 1 hail, 2 debris
  const T = inp.tilts.length;
  const look = tiltLookup(inp.tilts);
  const groundKm = inp.antKm - 0.03;
  const els = inp.tilts.map((e) => e * DEG);
  const { refW, zdr, rho, dopW } = inp;
  const ref = dropSpikes(inp.ref, refW, T, rho, dopW);
  const cosE = els.map(Math.cos);
  const sinE = els.map(Math.sin);
  const lkScale = 1 / LOOKUP_STEP;
  // gate at which each tilt's beam passes through each level (−1: never within range)
  const gateAt = els.map((el) =>
    Float32Array.from({ length: NZ }, (_, k) => {
      const h = (k + 0.5) * dz - inp.antKm;
      const b = RE_KM * Math.sin(el);
      const g = (Math.sqrt(Math.max(0, b * b + h * (2 * RE_KM + h))) - b - GATE0_KM) / GATE_KM;
      return h > 0 && g >= 0 && g < refW - 1 ? g : -1;
    }),
  );
  // The dBZ range: weaker echo makes no cloud (the new edge thins out over 5 dBZ), stronger
  // echo counts as the maximum, so a storm's core gets less dense rather than hollow.
  const gate = Math.max(-100, inp.minDbz ?? -100);
  const cap = inp.maxDbz ?? Infinity;
  for (let j = 0; j < N; j++) {
    const Y = -R + (j + 0.5) * cell;
    for (let i = 0; i < N; i++) {
      const X = -R + (i + 0.5) * cell;
      if (X * X + Y * Y > R * R) continue;
      const [s, azDeg] = localToPolar(inp.site, X, Y);
      const row = Math.floor(azDeg / 0.5) % ROWS;
      // bilinear in azimuth for reflectivity (avoids radial streaks)
      const rowF = azDeg / 0.5 - 0.5;
      const ra0 = ((Math.floor(rowF) % ROWS) + ROWS) % ROWS;
      const ra1 = (ra0 + 1) % ROWS;
      const fa = rowF - Math.floor(rowF);
      const phi = s / RE_KM;
      const sp = Math.sin(phi);
      const cp = Math.cos(phi);
      // quick reject: no echo at any tilt over this column
      let any = false;
      for (let t = 0; t < T && !any; t++) {
        const r = (RE_KM * sp) / (cosE[t] * cp - sinE[t] * sp);
        const g = Math.round((r - GATE0_KM) / GATE_KM);
        if (g >= 0 && g < refW && ref[(t * ROWS + row) * refW + g] >= 60) any = true;
      }
      if (!any) continue;
      for (let k = 0; k < NZ; k++) {
        const z = (k + 0.5) * dz;
        const h = z - inp.antKm;
        if (h < -0.1) continue;
        const Rr = RE_KM + h;
        const x = Rr * sp;
        const y = Rr * cp - RE_KM;
        const li = Math.round((Math.atan2(y, x) / DEG - LOOKUP_MIN) * lkScale);
        if (li < 0 || li >= LOOKUP_N) continue;
        const f = look[li];
        if (f < 0) continue;
        const gF = (Math.sqrt(x * x + y * y) - GATE0_KM) / GATE_KM;
        const g = Math.round(gF);
        if (g < 0 || g >= refW) continue;
        const t0 = Math.floor(f);
        const t1 = Math.min(t0 + 1, T - 1);
        const w = f - t0;
        const bil = (t: number, gF: number) => {
          const g0 = Math.max(0, Math.min(refW - 2, Math.floor(gF)));
          const fg = Math.max(0, Math.min(1, gF - g0));
          const o0 = (t * ROWS + ra0) * refW + g0;
          const o1 = (t * ROWS + ra1) * refW + g0;
          const v00 = ref[o0] < 2 ? 0 : ref[o0];
          const v01 = ref[o0 + 1] < 2 ? 0 : ref[o0 + 1];
          const v10 = ref[o1] < 2 ? 0 : ref[o1];
          const v11 = ref[o1 + 1] < 2 ? 0 : ref[o1 + 1];
          return (v00 + (v01 - v00) * fg) * (1 - fa) + (v10 + (v11 - v10) * fg) * fa;
        };
        const ra = bil(t0, gF);
        const rb = bil(t1, gF);
        let zc = ra + (rb - ra) * w;
        // Between two tilts, a layer's top or base read straight up and down comes out as
        // a staircase: rings around the radar. Weak echo (layers, anvils) is also read
        // sideways, where each beam passes through this same height.
        const gLo = gateAt[t0][k]; // (the lower tilt gets there farther out)
        const gHi = gateAt[t1][k];
        if (t1 > t0 && gHi >= 0 && gLo > gHi && gF >= gHi && gF <= gLo) {
          let side = (1 - ramp(Math.max(ra, rb), 116, 136)) * (1 - ramp((gLo - gHi) * GATE_KM, 25, 45)); // < 25 … 35 dBZ
          // (only where the beam that sees it more goes on seeing it that far either way: not a lone shower)
          const ts = ra >= rb ? t0 : t1;
          if (side > 0) side *= ramp(Math.min(bil(ts, gHi), bil(ts, gLo)), 60, 84);
          if (side > 0) {
            const wh = (gF - gHi) / (gLo - gHi);
            zc += (bil(t1, gHi) * (1 - wh) + bil(t0, gLo) * wh - zc) * 0.75 * side;
          }
        }
        if (zc < 60) continue; // < -3 dBZ
        let dbz = (zc - 66) / 2;
        if (dbz < gate) continue;
        if (dbz > cap) dbz = cap;
        let ccv = 1;
        let noCc = false;
        let zdv = 0;
        if (g < dopW) {
          const o0 = (t0 * ROWS + row) * dopW + g;
          const o1 = (t1 * ROWS + row) * dopW + g;
          if (rho) {
            let a = rho[o0];
            let b = rho[o1];
            noCc = a === 240 && b === 240; // (smoothMoment's stand-in for none)
            if (a < 2) a = 240;
            if (b < 2) b = 240;
            ccv = (a + (b - a) * w + 60.5) / 300;
          }
          if (zdr) {
            let a = zdr[o0];
            let b = zdr[o1];
            if (a < 2) a = 128;
            if (b < 2) b = 128;
            zdv = (a + (b - a) * w - 128) / 16;
          }
        }
        const hagl = z - groundKm;
        const v = k * NN + j * N + i;
        // non-meteorological echo (insects, birds, clutter): low CC, weak-moderate Z,
        // and the weak boundary-layer return that is almost always clear air
        if (ccv < 0.8 && dbz < 30) continue;
        if (ccv < 0.92 && dbz < 18) continue;
        if (hagl < 2.5 && dbz < (noCc ? 18 : 8)) continue;
        let mat = 0;
        if (ccv < 0.84 && dbz >= 30 && hagl < 3.5) mat = 2; // lofted debris
        else if (dbz >= 55 && zdv < 1.5) mat = 1; // hail
        // cloud density: weak echo (anvil, light stratiform) is a translucent veil,
        // convective cores are opaque
        P[v] = Math.round(255 * smooth(dbz, -2, 5) * (0.06 + 0.94 * Math.pow(ramp(dbz, 8, 35), 1.3)) * (0.3 + 0.7 * smooth(dbz, gate, gate + 5)));
        Zc[v] = Math.max(2, Math.min(255, Math.round(dbz * 2 + 66)));
        M[v] = mat;
      }
    }
  }

  dropSpecks(P, Zc, N, NZ, cell);

  // Clouds are continuous where radar sees gaps: close small holes at each level
  // (fills weak-echo vaults and speckle), then fill each column between the
  // lowest and highest cloud above the base.
  const tmp = new Uint8Array(NN);
  for (let k = 0; k < NZ; k++) {
    const off = k * NN;
    let i0 = N, i1 = -1, j0 = N, j1 = -1;
    for (let j = 0; j < N; j++) {
      const row = off + j * N;
      for (let i = 0; i < N; i++)
        if (P[row + i]) {
          if (i < i0) i0 = i;
          if (i > i1) i1 = i;
          if (j < j0) j0 = j;
          j1 = j;
        }
    }
    if (i1 < 0) continue;
    const pad = fine ? 5 : hd ? 4 : 3;
    const rad = fine ? 4 : hd ? 3 : 2;
    i0 = Math.max(0, i0 - pad);
    j0 = Math.max(0, j0 - pad);
    i1 = Math.min(N - 1, i1 + pad);
    j1 = Math.min(N - 1, j1 + pad);
    morph2d(P, off, N, rad, true, tmp, i0, i1, j0, j1);
    morph2d(P, off, N, rad, false, tmp, i0, i1, j0, j1);
  }
  const kBase = Math.max(0, Math.floor((groundKm + inp.baseKm) / dz));
  for (let c = 0; c < NN; c++) {
    // only convective columns: their updrafts are solid cloud even where the radar sees a weak-echo vault
    let zmax = 0;
    for (let k = kBase; k < NZ; k++) if (Zc[k * NN + c] > zmax) zmax = Zc[k * NN + c];
    if (zmax < 66 + 2 * 35) continue;
    let lo = -1;
    let hi = -1;
    for (let k = kBase; k < NZ; k++)
      if (P[k * NN + c] >= 60) {
        if (lo < 0) lo = k;
        hi = k;
      }
    if (lo < 0 || hi - lo < 2) continue;
    for (let k = lo + 1; k < hi; k++) {
      const v = k * NN + c;
      if (P[v] < 200) P[v] = 200;
    }
  }

  // Supercells: a solid tower of cloud around the rotation, where the radar sees little
  // (rain hasn't formed yet in so strong an updraft), its dome standing above the rest.
  for (const c of inp.cells ?? []) {
    const out = c.r * 1.5;
    const i0 = Math.max(0, Math.floor((c.x - out + R) / cell)), i1 = Math.min(N - 1, Math.ceil((c.x + out + R) / cell));
    const j0 = Math.max(0, Math.floor((c.y - out + R) / cell)), j1 = Math.min(N - 1, Math.ceil((c.y + out + R) / cell));
    const DOME = 1.3; // km
    for (let k = kBase; k < NZ; k++) {
      const z = (k + 0.5) * dz, over = z - c.top;
      if (over >= DOME) break;
      const u = clamp01((z - groundKm - inp.baseKm) / Math.max(1, c.top - groundKm - inp.baseKm));
      // a broad foot, a waist, and wider again where it meets the anvil
      const rad = over > 0 ? c.r * 1.1 * Math.sqrt(1 - (over / DOME) ** 2) : c.r * (0.95 - 0.35 * smooth(u, 0, 0.4) + 0.5 * smooth(u, 0.5, 1));
      for (let j = j0; j <= j1; j++)
        for (let i = i0; i <= i1; i++) {
          const d = Math.hypot(-R + (i + 0.5) * cell - c.x, -R + (j + 0.5) * cell - c.y);
          const p = Math.round(235 * (1 - smooth(d, rad - 0.6, rad + 0.6)));
          const v = k * NN + j * N + i;
          if (p > P[v]) P[v] = p;
        }
    }
  }

  // Extinction and material
  const S = fine ? 2 : 4, MT = fine ? 1 : 2; // bytes a cell, and which is the material
  const rgba = new Uint8Array(NN * NZ * S);
  let kTop = -1;
  for (let k = 0; k < NZ; k++) {
    const hagl = (k + 0.5) * dz - groundKm;
    const above = smooth(hagl, inp.baseKm - 0.2, inp.baseKm + 0.2);
    for (let c = 0; c < NN; c++) {
      const v = k * NN + c;
      const p = P[v];
      const zc = Zc[v];
      if (!p && zc < 2) continue;
      const dbz = zc >= 2 ? (zc - 66) / 2 : -10;
      const cloud = p / 255;
      let rain = Math.pow(ramp(dbz, 18, 62), 1.2) * 0.42;
      const m = M[v];
      if (m === 1) rain = Math.max(rain, 0.5);
      let s = rain + (cloud - rain) * above;
      let mat = MAT.rain * (1 - above);
      if (m === 1) mat = MAT.hail;
      if (m === 2) {
        s = Math.max(s, 0.85);
        mat = MAT.debris;
      }
      const o = v * S;
      const sc = Math.round(clamp01(s) * 255);
      if (!sc) continue;
      rgba[o] = sc;
      rgba[o + MT] = Math.round(mat);
      kTop = k;
    }
  }

  // Cone of silence: above the highest tilt there is no data, a disc over the radar that
  // widens with height. Each level's is filled smoothly inward from the cloud on its rim
  // (the harmonic function with those edge values), and only as far as cloud surrounds it:
  // an overcast stays overcast over the radar, a storm on one side isn't drawn out to it.
  {
    const elMax = (inp.tilts[T - 1] + 0.5) * DEG;
    const NA = 72; // rim directions
    const NR = 24;
    const NF = 8; // Fourier terms
    const rim = [new Float64Array(NA), new Float64Array(NA), new Float64Array(NA)]; // extinction, material, cloudy
    const disc = new Float32Array((NR + 1) * NA * 3);
    const cosT = Float64Array.from({ length: NA }, (_, a) => Math.cos((a / NA) * 2 * Math.PI));
    for (let k = 0; k < NZ; k++) {
      const h = (k + 0.5) * dz - inp.antKm;
      if (h <= 0) continue;
      const rad = h / Math.tan(elMax);
      if (rad < cell || rad > R - 6) continue;
      let seen = 0;
      for (let a = 0; a < NA; a++) {
        let e = 0, m = 0, c = 0;
        const sa = Math.sin((a / NA) * 2 * Math.PI);
        for (let d = 1; d <= 4; d++) {
          const i = Math.round(((rad + d) * sa + R) / cell - 0.5);
          const j = Math.round(((rad + d) * cosT[a] + R) / cell - 0.5);
          const o = (k * NN + j * N + i) * S;
          e += rgba[o];
          m += rgba[o] * rgba[o + MT];
          if (rgba[o] >= 12) c++;
        }
        rim[0][a] = e / 4;
        rim[1][a] = m / 4;
        rim[2][a] = c / 4;
        seen += c;
      }
      if (seen < NA) continue; // (under a quarter of the rim: nothing to carry in)
      disc.fill(0);
      for (let f = 0; f < 3; f++)
        for (let n = 0; n <= NF; n++) {
          let ca = 0, cb = 0;
          for (let a = 0; a < NA; a++) {
            ca += rim[f][a] * cosT[(a * n) % NA];
            cb += rim[f][a] * cosT[(a * n + (NA * 3) / 4) % NA];
          }
          const norm = (n ? 2 : 1) / NA;
          for (let q = 0; q <= NR; q++) {
            const p = norm * Math.pow(q / NR, n);
            for (let a = 0; a < NA; a++) disc[(q * NA + a) * 3 + f] += p * (ca * cosT[(a * n) % NA] + cb * cosT[(a * n + (NA * 3) / 4) % NA]);
          }
        }
      const i0 = Math.max(0, Math.floor((R - rad) / cell)), i1 = Math.min(N - 1, Math.ceil((R + rad) / cell));
      for (let j = i0; j <= i1; j++)
        for (let i = i0; i <= i1; i++) {
          const X = -R + (i + 0.5) * cell;
          const Y = -R + (j + 0.5) * cell;
          const q = (Math.hypot(X, Y) / rad) * NR;
          if (q > NR) continue;
          const an = ((Math.atan2(X, Y) / (2 * Math.PI) + 1) % 1) * NA;
          const q0 = Math.min(NR - 1, Math.floor(q)), a0 = Math.floor(an) % NA, a1 = (a0 + 1) % NA;
          const fq = q - q0, fa = an - Math.floor(an);
          const at = (f: number) =>
            (disc[(q0 * NA + a0) * 3 + f] * (1 - fa) + disc[(q0 * NA + a1) * 3 + f] * fa) * (1 - fq) +
            (disc[((q0 + 1) * NA + a0) * 3 + f] * (1 - fa) + disc[((q0 + 1) * NA + a1) * 3 + f] * fa) * fq;
          const e = at(0);
          const v = Math.round(e * smooth(at(2), 0.4, 0.8));
          const o = (k * NN + j * N + i) * S;
          if (v <= rgba[o]) continue;
          rgba[o] = Math.min(255, v);
          rgba[o + MT] = Math.max(0, Math.min(255, Math.round(at(1) / e)));
          if (k > kTop) kTop = k;
        }
    }
  }

  if (fine) {
    // the ray tracer lights (and softens) it itself
    return { rgba, n: N, nz: NZ, rKm: R, dz, occ: new Uint8Array(0), occDims: [0, 0, 0], sun: [0, 0], night: 0, shadow: new Uint8Array(0) };
  }

  // Lighting: optical depth toward the sun, accumulated level by level from the
  // top (each level samples the one above, shifted toward the sun by less than
  // one cell, so the bilinear weights are constant per level), plus straight-up
  // optical depth for sky light. Buffers are padded by one cell so the shifted
  // reads never need bounds checks.
  let [sunAz, sunEl] = sunPosition(inp.time, inp.site.lat, inp.site.lon);
  const night = Math.max(0, Math.min(1, (6 - sunEl) / 12));
  if (sunEl < 12) [sunAz, sunEl] = [225, 38]; // night: light as if mid-afternoon
  sunEl = Math.max(22, Math.min(68, sunEl));
  const SIG = 6; // per km for extinction 1.0
  let ox = (Math.sin(sunAz * DEG) * dz) / Math.tan(sunEl * DEG) / cell;
  let oy = (Math.cos(sunAz * DEG) * dz) / Math.tan(sunEl * DEG) / cell;
  const lim = 0.999;
  ox = Math.max(-lim, Math.min(lim, ox));
  oy = Math.max(-lim, Math.min(lim, oy));
  const dl = dz / Math.sin(sunEl * DEG);
  const P2 = N + 2;
  const ix = Math.floor(ox);
  const iy = Math.floor(oy);
  const fx = ox - ix;
  const fy = oy - iy;
  const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
  const d10 = 1, d01 = P2, d11 = P2 + 1;
  // padded: odAbove + extinction of the level above, combined (both are sampled at the same point)
  let srcUp = new Float32Array(P2 * P2);
  let srcHere = new Float32Array(P2 * P2);
  // Same, for the ground shadow, counting only cloud the renderer actually shows: it
  // erodes faint extinction away (clear-air echo, bugs, clutter), which must not shade
  // the ground either. Mean of the shader's erosion: ext·1.35 − 0.375·(1 − ext) − 0.06.
  let shUp = new Float32Array(P2 * P2);
  let shHere = new Float32Array(P2 * P2);
  const odVert = new Float32Array(NN);
  for (let k = kTop; k >= 0; k--) {
    const off = k * NN;
    if (k < kTop) {
      for (let j = 0; j < N; j++) {
        const rowS = (j + 1 + iy) * P2 + 1 + ix;
        const rowD = (j + 1) * P2 + 1;
        for (let i = 0; i < N; i++) {
          const q = rowS + i;
          srcHere[rowD + i] = srcUp[q] * w00 + srcUp[q + d10] * w10 + srcUp[q + d01] * w01 + srcUp[q + d11] * w11;
          shHere[rowD + i] = shUp[q] * w00 + shUp[q + d10] * w10 + shUp[q + d01] * w01 + shUp[q + d11] * w11;
        }
      }
    } else {
      srcHere.fill(0);
      shHere.fill(0);
    }
    // srcHere now holds optical depth to the sun at this level; write it, then add this level's extinction
    for (let j = 0; j < N; j++) {
      const rowD = (j + 1) * P2 + 1;
      for (let i = 0; i < N; i++) {
        const c = j * N + i;
        const o = (off + c) * 4;
        const e = rgba[o];
        if (e) {
          rgba[o + 1] = Math.round(Math.exp(-srcHere[rowD + i]) * 255);
          rgba[o + 3] = Math.round(Math.exp(-odVert[c] * 0.5) * 255);
          const add = (e / 255) * SIG;
          srcHere[rowD + i] += add * dl;
          odVert[c] += add * dz;
          const ef = e / 255;
          const vis = ef * 1.725 - 0.435;
          if (vis > 0) shHere[rowD + i] += Math.min(vis, 1) * SIG * dl;
        }
      }
    }
    const t = srcUp;
    srcUp = srcHere;
    srcHere = t;
    const u = shUp;
    shUp = shHere;
    shHere = u;
  }

  // Ground shadow: after the lowest level, shUp holds the optical depth to the sun
  // below the whole column. Softened (two 5-cell box blurs, ~4 km) into a penumbra.
  const shadow = new Uint8Array(NN).fill(255);
  if (kTop >= 0) {
    const a = new Float32Array(NN);
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) a[j * N + i] = Math.exp(-shUp[(j + 1) * P2 + 1 + i]);
    const tmp = new Float32Array(NN);
    const box = (src: Float32Array, dst: Float32Array, horiz: boolean) => {
      const rad = hd ? 3 : 2;
      for (let j = 0; j < N; j++)
        for (let i = 0; i < N; i++) {
          let sum = 0, cnt = 0;
          for (let d = -rad; d <= rad; d++) {
            const ii = horiz ? i + d : i, jj = horiz ? j : j + d;
            if (ii < 0 || jj < 0 || ii >= N || jj >= N) continue;
            sum += src[jj * N + ii];
            cnt++;
          }
          dst[j * N + i] = sum / cnt;
        }
    };
    for (let pass = 0; pass < 2; pass++) {
      box(a, tmp, true);
      box(tmp, a, false);
    }
    for (let c = 0; c < NN; c++) shadow[c] = Math.round(a[c] * 255);
  }

  softenMix(rgba, N, NZ);

  // occupancy: 8×8×4 blocks, dilated by one block
  const B = 8;
  const BZ = 4;
  const ox2 = N / B;
  const oz = Math.ceil(NZ / BZ);
  const occ = new Uint8Array(ox2 * ox2 * oz * 2);
  for (let q = 0; q < occ.length; q += 2) occ[q] = 255;
  for (let k = 0; k < NZ; k++) {
    const kz = Math.floor(k / BZ);
    for (let j = 0; j < N; j++) {
      const jy = j >> 3;
      for (let i = 0; i < N; i++) {
        const d = rgba[((k * N + j) * N + i) * 4];
        if (!d) continue;
        const q = ((kz * ox2 + jy) * ox2 + (i >> 3)) * 2;
        occ[q] = 1;
        if (d > occ[q + 1]) occ[q + 1] = d;
      }
    }
  }
  dilateMinMax(occ, ox2, ox2, oz);
  return { rgba, n: N, nz: NZ, rKm: R, dz, occ, occDims: [ox2, ox2, oz], sun: [sunAz, sunEl], night, shadow };
}
