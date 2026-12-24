// In-browser radar nowcasting model.
//
// 1. Resample recent polar reflectivity scans onto a radar-centered Cartesian grid.
// 2. Estimate the motion field with multi-scale block matching (sum of squared
//    differences, sub-pixel parabolic refinement) on consecutive scan pairs.
//    Vectors are weighted by echo strength, filtered for outliers against the
//    domain median, and interpolated to a dense smooth field.
// 3. Extrapolate the latest scan forward with semi-Lagrangian backward
//    advection, integrating along the flow in sub-steps. Small-scale features are
//    smoothed progressively with lead time (their predictability decays fastest),
//    and an optional linear trend term grows/decays intensity.

export interface NowcastInputFrame {
  time: number;
  lat: number;
  lon: number;
  nRadials: number;
  nBins: number;
  firstBin: number;
  gateKm: number;
  elevAngle: number;
  data: Uint8Array;
}

export interface NowcastRequest {
  frames: NowcastInputFrame[]; // oldest -> newest, same site & product
  minDbz: number; // data level 2 value
  incDbz: number; // dBZ per data level
  leadMinutes: number;
  stepMinutes: number;
  trend: boolean;
}

export interface NowcastResult {
  frames: { time: number; data: Uint8Array }[];
  nCols: number;
  nRows: number;
  cellKm: number;
  x0Km: number;
  yTopKm: number;
  vectors: { x: number; y: number; u: number; v: number }[]; // km, km/h
  meanSpeedKmh: number;
  meanDirDeg: number; // direction of motion (toward), degrees from north
  progress?: number;
}

import { bilinear, blockMatch, boxBlur, denseField, downsample, median, type Vec } from './motion.ts';

const N = 1024;
/** the motion field and the paths along it are smooth: worked out this many times coarser */
const FLOW = 16;
const PATH = 8;
const NO_ECHO = -15;

function resample(f: NowcastInputFrame, cellKm: number, minDbz: number, incDbz: number): Float32Array {
  const out = new Float32Array(N * N).fill(NO_ECHO);
  const RE = (6371 * 4) / 3;
  const el = (f.elevAngle * Math.PI) / 180;
  const half = (N * cellKm) / 2;
  const rows = f.nRadials;
  for (let j = 0; j < N; j++) {
    const y = half - (j + 0.5) * cellKm;
    for (let i = 0; i < N; i++) {
      const x = -half + (i + 0.5) * cellKm;
      const s = Math.hypot(x, y);
      const phi = s / RE;
      const r = (RE * Math.sin(phi)) / Math.cos(el + phi);
      const bin = Math.floor(r / f.gateKm - f.firstBin);
      if (bin < 0 || bin >= f.nBins) continue;
      let az = Math.atan2(x, y);
      if (az < 0) az += 2 * Math.PI;
      const row = Math.floor((az / (2 * Math.PI)) * rows) % rows;
      const code = f.data[row * f.nBins + bin];
      if (code >= 2) {
        const dbz = minDbz + (code - 2) * incDbz;
        out[j * N + i] = Math.max(NO_ECHO, dbz);
      }
    }
  }
  return out;
}

self.onmessage = (ev: MessageEvent<NowcastRequest>) => {
  const req = ev.data;
  const post = (msg: unknown, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transfer);
  try {
    const frames = req.frames;
    if (frames.length < 2) throw new Error('Need at least two scans to estimate motion');
    const last = frames[frames.length - 1];
    const rangeKm = Math.min(460, (last.firstBin + last.nBins) * last.gateKm);
    const cellKm = (2 * rangeKm) / N;

    post({ progress: 0.05 });
    const grids = frames.map((f) => resample(f, cellKm, req.minDbz, req.incDbz));
    post({ progress: 0.25 });

    // Motion estimation on a 4x coarser grid, over up to 3 scan pairs.
    const coarse = 4;
    const m = N / coarse;
    const coarseGrids = grids.map((g) => downsample(g, N, coarse));
    const allVecs: (Vec & { perMin: [number, number] })[] = [];
    const pairs = Math.min(3, frames.length - 1);
    for (let k = frames.length - pairs; k < frames.length; k++) {
      const dtMin = (frames[k].time - frames[k - 1].time) / 60000;
      if (dtMin <= 0 || dtMin > 30) continue;
      // search radius: up to ~150 km/h
      const search = Math.max(3, Math.min(10, Math.ceil(((150 / 60) * dtMin) / (cellKm * coarse))));
      const vecs = blockMatch(coarseGrids[k - 1], coarseGrids[k], m, 10, 4, search);
      for (const v of vecs) allVecs.push({ ...v, perMin: [v.u / dtMin, v.v / dtMin] });
      post({ progress: 0.25 + (0.4 * (k - frames.length + pairs + 1)) / pairs });
    }

    // Outlier rejection against the median motion
    const mu = median(allVecs.map((v) => v.perMin[0]));
    const mv = median(allVecs.map((v) => v.perMin[1]));
    const dev = allVecs.map((v) => Math.hypot(v.perMin[0] - mu, v.perMin[1] - mv));
    const mad = median(dev) || 0.05;
    const good = allVecs
      .filter((_, i) => dev[i] < Math.max(4 * mad, 0.15))
      .map((v) => ({ x: v.x, y: v.y, u: v.perMin[0], v: v.perMin[1], w: Math.sqrt(v.w) }));
    const vecSet = good.length ? good : [{ x: m / 2, y: m / 2, u: 0, v: 0, w: 1 }];

    const q4 = FLOW / coarse;
    const { U, V, cu, cv } = denseField(vecSet.map((v) => ({ ...v, x: v.x / q4, y: v.y / q4 })), N, FLOW, N / FLOW / 10);
    // convert coarse cells/min -> fine cells/min
    for (let i = 0; i < U.length; i++) {
      U[i] *= coarse;
      V[i] *= coarse;
    }
    post({ progress: 0.7 });

    // Intensity trend (dBZ/min) from the last two scans, advected-aligned, smoothed heavily.
    let trend: Float32Array | null = null;
    if (req.trend && frames.length >= 2) {
      const a = grids[grids.length - 2];
      const b = grids[grids.length - 1];
      const dtMin = (frames[frames.length - 1].time - frames[frames.length - 2].time) / 60000;
      const t = new Float32Array(N * N);
      for (let j = 0; j < N; j++)
        for (let i = 0; i < N; i++) {
          const k = j * N + i;
          const prev = bilinear(a, N, i - U[k] * dtMin, j - V[k] * dtMin, NO_ECHO);
          t[k] = b[k] > 5 && prev > 5 ? (b[k] - prev) / dtMin : 0;
        }
      trend = boxBlur(boxBlur(t, N, 12), N, 12);
    }

    // Semi-Lagrangian extrapolation
    const latest = grids[grids.length - 1];
    const out: { time: number; data: Uint8Array }[] = [];
    const steps = Math.round(req.leadMinutes / req.stepMinutes);
    const sub = 4; // sub-steps per output step
    const dt = req.stepMinutes / sub;
    // Backward trajectories: track departure points for each grid cell.
    const M = N / PATH;
    const px = new Float32Array(M * M);
    const py = new Float32Array(M * M);
    const start = (i: number) => (i + 0.5) * PATH - 0.5;
    for (let j = 0; j < M; j++)
      for (let i = 0; i < M; i++) {
        px[j * M + i] = start(i);
        py[j * M + i] = start(j);
      }
    // (past the edge the flow carries on as it was there)
    const edge = (v: number) => Math.max(0, Math.min(N - 1, v));
    const flow = (F: Float32Array, x: number, y: number) => bilinear(F, N, edge(x), edge(y), 0);
    for (let s = 1; s <= steps; s++) {
      for (let q = 0; q < sub; q++) {
        for (let k = 0; k < M * M; k++) {
          // midpoint integration
          const mx = px[k] - 0.5 * dt * flow(U, px[k], py[k]);
          const my = py[k] - 0.5 * dt * flow(V, px[k], py[k]);
          px[k] -= dt * flow(U, mx, my);
          py[k] -= dt * flow(V, mx, my);
        }
      }
      const lead = s * req.stepMinutes;
      let field = new Float32Array(N * N);
      for (let k = 0; k < N * N; k++) {
        const i = k % N, j = (k / N) | 0;
        // how far this spot's echo has come, between the four nearest paths
        const gx = Math.max(0, Math.min(M - 1.001, (i + 0.5) / PATH - 0.5));
        const gy = Math.max(0, Math.min(M - 1.001, (j + 0.5) / PATH - 0.5));
        const a = gx | 0, b = gy | 0, tx = gx - a, ty = gy - b, c = b * M + a;
        const mix = (F: Float32Array) => (F[c] * (1 - tx) + F[c + 1] * tx) * (1 - ty) + (F[c + M] * (1 - tx) + F[c + M + 1] * tx) * ty;
        let val = bilinear(latest, N, mix(px) + i - start(gx), mix(py) + j - start(gy), NO_ECHO);
        if (trend && val > 5) val += Math.max(-0.3, Math.min(0.3, trend[k])) * Math.min(lead, 30) * 0.5;
        field[k] = val;
      }
      // scale-dependent smoothing: ~1 km of blur per 20 min of lead (two box passes ≈ Gaussian)
      const radius = Math.round(lead / 20 / cellKm);
      if (radius >= 1) {
        // blur in linear Z to preserve cores better than blurring dBZ
        const z = field.map((d) => (d > NO_ECHO ? Math.pow(10, d / 10) : 0));
        const zb = boxBlur(boxBlur(z, N, radius), N, radius);
        // (smoothed on its own that spreads every echo by the blur's width: it keeps the area it had)
        const cover = boxBlur(boxBlur(field.map((d) => (d > 5 ? 1 : 0)), N, radius), N, radius);
        field = zb.map((zz, k) => (zz > 0.3 && cover[k] > 0.4 ? 10 * Math.log10(zz) : NO_ECHO));
      }
      const data = new Uint8Array(N * N);
      for (let k = 0; k < N * N; k++) {
        const d = field[k];
        if (d <= 0) continue;
        const code = Math.round((d - req.minDbz) / req.incDbz) + 2;
        data[k] = Math.max(2, Math.min(255, code));
      }
      out.push({ time: last.time + lead * 60000, data });
      post({ progress: 0.7 + (0.3 * s) / steps });
    }

    // Storm-motion vectors for display (km/h), about every 30 km
    const vectors: NowcastResult['vectors'] = [];
    const mc = N / FLOW;
    const half = (N * cellKm) / 2;
    for (let j = 1; j < mc; j += 2)
      for (let i = 1; i < mc; i += 2) {
        const k = j * mc + i;
        const cx = (i + 0.5) * FLOW;
        const cy = (j + 0.5) * FLOW;
        if (latest[Math.floor(cy) * N + Math.floor(cx)] < 15) continue;
        vectors.push({
          x: -half + cx * cellKm,
          y: half - cy * cellKm,
          u: cu[k] * coarse * cellKm * 60,
          v: -cv[k] * coarse * cellKm * 60,
        });
      }
    const gu = mu * coarse * cellKm * 60;
    const gv = -mv * coarse * cellKm * 60;
    const result: NowcastResult = {
      frames: out,
      nCols: N,
      nRows: N,
      cellKm,
      x0Km: -half,
      yTopKm: half,
      vectors,
      meanSpeedKmh: Math.hypot(gu, gv),
      meanDirDeg: ((Math.atan2(gu, gv) * 180) / Math.PI + 360) % 360,
    };
    post({ result }, out.map((f) => f.data.buffer));
  } catch (e) {
    post({ error: (e as Error).message });
  }
};
