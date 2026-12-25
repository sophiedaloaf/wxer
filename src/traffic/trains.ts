// Amtrak rolling stock at real dimensions, and the equipment each route typically runs.
// The live feed gives where a train is, not its consist: the consist here is the usual
// one for the route (Superliners out West, Viewliners/Amfleets in the East, Chargers and
// Ventures in the Midwest…), not that day's actual train.
//
// A carbody is one skin: a cross-section carried along the car, and a front face that
// stands back from the car's end by `front(u, z)` metres (a raked windscreen, a long
// nose). It is textured by projection, from the side, from above and end on; the paint
// itself is made by src/traffic/trainPaint.ts, which shares `layoutOf`.

import { M, MeshBuilder, type Mesh } from './mesh.ts';

type RGB = [number, number, number];
type V3 = [number, number, number];

export interface CarSpec {
  /** length, width (m); body bottom and top above the rail (m) */
  L: number;
  W: number;
  z0: number;
  z1: number;
  /** where the side turns into the roof (m), and how square that corner is (2 round … 5) */
  eave: number;
  square: number;
  /** how far the side leans in at the sill and at the eave (m), from its widest at `mid` */
  tuck?: [number, number, number];
  /** a locomotive's or power car's nose: how far (m) the front stands back from the car's
   *  end, `u` across (0…1 of the half width) and `z` up (m) */
  nose?: (u: number, z: number) => number;
  /** which paint (trainPaint.ts) */
  paint: string;
  /** coupled in an articulated set: the bogies are shared, under the gaps */
  shared?: boolean;
  gear?: 'diesel' | 'electric';
  /** headlights and marker lamps on the front: x, z, radius (m), red? */
  lamps?: [number, number, number, boolean?][];
  /** the body's average colour, for the light it throws back */
  tone: RGB;
}

/** straight lines between points (z, setback), rounded off over ±`r` metres */
function curve(pts: [number, number][], r = 0.14): (z: number) => number {
  const at = (z: number) => {
    if (z <= pts[0][0]) return pts[0][1];
    for (let i = 1; i < pts.length; i++)
      if (z <= pts[i][0]) return pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * (z - pts[i - 1][0])) / (pts[i][0] - pts[i - 1][0]);
    return pts[pts.length - 1][1];
  };
  return (z) => (at(z - r) + at(z - r / 2) + at(z) * 2 + at(z + r / 2) + at(z + r)) / 6;
}

const p42Rake = curve([[0.9, 0], [1.95, 0.05], [3.05, 0.75], [4.05, 1.4], [4.42, 2.3]], 0.08);
const chargerRake = curve([[0.9, 0.05], [1.4, 0], [2.35, 0.08], [2.75, 0.25], [3.75, 0.95], [4.1, 1.5], [4.3, 2.4]]);
const acsRake = curve([[0.9, 0.1], [1.5, 0.05], [2.35, 0], [2.6, 0.12], [3.65, 0.62], [3.9, 0.95], [4.0, 1.5]], 0.1);
const aveliaRake = curve([[0.55, 0.75], [0.9, 0.2], [1.3, 0], [1.7, 0.08], [2.05, 0.5], [2.35, 1.35], [2.55, 2.1], [3.0, 3.0], [3.5, 3.95], [3.85, 4.95], [4.05, 6.4]], 0.16);

const charger = (paint: string, tone: RGB): CarSpec => ({
  L: 21.6, W: 3.1, z0: 0.95, z1: 4.3, eave: 3.45, square: 2.5, tuck: [0.02, 0.12, 2.2], paint, tone, gear: 'diesel',
  nose: (u, z) => chargerRake(z) + 0.7 * u ** 4,
  lamps: [[-0.98, 2.02, 0.13], [0.98, 2.02, 0.13], [-1.12, 1.78, 0.08, true], [1.12, 1.78, 0.08, true]],
});

export const CARS: Record<string, CarSpec> = {
  // locomotives
  p42: {
    L: 21.0, W: 3.05, z0: 0.95, z1: 4.42, eave: 3.95, square: 2.6, tuck: [0, 0.16, 2.9], paint: 'p42', tone: [0.6, 0.61, 0.62], gear: 'diesel',
    nose: (u, z) => p42Rake(z) + Math.max(0, u - 0.6) * 1.1 + 0.25 * u ** 8,
    lamps: [[-0.2, 2.45, 0.11], [0.2, 2.45, 0.11], [-0.85, 1.45, 0.1], [0.85, 1.45, 0.1]],
  },
  alc42: charger('alc42', [0.13, 0.2, 0.32]),
  sc44: charger('sc44', [0.55, 0.57, 0.6]),
  sc44ca: charger('sc44ca', [0.6, 0.61, 0.64]),
  sc44wa: charger('sc44wa', [0.78, 0.74, 0.64]),
  acs64: {
    L: 20.4, W: 2.98, z0: 0.95, z1: 4.0, eave: 3.45, square: 2.8, tuck: [0, 0.1, 2.4], paint: 'acs64', tone: [0.62, 0.63, 0.65], gear: 'electric',
    nose: (u, z) => acsRake(z) + 0.38 * u ** 5 + 0.1 * u * u,
    lamps: [[-0.98, 2.12, 0.12], [0.98, 2.12, 0.12], [-0.86, 1.9, 0.08, true], [0.86, 1.9, 0.08, true]],
  },
  avelia: {
    L: 21.0, W: 3.1, z0: 0.62, z1: 4.05, eave: 3.05, square: 2.1, tuck: [0.1, 0.12, 1.9], paint: 'avelia', tone: [0.75, 0.78, 0.82], gear: 'electric',
    nose: (u, z) => aveliaRake(z) + 1.75 * u ** 3.2,
    lamps: [],
  },
  // cars
  superliner: { L: 25.9, W: 3.07, z0: 0.45, z1: 4.93, eave: 4.45, square: 2.3, tuck: [0.02, 0.06, 2.2], paint: 'superliner', tone: [0.6, 0.62, 0.64] },
  amfleet: { L: 25.9, W: 3.2, z0: 0.98, z1: 3.87, eave: 3.05, square: 2.0, tuck: [0.16, 0.16, 2.05], paint: 'amfleet', tone: [0.55, 0.58, 0.62] },
  viewliner: { L: 25.9, W: 3.2, z0: 0.95, z1: 4.26, eave: 3.8, square: 2.3, tuck: [0.02, 0.1, 2.3], paint: 'viewliner', tone: [0.58, 0.6, 0.63] },
  venture: { L: 26.0, W: 3.1, z0: 0.9, z1: 4.2, eave: 3.45, square: 2.4, tuck: [0.03, 0.12, 2.2], paint: 'venture', tone: [0.7, 0.7, 0.68] },
  calcar: { L: 25.9, W: 3.1, z0: 0.45, z1: 4.9, eave: 4.35, square: 2.4, tuck: [0.02, 0.06, 2.2], paint: 'calcar', tone: [0.55, 0.57, 0.6] },
  aveliaCar: { L: 18.7, W: 3.1, z0: 0.62, z1: 4.05, eave: 3.15, square: 2.1, tuck: [0.1, 0.1, 1.9], paint: 'aveliaCar', tone: [0.45, 0.55, 0.65], shared: true },
  talgo: { L: 13.1, W: 2.95, z0: 0.4, z1: 3.4, eave: 2.7, square: 2.3, tuck: [0.1, 0.06, 1.8], paint: 'talgo', tone: [0.72, 0.68, 0.6], shared: true },
};

/** where each view of a car lies in its texture, in metres (times `S` for pixels): the
 *  right and left sides, the roof, and the front and rear ends */
export interface Layout {
  /** the texture's size, metres */
  w: number;
  h: number;
  /** height of a side strip, and the z of its bottom */
  hs: number;
  zb: number;
  y: { right: number; left: number; roof: number; ends: number };
}
/** texture pixels per metre at full size */
export const TEXELS = 72;
const PAD = 8 / TEXELS;
export function layoutOf(s: CarSpec): Layout {
  const hs = s.z1 - s.z0 + 0.06;
  const wide = s.L + PAD * 2 > 14.2 ? 2048 / TEXELS : 1024 / TEXELS;
  const y = { right: PAD, left: PAD * 3 + hs, roof: PAD * 5 + hs * 2, ends: PAD * 7 + hs * 2 + s.W };
  const h = Math.ceil(((y.ends + hs + PAD) * TEXELS) / 16) * 16;
  return { w: wide, h: h / TEXELS, hs, zb: s.z0 - 0.03, y };
}

const cache = new Map<string, Mesh>();
export function carMesh(kind: string): Mesh {
  let m = cache.get(kind);
  if (!m) cache.set(kind, (m = buildCar(CARS[kind])));
  return m;
}

/** half the distance between a car's bogie centres (m) */
export const bogieHalf = (s: CarSpec) => (s.shared ? s.L / 2 + COUPLING / 2 : s.nose ? s.L / 2 - 4.1 : s.L / 2 - 3.1);

/** half the width of the body at a height */
function halfWidth(s: CarSpec, z: number): number {
  const [lo, hi, mid] = s.tuck ?? [0, 0, (s.z0 + s.eave) / 2];
  const t = z < mid ? lo * ((mid - z) / (mid - s.z0)) ** 2 : hi * (Math.min(1, (z - mid) / (s.eave - mid))) ** 2;
  return s.W / 2 - t;
}

function buildCar(s: CarSpec): Mesh {
  const lay = layoutOf(s);
  const back = -s.L / 2, front = s.L / 2;
  // the cross-section, from the right sill over the roof to the left one
  const ring: [number, number][] = [];
  const NS = 8, NR = 9;
  // a low skirt is cut away round the bogies, up to here
  const cut = s.L > 15 && s.z0 < 0.6 && !s.nose ? 1.1 : 0;
  for (let i = 0; i < NS; i++) {
    const z = cut && i === 1 ? cut : s.z0 + ((s.eave - s.z0) * i) / NS;
    ring.push([halfWidth(s, z), z]);
  }
  const xe = halfWidth(s, s.eave);
  for (let i = 0; i < NR; i++) {
    const a = (i / NR) * (Math.PI / 2);
    ring.push([xe * Math.cos(a) ** (2 / s.square), s.eave + (s.z1 - s.eave) * Math.sin(a) ** (2 / s.square)]);
  }
  ring.push([0, s.z1]);
  for (let i = ring.length - 2; i >= 0; i--) ring.push([-ring[i][0], ring[i][1]]);
  // …and back along the floor
  const sill = ring.length - 1, xs = ring[0][0];
  for (let i = 1; i <= 8; i++) ring.push([-xs + (2 * xs * i) / 8, s.z0]);
  const K = ring.length;
  const set = (x: number, z: number) => (s.nose ? s.nose(Math.min(1, Math.abs(x) / Math.max(halfWidth(s, Math.min(z, s.eave)), 0.1)), z) : 0);

  // rows of the ring: along the body, then drawn in to the middle of the front face
  const rows: V3[][] = [];
  const bo = bogieHalf(s), arch = 1.95;
  const steps = s.nose ? [0, 0.35, 0.7, 0.85, 0.93, 0.97, 1] : cut ? [0, ...[-bo - arch, -bo + arch, bo - arch, bo + arch].map((y) => y / s.L + 0.5), 1] : [0, 1];
  const open = (j: number, k: number) => cut > 0 && (j === 1 || j === 3) && (k === 0 || k === sill - 1);
  const ends = ring.map(([x, z]) => front - set(x, z));
  for (const f of steps) rows.push(ring.map(([x, z], k) => [x, back + (ends[k] - back) * f, z]));
  const body = rows.length - 1;
  const RINGS = s.nose ? 13 : 1;
  const zm = s.nose ? s.z0 + (s.eave - s.z0) * 0.42 : (s.z0 + s.z1) / 2;
  for (let r = 1; r <= RINGS; r++) {
    const k = 1 - r / RINGS;
    rows.push(ring.map(([x, z]) => [x * k, front - set(x * k, zm + (z - zm) * k), zm + (z - zm) * k]));
  }

  const v: number[] = [], uv: number[] = [];
  // smooth normals, the faces' own added up at each corner (a flat end keeps its edge)
  const flatEnd = !s.nose;
  const nrm = (from: number, to: number) => {
    const n = rows.map((row) => row.map(() => [0, 0, 0] as V3));
    for (let j = from; j < to; j++)
      for (let k = 0; k < K - 1; k++) {
        if (j < body && k >= sill) continue;
        const a = rows[j][k], b = rows[j][k + 1], c = rows[j + 1][k + 1], d = rows[j + 1][k];
        const p = sub(c, a), q = sub(d, b), f = cross(q, p);
        for (const [jj, kk] of [[j, k], [j, k + 1], [j + 1, k + 1], [j + 1, k]]) for (let i = 0; i < 3; i++) n[jj][kk][i] += f[i];
      }
    // (the ring closes on itself round the front)
    for (let j = body; j < rows.length; j++) for (let i = 0; i < 3; i++) n[j][0][i] = n[j][K - 1][i] = n[j][0][i] + n[j][K - 1][i];
    return n;
  };
  const nBody = flatEnd ? nrm(0, body) : nrm(0, rows.length - 1);
  const nFront = flatEnd ? null : nBody;
  const middle: V3 = [0, 0, (s.z0 + s.z1) / 2];
  const put = (p: V3, n: V3, t: [number, number]) => {
    let l = Math.hypot(n[0], n[1], n[2]) || 1;
    // (outward: away from the car's axis, or its front)
    const o = n[0] * p[0] + n[1] * Math.max(0, p[1] - (front - 6)) * 0.3 + n[2] * (p[2] - middle[2]);
    if (o < 0) l = -l;
    v.push(p[0], p[1], p[2], n[0] / l, n[1] / l, n[2] / l, M.BODY);
    uv.push(t[0] / lay.w, t[1] / lay.h);
  };
  const along = (right: boolean, y: number) => PAD + (right ? y - back : front - y);
  const up = (z: number) => lay.zb + lay.hs - z;
  type Map2 = (p: V3) => [number, number];
  const sideMap = (right: boolean): Map2 => (p) => [along(right, p[1]), (right ? lay.y.right : lay.y.left) + up(p[2])];
  const roofMap: Map2 = (p) => [along(true, p[1]), lay.y.roof + p[0] + s.W / 2];
  const frontMap: Map2 = (p) => [PAD + s.W / 2 - p[0], lay.y.ends + up(p[2])];
  const rearMap: Map2 = (p) => [PAD * 3 + s.W * 1.5 + p[0], lay.y.ends + up(p[2])];
  const quad = (p: V3[], n: V3[], map: Map2) => {
    for (const i of [0, 2, 1, 0, 3, 2]) put(p[i], n[i], map(p[i]));
  };
  for (let j = 0; j < rows.length - 1; j++) {
    const isFront = j >= body;
    for (let k = 0; k < K - 1; k++) {
      if (!isFront && (k >= sill || open(j, k))) continue;
      const p = [rows[j][k], rows[j][k + 1], rows[j + 1][k + 1], rows[j + 1][k]];
      const N: V3 = [0, 1, 0];
      const n = isFront && !nFront ? [N, N, N, N] : [nBody[j][k], nBody[j][k + 1], nBody[j + 1][k + 1], nBody[j + 1][k]];
      const dx = Math.abs(ring[k + 1][0] - ring[k][0]), dz = Math.abs(ring[k + 1][1] - ring[k][1]);
      quad(p, n, isFront ? frontMap : dx > dz * 1.4 ? roofMap : sideMap(ring[k][0] + ring[k + 1][0] > 0));
    }
  }
  // the rear end
  const mid: V3 = [0, back, zm], N: V3 = [0, -1, 0];
  for (let k = 0; k < K - 1; k++) for (const p of [mid, rows[0][k + 1], rows[0][k]]) {
    v.push(p[0], p[1], p[2], N[0], N[1], N[2], M.BODY);
    const t = rearMap(p);
    uv.push(t[0] / lay.w, t[1] / lay.h);
  }

  const b = new MeshBuilder();
  // (over the wheels: a dark box to look into)
  if (cut) for (const y of [bo, -bo]) b.box(0, y, cut + 0.04, s.W - 0.1, arch * 2, 0.06, M.FRAME);
  // the floor, following the front
  for (const j of Array.from({ length: body }, (_, i) => i)) if (!(cut && (j === 1 || j === 3))) b.quad(rows[j][0], rows[j][sill], rows[j + 1][sill], rows[j + 1][0], M.FRAME, [0, rows[j][0][1], s.z0 + 1]);
  gear(b, s, (x, z) => front - set(x, z));
  const extra = b.build();
  const data = new Float32Array(v.length + extra.data.length);
  data.set(v);
  data.set(extra.data, v.length);
  const st = new Float32Array((data.length / 7) * 2).fill(-1);
  st.set(uv);
  return { data, count: data.length / 7, min: extra.min, max: extra.max, uv: st };
}

/** what hangs under, stands on and joins the carbody */
function gear(b: MeshBuilder, s: CarSpec, frontAt: (x: number, z: number) => number) {
  const back = -s.L / 2, front = s.L / 2;
  const F = M.FRAME, W = M.WHEEL, S = M.ENGINE;
  const loco = !!s.nose;
  const bo = bogieHalf(s);

  // ---- bogies: wheelsets, side frames dropped between the axles, coil springs, dampers
  const r = loco ? 0.52 : s.L < 15 ? 0.4 : 0.46, half = loco ? 1.4 : 1.3;
  const wheels = (y: number) => {
    for (const x of [-0.76, 0.76]) {
      b.cylinder([x, y, r], r, 0.13, 'x', W, 18);
      b.cylinder([x * 1.02, y, r], r * 0.62, 0.15, 'x', F, 14);
      b.cylinder([x * 1.34, y, r], 0.13, 0.22, 'x', S, 10);
      b.box(x * 1.33, y, r + 0.02, 0.2, 0.36, 0.34, F);
    }
    b.cylinder([0, y, r], 0.09, 1.5, 'x', F, 8);
  };
  const bogie = (y: number) => {
    wheels(y - half);
    wheels(y + half);
    for (const x of [-1.03, 1.03]) {
      b.box(x, y, 0.5, 0.15, 1.3, 0.2, F);
      for (const e of [-1, 1]) {
        b.prism([x, y + e * 0.6, 0.52], [x, y + e * 0.85, 0.78], 0.085, F);
        b.box(x, y + e * (half - 0.05), 0.82, 0.15, 1.05, 0.13, F);
        b.cylinder([x, y + e * 0.38, 0.72], 0.13, 0.26, 'z', S, 10);
        b.prism([x * 1.1, y + e * 0.2, 0.92], [x * 1.1, y + e * 0.95, 0.62], 0.035, S);
      }
      b.box(x, y, 0.88, 0.3, 0.9, 0.12, F);
    }
    b.box(0, y, 0.7, 2.0, 0.5, 0.24, F);
  };
  if (s.L < 15) for (const y of [bo, -bo]) wheels(y);
  else for (const y of [bo, -bo]) bogie(y);

  // ---- under the floor: tanks, batteries, compressors, no two alike
  if (s.z0 > 0.7) {
    const span = bo - half - 0.9;
    if (loco) {
      const w = s.W * 0.86;
      if (s.gear === 'diesel') {
        // the fuel tank, its lower edges cut away
        const y0 = -span * 0.75, y1 = span * 0.75;
        b.hexa([[-w * 0.36, y0, 0.32], [w * 0.36, y0, 0.32], [w * 0.36, y1, 0.32], [-w * 0.36, y1, 0.32], [-w / 2, y0, 0.98], [w / 2, y0, 0.98], [w / 2, y1, 0.98], [-w / 2, y1, 0.98]], F);
      } else b.box(0, 0, 0.66, w, span * 1.7, 0.6, F);
      for (const x of [-1, 1]) b.cylinder([x * w * 0.4, -span * 0.9, 0.72], 0.17, 1.2, 'y', S, 10);
    } else {
      let y = -span;
      for (let i = 0; y < span - 0.6; i++) {
        const q = (n: number) => ((Math.sin((i + 1) * n * 12.9898) * 43758.5453) % 1 + 1) % 1;
        const l = 0.7 + q(1) * 1.7, h = 0.3 + q(2) * 0.3;
        if (q(3) < 0.25) for (const x of [-1, 1]) b.cylinder([x * 0.95, y + l / 2, s.z0 - 0.27], 0.2, l, 'y', S, 10);
        else for (const x of [-1, 1]) b.box(x * (s.W * 0.27), y + l / 2, s.z0 - h / 2, s.W * (0.3 + 0.08 * q(4)), l, h, F);
        y += l + 0.15 + q(5) * 0.7;
      }
      b.box(0, 0, s.z0 - 0.12, 0.5, span * 2, 0.24, F);
    }
  }

  // ---- the ends: couplers, hoses, gangways
  const coupler = (y: number, d: number) => {
    b.box(0, y + d * 0.3, 0.86, 0.22, 0.7, 0.22, F);
    b.box(0, y + d * 0.62, 0.86, 0.34, 0.24, 0.34, S);
    for (const x of [-0.45, 0.45]) b.prism([x, y - d * 0.05, 0.85], [x * 0.7, y + d * 0.4, 0.55], 0.03, F);
  };
  const gangway = (y: number, d: number) => {
    const top = Math.min(s.z0 + 2.55, s.z1 - 0.35), lo = s.z0 + (s.z0 < 0.7 && s.z1 > 4.5 ? 2.1 : 0.15);
    const t = Math.min(lo + 2.2, top + (s.z1 > 4.5 ? 1.7 : 0));
    for (const x of [-0.62, 0.62]) b.box(x, y + d * 0.22, (lo + t) / 2, 0.2, 0.46, t - lo, F);
    b.box(0, y + d * 0.22, t, 1.44, 0.46, 0.18, F);
    b.box(0, y + d * 0.2, lo - 0.04, 1.3, 0.42, 0.06, S);
  };
  if (s.shared && !loco) {
    // articulated: a bellows the size of the body fills the gap
    for (const d of [-1, 1]) for (let i = 0; i < 3; i++) b.box(0, d * (s.L / 2 + 0.06 + i * 0.15), (s.z0 + s.z1) / 2 + 0.05, s.W * (i & 1 ? 0.84 : 0.88), 0.1, (s.z1 - s.z0) * 0.86, F);
  } else {
    coupler(back, -1);
    if (!loco) coupler(front, 1);
    if (!loco) (gangway(back, -1), gangway(front, 1));
    else gangway(back, -1);
    // grab irons by the end doors, and the marker lamps
    for (const x of [-1, 1]) b.cylinder([x * (s.W / 2 - 0.22), back - 0.02, Math.min(3.5, s.z1 - 0.7)], 0.07, 0.06, 'y', M.RED, 10);
  }

  if (!loco) return;
  // ---- a locomotive's own
  for (const [x, z, rr, red] of s.lamps ?? []) b.cylinder([x, frontAt(x, z) - 0.02, z], rr, 0.12, 'y', red ? M.RED : M.LAMP, 14);
  const side = s.W / 2;
  if (s.paint !== 'avelia') {
    // the pilot: a plough in two faces, with the coupler over it
    const y = front - 0.25, w = s.W * 0.46;
    b.hexa([[-w, y - 0.75, 0.16], [w, y - 0.75, 0.16], [w * 0.9, y - 0.02, 0.16], [-w * 0.9, y - 0.02, 0.16], [-w, y - 0.75, 0.62], [w, y - 0.75, 0.62], [w * 0.9, y - 0.16, 0.62], [-w * 0.9, y - 0.16, 0.62]], s.paint === 'p42' ? M.FRAME : M.ENGINE);
    b.box(0, front - 0.6, 0.8, s.W * 0.88, 0.8, 0.4, F);
    coupler(front - 0.25, 1);
    // cab steps and their handrails
    const cab = front - (s.paint === 'p42' ? 3.0 : 3.15);
    for (const x of [-1, 1]) {
      for (let i = 0; i < 3; i++) b.box(x * (side - 0.12), cab, 0.42 + i * 0.24, 0.26, 0.6, 0.03, S);
      for (const e of [-0.33, 0.33]) {
        b.box(x * (side - 0.03), cab + e, 0.68, 0.05, 0.05, 0.6, F);
        b.prism([x * (side + 0.05), cab + e * 1.35, 1.15], [x * (side + 0.05), cab + e * 1.35, 2.55], 0.02, S);
      }
      // mirrors
      b.box(x * (side + 0.07), cab + 0.9, 2.95, 0.1, 0.07, 0.42, F);
    }
  } else {
    // the power car's skirts between the wheels
    for (const x of [-1, 1]) b.box(x * (side - 0.2), 0, 0.5, 0.08, s.L - 13, 0.34, F);
  }
  // ---- on the roof
  const z = s.z1;
  if (s.gear === 'diesel') {
    for (const x of [-0.35, 0.35]) b.cylinder([x, front - 3.1, z + 0.07], 0.09, 0.2, 'z', x < 0 ? M.LAMP : M.RED, 10);
    // horns
    for (const x of [-0.12, 0, 0.12]) b.prism([x, front - 4.4, z + 0.12], [x * 1.3, front - 3.95, z + 0.12], 0.05, S);
    // the exhaust, and the radiator fans sunk in their rings
    b.box(0, s.paint === 'p42' ? -1.5 : 0.5, z + 0.05, 0.75, 1.1, 0.16, F);
    for (let k = 0; k < (s.paint === 'p42' ? 2 : 3); k++) {
      b.cylinder([0, back + 2.0 + k * 1.75, z + 0.02], 0.72, 0.12, 'z', S, 24);
      b.cylinder([0, back + 2.0 + k * 1.75, z + 0.025], 0.64, 0.14, 'z', F, 24);
    }
  } else {
    const pan = (y: number, raised: boolean) => {
      b.box(0, y, z + 0.1, 1.0, 1.9, 0.08, F);
      for (const x of [-0.45, 0.45]) for (const e of [-0.8, 0.8]) b.cylinder([x, y + e, z + 0.04], 0.07, 0.2, 'z', M.RUST, 8);
      const knee: V3 = raised ? [0, y - 1.15, z + 0.85] : [0, y - 1.3, z + 0.26];
      const top: V3 = raised ? [0, y + 0.55, z + 1.55] : [0, y + 0.6, z + 0.36];
      b.prism([-0.3, y + 0.5, z + 0.15], knee, 0.045, S);
      b.prism([0.3, y + 0.5, z + 0.15], knee, 0.045, S);
      b.prism(knee, [-0.4, top[1], top[2]], 0.032, S);
      b.prism(knee, [0.4, top[1], top[2]], 0.032, S);
      for (const e of [-0.18, 0.18]) {
        b.box(0, top[1] + e, top[2] + 0.05, 1.25, 0.06, 0.04, F);
        for (const x of [-1, 1]) b.prism([x * 0.62, top[1] + e, top[2] + 0.05], [x * 0.92, top[1] + e, top[2] - 0.12], 0.02, F);
      }
    };
    pan(s.paint === 'avelia' ? -5.5 : -5.4, true);
    if (s.paint !== 'avelia') pan(4.4, false);
    // the high-voltage line and its insulators
    b.prism([0.55, -4.2, z + 0.25], [0.55, 2.6, z + 0.25], 0.025, S);
    for (const y of [-4, -2, 0, 2]) b.cylinder([0.55, y, z + 0.1], 0.06, 0.28, 'z', M.RUST, 8);
    for (const y of [-2.4, 0.2]) b.box(-0.2, y, z + 0.04, 0.9, 1.5, 0.16, F);
  }
}

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

export interface Consist {
  /** car kinds, front to back */
  cars: string[];
}

const rep = (k: string, n: number) => Array.from({ length: n }, () => k);

/** the usual consist for a route (Amtraker's route names) */
export function consistFor(route: string): Consist {
  const r = route.toLowerCase();
  if (r.includes('acela')) return { cars: ['avelia', ...rep('aveliaCar', 9), 'avelia'] };
  if (/zephyr|empire builder|southwest chief|coast starlight|sunset|texas eagle|city of new orleans|capitol limited|floridian/.test(r) && !/illinois zephyr/.test(r))
    return { cars: ['alc42', 'alc42', ...rep('superliner', 8)] };
  if (r.includes('auto train')) return { cars: ['p42', 'p42', ...rep('superliner', 10)] };
  if (/crescent|silver|palmetto|lake shore|cardinal|meteor|star/.test(r)) return { cars: ['p42', ...rep('viewliner', 3), ...rep('amfleet', 5)] };
  if (/northeast regional|keystone|vermonter|carolinian/.test(r)) return { cars: ['acs64', ...rep('amfleet', 7)] };
  if (/cascades/.test(r)) return { cars: ['sc44wa', ...rep('talgo', 12)] };
  if (/capitol corridor|san joaquin|gold runner|surfliner/.test(r)) return { cars: ['sc44ca', ...rep('calcar', 5)] };
  if (/hiawatha|wolverine|lincoln|illini|saluki|blue water|pere marquette|river runner|sandburg|illinois zephyr|borealis/.test(r))
    return { cars: ['sc44', ...rep('venture', 5)] };
  return { cars: ['p42', ...rep('amfleet', 5)] };
}

/** gap between coupled cars (m): couplers and diaphragms */
export const COUPLING = 0.9;
