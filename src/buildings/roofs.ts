// Roofs for small and low buildings. The map only has footprints, so which roof a building
// gets is drawn by lot (always the same one for the same building): gables, hips, gambrels,
// sheds, or flat. An L- or T-shaped house is taken apart into rectangles, each with its own
// roof; where they meet, one runs into the other.

export interface Face {
  /** tile units, tile units, metres above the ground */
  p: [number, number, number][];
  /** east, north, up */
  n: [number, number, number];
  /** along and up the face, metres */
  uv: [number, number][];
  /** a gable end: more of the wall, this long */
  wall: number;
}

/** a rectangle: its middle (tile units), the ridge's direction, half its length and width (metres) */
interface Rect {
  x: number;
  y: number;
  ax: number;
  ay: number;
  L: number;
  W: number;
}

const area = (r: number[]) => {
  let a = 0;
  for (let i = 0, n = r.length; i < n; i += 2) a += r[i] * r[(i + 3) % n] - r[(i + 2) % n] * r[i + 1];
  return Math.abs(a / 2);
};
const inside = (r: number[], x: number, y: number) => {
  let c = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2)
    if (r[i + 1] > y !== r[j + 1] > y && x < ((r[j] - r[i]) * (y - r[i + 1])) / (r[j + 1] - r[i + 1]) + r[i]) c = !c;
  return c;
};

/** the footprint as rectangles, or null if it won't go */
function rects(ring: number[], mpu: number): Rect[] | null {
  const n = ring.length / 2;
  if (n < 4 || n > 28) return null;
  // the smallest box round it, along one of its edges
  let best = Infinity, ax = 1, ay = 0, box = [0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const dx = ring[j * 2] - ring[i * 2], dy = ring[j * 2 + 1] - ring[i * 2 + 1], d = Math.hypot(dx, dy);
    if (d * mpu < 1.5) continue;
    const ux = dx / d, uy = dy / d;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (let k = 0; k < n; k++) {
      const u = ring[k * 2] * ux + ring[k * 2 + 1] * uy, v = ring[k * 2 + 1] * ux - ring[k * 2] * uy;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u);
      v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    if ((u1 - u0) * (v1 - v0) < best) {
      best = (u1 - u0) * (v1 - v0);
      ax = ux; ay = uy;
      box = [u0, u1, v0, v1];
    }
  }
  if (!Number.isFinite(best) || !(best > 0)) return null;
  const A = area(ring);
  // box (in the turned frame, tile units) → rectangle, its ridge the long way
  const rect = (u0: number, u1: number, v0: number, v1: number): Rect => {
    const u = (u0 + u1) / 2, v = (v0 + v1) / 2, lu = ((u1 - u0) / 2) * mpu, lv = ((v1 - v0) / 2) * mpu;
    const x = u * ax - v * ay, y = u * ay + v * ax;
    return lu >= lv ? { x, y, ax, ay, L: lu, W: lv } : { x, y, ax: -ay, ay: ax, L: lv, W: lu };
  };
  if (A / best > 0.9) return [rect(box[0], box[1], box[2], box[3])];

  // a grid through its corners; which cells are in it; the biggest rectangles of those
  const lines = (f: (k: number) => number) => {
    const s = Array.from({ length: n }, (_, k) => f(k)).sort((a, b) => a - b), o = [s[0]];
    for (const v of s) if ((v - o[o.length - 1]) * mpu > 0.9) o.push(v);
    return o;
  };
  const U = lines((k) => ring[k * 2] * ax + ring[k * 2 + 1] * ay), V = lines((k) => ring[k * 2 + 1] * ax - ring[k * 2] * ay);
  const nu = U.length - 1, nv = V.length - 1;
  if (nu < 1 || nv < 1 || nu > 12 || nv > 12) return null;
  const cell: number[] = []; // 0 outside, 1 in it, 2 taken
  for (let j = 0; j < nv; j++)
    for (let i = 0; i < nu; i++) {
      const u = (U[i] + U[i + 1]) / 2, v = (V[j] + V[j + 1]) / 2;
      cell.push(inside(ring, u * ax - v * ay, u * ay + v * ax) ? 1 : 0);
    }
  const out: { i0: number; i1: number; j0: number; j1: number }[] = [];
  let got = 0;
  for (let round = 0; round < 3 && got < A * 0.93; round++) {
    let top = 0, pick = null as (typeof out)[0] | null, fresh = 0;
    for (let j0 = 0; j0 < nv; j0++)
      for (let i0 = 0; i0 < nu; i0++) {
        let wide = nu;
        for (let j1 = j0; j1 < nv; j1++) {
          let i = i0;
          while (i < wide && cell[j1 * nu + i]) i++;
          wide = i;
          if (wide === i0) break;
          for (let i1 = i0 + 1; i1 <= wide; i1++) {
            let f = 0;
            for (let y = j0; y <= j1; y++) for (let x = i0; x < i1; x++) if (cell[y * nu + x] === 1) f += (U[x + 1] - U[x]) * (V[y + 1] - V[y]);
            const all = (U[i1] - U[i0]) * (V[j1 + 1] - V[j0]), score = f * 4 + all;
            if (f > 0 && score > top) {
              top = score;
              fresh = f;
              pick = { i0, i1, j0, j1: j1 + 1 };
            }
          }
        }
      }
    if (!pick || (fresh * mpu * mpu < 5 && round)) break;
    for (let y = pick.j0; y < pick.j1; y++) for (let x = pick.i0; x < pick.i1; x++) cell[y * nu + x] = 2;
    got += fresh;
    out.push(pick);
  }
  if (got < A * 0.84 || got > A * 1.15) return null;
  const boxes = out.map((o) => [U[o.i0], U[o.i1], V[o.j0], V[o.j1]]);
  // a narrower wing across the main part ends at its ridge
  const m = boxes[0];
  for (const b of boxes.slice(1)) {
    const along = m[1] - m[0] >= m[3] - m[2] ? 0 : 2, across = 2 - along; // indices of the main part's long and short sides
    if (b[along + 1] - b[along] > m[across + 1] - m[across]) continue;
    const mid = (m[across] + m[across + 1]) / 2;
    if (b[across] < m[across] - 1e-6 && b[across + 1] > mid) b[across + 1] = Math.min(b[across + 1], b[across + 1] > m[across + 1] + 1e-6 ? b[across + 1] : mid);
    else if (b[across + 1] > m[across + 1] + 1e-6 && b[across] < mid) b[across] = Math.max(b[across], mid);
  }
  return boxes.map((b) => rect(b[0], b[1], b[2], b[3]));
}

/** faces from a rectangle's own frame: s along the ridge, t across it (metres), z up */
function maker(r: Rect, mpu: number, out: Face[]) {
  const bx = -r.ay, by = r.ax;
  return (pts: [number, number, number][], wall: number) => {
    const m = pts.map(([s, t, z]) => [r.ax * s + bx * t, -(r.ay * s + by * t), z]); // metres: east, north, up
    let n = [0, 0, 0];
    for (let i = 0; i < m.length; i++) {
      const a = m[i], b = m[(i + 1) % m.length];
      n[0] += (a[1] - b[1]) * (a[2] + b[2]);
      n[1] += (a[2] - b[2]) * (a[0] + b[0]);
      n[2] += (a[0] - b[0]) * (a[1] + b[1]);
    }
    const l = Math.hypot(n[0], n[1], n[2]);
    if (l < 1e-6) return;
    n = n.map((v) => v / l);
    // roofs face up, gables away from the middle
    const mid = m.reduce((a, q) => [a[0] + q[0], a[1] + q[1]], [0, 0]);
    if (wall ? n[0] * mid[0] + n[1] * mid[1] < 0 : n[2] < 0) n = n.map((v) => -v);
    const h = Math.hypot(n[0], n[1]) || 1, T = [-n[1] / h, n[0] / h, 0];
    const B = [n[1] * T[2] - n[2] * T[1], n[2] * T[0] - n[0] * T[2], n[0] * T[1] - n[1] * T[0]];
    const uv = m.map((q) => [q[0] * T[0] + q[1] * T[1], q[0] * B[0] + q[1] * B[1] + q[2] * B[2]] as [number, number]);
    const u0 = Math.min(...uv.map((q) => q[0])), v0 = Math.min(...uv.map((q) => q[1]));
    out.push({
      p: pts.map(([s, t, z]) => [r.x + (r.ax * s + bx * t) / mpu, r.y + (r.ay * s + by * t) / mpu, Math.max(0, z)]),
      n: n as [number, number, number],
      uv: uv.map((q) => [q[0] - u0, q[1] - v0]),
      wall,
    });
  };
}

/**
 * The roof for a footprint, or null for a flat one. `joined`: it shares walls with a
 * neighbour (no eaves over their side, and its walls stay as tall as they are).
 */
export function roofFor(ring: number[], mpu: number, height: number, seed: number, joined: boolean): { eave: number; faces: Face[] } | null {
  const A = area(ring) * mpu * mpu;
  if (A < 9 || A > 4500) return null;
  let s = seed + 1;
  const rnd = () => {
    s = Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x6d2b79f5;
    s = Math.imul(s ^ (s >>> 13), 0x297a2d39);
    return ((s ^ (s >>> 16)) >>> 0) / 4294967296;
  };
  rnd();
  const lot = rnd(), big = A > 650;
  // (blocks of flats three floors up are more often flat)
  if (lot > (big ? 0.55 : A < 22 ? 0.8 : height > 9.5 ? 0.45 : 0.88)) return null;
  const rs = rects(ring, mpu);
  if (!rs || rs.some((r) => r.W < 1.1) || (big && (rs.length > 1 || rs[0].W > 26))) return null;
  const pick = rnd(), one = rs.length === 1;
  const type = big ? 'gable' : one && (A < 22 ? pick < 0.42 : pick < 0.06) ? 'shed' : one && pick > 0.93 && A > 60 ? 'gambrel' : pick < 0.4 && A > 45 ? 'hip' : 'gable';
  const widest = Math.max(...rs.map((r) => r.W));
  const k = big ? 0.1 + rnd() * 0.12 : Math.min(0.36 + rnd() * 0.42, 4.2 / widest);
  const over = joined || type === 'gambrel' ? 0.05 : big ? 0.2 : 0.45;
  const rise = type === 'gambrel' ? widest * 0.86 : type === 'shed' ? widest * 0.44 : widest * k;
  // the height given is roughly the roof's middle
  const eave = joined ? height : Math.max(Math.min(height, 2.4), height - rise * 0.5);
  const faces: Face[] = [];
  for (const r of rs) {
    const f = maker(r, mpu, faces), { L, W } = r, o = over, e = eave;
    if (type === 'hip') {
      const z0 = e - o * k, z1 = e + W * k, R = Math.max(0, L - W), a = L + o, b = W + o;
      for (const q of [1, -1]) {
        f(R > 0.05 ? [[-a, b * q, z0], [a, b * q, z0], [R, 0, z1], [-R, 0, z1]] : [[-a, b * q, z0], [a, b * q, z0], [0, 0, z1]], 0);
        f([[a * q, -b, z0], [a * q, b, z0], [R * q, 0, z1]], 0);
      }
    } else if (type === 'shed') {
      const kk = 0.22, a = L + o, b = W + o, h = 2 * W * kk;
      f([[-a, -b, e - o * kk], [a, -b, e - o * kk], [a, b, e + h + o * kk], [-a, b, e + h + o * kk]], 0);
      f([[-L, W, e], [L, W, e], [L, W, e + h], [-L, W, e + h]], 2 * L);
      for (const q of [1, -1]) f([[L * q, -W, e], [L * q, W, e], [L * q, W, e + h]], 2 * W);
    } else if (type === 'gambrel') {
      const a = L + 0.3, m = W * 0.6, z1 = e + W * 0.56, z2 = e + W * 0.86;
      for (const q of [1, -1]) {
        f([[-a, W * q, e], [a, W * q, e], [a, m * q, z1], [-a, m * q, z1]], 0);
        f([[-a, m * q, z1], [a, m * q, z1], [a, 0, z2], [-a, 0, z2]], 0);
        f([[L * q, -W, e], [L * q, W, e], [L * q, m, z1], [L * q, 0, z2], [L * q, -m, z1]], 2 * W);
      }
    } else {
      const a = L + o * 0.7, b = W + o, z0 = e - o * k, z1 = e + W * k;
      for (const q of [1, -1]) {
        f([[-a, b * q, z0], [a, b * q, z0], [a, 0, z1], [-a, 0, z1]], 0);
        f([[L * q, -W, e], [L * q, W, e], [L * q, 0, z1]], 2 * W);
      }
    }
  }
  return { eave, faces };
}
