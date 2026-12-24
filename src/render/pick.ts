// What's under a point of the screen when it isn't lying on the ground: a scan drawn at
// its beam's height, or the 3D volume. Both follow the line of sight through the point.

import { invert } from './globe.ts';

type V3 = [number, number, number];

/** the line of sight through a point (-1…1 across and up the screen), in the matrix's own space */
export function sight(inv: ArrayLike<number>, nx: number, ny: number): { from: V3; dir: V3 } | null {
  const at = (z: number) => {
    const o = [0, 1, 2, 3].map((r) => inv[r] * nx + inv[4 + r] * ny + inv[8 + r] * z + inv[12 + r]);
    return [o[0] / o[3], o[1] / o[3], o[2] / o[3]] as V3;
  };
  const a = at(-1), b = at(1);
  if (![...a, ...b].every(Number.isFinite)) return null;
  return { from: a, dir: [b[0] - a[0], b[1] - a[1], b[2] - a[2]] };
}

/** the part of a line of sight inside a box, as [start, end] along it */
export function inside(s: { from: V3; dir: V3 }, lo: V3, hi: V3): [number, number] | null {
  let a = 0, b = 1;
  for (let k = 0; k < 3; k++) {
    if (Math.abs(s.dir[k]) < 1e-15) {
      if (s.from[k] < lo[k] || s.from[k] > hi[k]) return null;
      continue;
    }
    const p = (lo[k] - s.from[k]) / s.dir[k], q = (hi[k] - s.from[k]) / s.dir[k];
    a = Math.max(a, Math.min(p, q));
    b = Math.min(b, Math.max(p, q));
  }
  return a < b ? [a, b] : null;
}

/**
 * Where the line of sight through a screen point first meets a surface of height(x, y)
 * (all in Mercator units; NaN where there's no surface). `t` is how far along it.
 */
export function meet(flat: Float64Array, nx: number, ny: number, height: (x: number, y: number) => number, lo: V3, hi: V3): { x: number; y: number; t: number; s: { from: V3; dir: V3 } } | null {
  const inv = invert(flat);
  const s = inv && sight(inv, nx, ny);
  const span = s && inside(s, lo, hi);
  if (!s || !span) return null;
  const p = (t: number) => [s.from[0] + s.dir[0] * t, s.from[1] + s.dir[1] * t, s.from[2] + s.dir[2] * t];
  const above = (t: number) => {
    const [x, y, z] = p(t);
    return z - height(x, y);
  };
  const N = 400;
  let t0 = span[0], f0 = above(t0);
  for (let i = 1; i <= N; i++) {
    const t1 = span[0] + ((span[1] - span[0]) * i) / N, f1 = above(t1);
    if (f0 * f1 <= 0) {
      let a = t0, b = t1;
      for (let k = 0; k < 24; k++) {
        const m = (a + b) / 2;
        if (above(m) * f0 > 0) a = m;
        else b = m;
      }
      const [x, y] = p(b);
      return { x, y, t: b, s };
    }
    t0 = t1;
    f0 = f1;
  }
  return null;
}
