// Amtrak rolling stock at real dimensions, and the equipment each route typically runs.
// The live feed gives where a train is, not its consist: the consist here is the usual
// one for the route (Superliners out West, Viewliners/Amfleets in the East, Chargers and
// Ventures in the Midwest…), not that day's actual train.

import { M, MeshBuilder, type Mesh } from './mesh.ts';

type RGB = [number, number, number];

interface CarSpec {
  /** length, width (m); body bottom and top above the rail (m) */
  L: number;
  W: number;
  z0: number;
  z1: number;
  /** paint bands up the side: [from, to (0…1 of the body height), material]. A window
   *  band (WIN) on a locomotive is its cab's side windows, drawn on the cab only. */
  bands: [number, number, number][];
  /** windows along both sides: [bottom, top (0…1 of the body height), width, pitch (m)] */
  win?: [number, number, number, number][];
  /** side doors: centre along the car (m from the middle), and top (0…1 of the height) */
  doors?: { y: number[]; top: number; w?: number };
  /**
   * nose at the front: length (m), how far down the top comes (0…1 of the height), how
   * much the sides pull in; `shoulder` (0…1): only the body above it slopes down (the
   * paint below runs straight to the front); `ws`: which of the slope's six steps the windscreen spans (from, to)
   */
  nose?: { len: number; drop: number; point?: number; shoulder?: number; ws?: [number, number] };
  /** cab length behind the nose (m): where a locomotive's side windows are */
  cab?: number;
  /** roof gear: a pantograph (electric), or radiator fans (diesel) */
  pantograph?: boolean;
  fans?: number;
  /** roof shape: how much of the height the roof curve takes */
  roof?: number;
}

const WIN = M.DARK, STRIPE = M.BELLY, ACCENT = M.TAIL, BODY = M.BODY;

export const CARS: Record<string, CarSpec> = {
  // locomotives
  p42: { L: 21.0, W: 3.05, z0: 0.95, z1: 4.42, bands: [[0.12, 0.2, STRIPE], [0.2, 0.25, ACCENT], [0.6, 0.76, WIN]], nose: { len: 3.2, drop: 0.38, shoulder: 0.5, ws: [2, 5] }, cab: 2.2, fans: 2, roof: 0.1 },
  alc42: { L: 21.6, W: 3.2, z0: 0.95, z1: 4.3, bands: [[0.1, 0.22, STRIPE], [0.6, 0.76, WIN]], nose: { len: 3.4, drop: 0.3, point: 0.12, shoulder: 0.52, ws: [2, 5] }, cab: 2.2, fans: 2, roof: 0.14 },
  sc44: { L: 21.6, W: 3.2, z0: 0.95, z1: 4.3, bands: [[0.1, 0.24, STRIPE], [0.24, 0.3, ACCENT], [0.6, 0.76, WIN]], nose: { len: 3.4, drop: 0.3, point: 0.12, shoulder: 0.52, ws: [2, 5] }, cab: 2.2, fans: 2, roof: 0.14 },
  acs64: { L: 20.4, W: 3.0, z0: 0.95, z1: 4.0, bands: [[0.1, 0.2, STRIPE], [0.2, 0.26, ACCENT], [0.58, 0.76, WIN]], nose: { len: 1.4, drop: 0.12, shoulder: 0.5, ws: [1, 5] }, cab: 2.0, pantograph: true, roof: 0.1 },
  acelaPower: { L: 21.2, W: 3.2, z0: 0.9, z1: 4.1, bands: [[0.08, 0.2, STRIPE], [0.52, 0.68, WIN]], nose: { len: 6.5, drop: 0.55, point: 0.35, shoulder: 0.4, ws: [1, 3] }, cab: 1.2, pantograph: true, roof: 0.2 },
  // cars
  superliner: {
    L: 25.9, W: 3.07, z0: 0.45, z1: 4.93, roof: 0.12,
    bands: [[0.44, 0.48, ACCENT], [0.48, 0.53, STRIPE]],
    win: [[0.22, 0.37, 0.95, 2.05], [0.57, 0.78, 1.45, 1.95]],
    doors: { y: [0], top: 0.44, w: 1.1 },
  },
  amfleet: {
    L: 25.9, W: 3.2, z0: 0.95, z1: 3.95, roof: 0.28,
    bands: [[0.3, 0.35, ACCENT], [0.35, 0.42, STRIPE]],
    win: [[0.45, 0.68, 0.6, 1.08]],
    doors: { y: [-11.6, 11.6], top: 0.86 },
  },
  viewliner: {
    L: 25.9, W: 3.2, z0: 0.95, z1: 4.1, roof: 0.2,
    bands: [[0.26, 0.31, ACCENT], [0.31, 0.37, STRIPE]],
    win: [[0.4, 0.6, 0.95, 2.2], [0.7, 0.8, 0.95, 2.2]],
    doors: { y: [11.6], top: 0.84 },
  },
  venture: {
    L: 26.0, W: 3.05, z0: 0.95, z1: 4.0, roof: 0.2,
    bands: [[0.1, 0.22, STRIPE]],
    win: [[0.38, 0.7, 1.6, 2.2]],
    doors: { y: [-10.8, 10.8], top: 0.86, w: 1.2 },
  },
  calcar: {
    L: 25.9, W: 3.2, z0: 0.45, z1: 4.9, roof: 0.12,
    bands: [[0.12, 0.2, STRIPE], [0.44, 0.48, ACCENT]],
    win: [[0.24, 0.38, 1.0, 2.0], [0.57, 0.78, 1.35, 1.9]],
    doors: { y: [-7.5, 7.5], top: 0.44, w: 1.2 },
  },
  acelaCar: {
    L: 18.8, W: 3.2, z0: 0.9, z1: 4.1, roof: 0.22,
    bands: [[0.08, 0.2, STRIPE]],
    win: [[0.44, 0.66, 1.1, 1.5]],
    doors: { y: [8.0], top: 0.84 },
  },
  talgo: {
    L: 13.1, W: 2.95, z0: 0.35, z1: 3.4, roof: 0.25,
    bands: [[0.0, 0.25, STRIPE], [0.25, 0.32, ACCENT]],
    win: [[0.42, 0.68, 1.0, 1.6]],
  },
};

const cache = new Map<string, Mesh>();
export function carMesh(kind: string): Mesh {
  let m = cache.get(kind);
  if (!m) cache.set(kind, (m = buildCar(CARS[kind])));
  return m;
}

/** half the distance between a car's bogie centres (m) */
export const bogieHalf = (L: number) => (L > 15 ? L / 2 - 2.6 : L / 2 - 1.2);

/** a boxy section with points on every band edge (crisp colour bands) and a rounded roof */
function profile(spec: CarSpec): [number, number][] {
  const roof = spec.roof ?? 0.15;
  // normalised: x −1…1 across, z −1…1 bottom to top
  const top = 1 - roof * 2;
  const zs = new Set<number>([-1, top, -0.9]);
  for (const [a, b, m] of spec.bands) {
    if (m === WIN && spec.nose) continue; // a locomotive's cab windows are separate panels
    zs.add(-1 + 2 * a);
    zs.add(-1 + 2 * b);
  }
  // an edge where the nose's slope starts
  if (spec.nose) zs.add(-1 + 2 * (spec.nose.shoulder ?? 0.5));
  const side = [...zs].filter((z) => z <= top && z >= -1).sort((a, b) => b - a);
  const out: [number, number][] = [[0, 1]];
  // roof arc to the right eave
  const N = 8;
  for (let i = 1; i <= N; i++) {
    const a = (i / N) * (Math.PI / 2);
    out.push([0.12 + 0.88 * Math.sin(a), top + (1 - top) * Math.cos(a)]);
  }
  // the sides: straight, tucked in a little at the sill
  for (const z of side) if (z < top) out.push([z < -0.95 ? 0.96 : 1, z]);
  out.push([0, -1]);
  // the left: mirror (bottom to top)
  const right = out.slice(1, out.length - 1);
  for (let i = right.length - 1; i >= 0; i--) out.push([-right[i][0], right[i][1]]);
  return out;
}

function buildCar(s: CarSpec): Mesh {
  const b = new MeshBuilder();
  const H = s.z1 - s.z0;
  const hz = H / 2, zc = (s.z0 + s.z1) / 2;
  const prof = profile(s);
  const back = -s.L / 2, front = s.L / 2;
  // stations along the car: where the roof is (top) and how much the sides pull in
  const st: { y: number; top: number; pinch: number }[] = [{ y: back, top: s.z1, pinch: 0 }];
  let slopeJ = 99; // first gap on the nose's slope
  let noseAt = front;
  if (s.nose) {
    noseAt = front - s.nose.len;
    st.push({ y: noseAt, top: s.z1, pinch: 0 });
    slopeJ = st.length - 1;
    const N = 6;
    for (let i = 1; i <= N; i++) {
      const f = i / N;
      st.push({ y: noseAt + s.nose.len * f, top: s.z1 - H * s.nose.drop * f ** 1.6, pinch: (s.nose.point ?? 0.08) * f ** 2.2 });
    }
  } else st.push({ y: front, top: s.z1, pinch: 0 });
  // Only the body above the shoulder comes down toward the front: below it the sides,
  // the paint and the stripes run straight to the nose, and the band above (with the
  // windscreen) is squeezed into the slope, so its edges stay straight lines across it.
  const shoulder = s.nose ? s.z0 + H * (s.nose.shoulder ?? 0.5) : s.z1;
  const pt = (i: number, j: number): [number, number, number] => {
    const [px, pz] = prof[i % prof.length];
    const t = st[j];
    const h = (pz + 1) / 2;
    const z0 = s.z0 + H * h;
    const z = z0 <= shoulder ? z0 : shoulder + ((z0 - shoulder) * (t.top - shoulder)) / (s.z1 - shoulder);
    const k = 1 - t.pinch * Math.min(1, Math.max(0, (h - 0.2) / 0.8));
    return [px * (s.W / 2) * k, t.y, z];
  };
  const ws = s.nose?.ws;
  const matAt = (j: number, x: number, h: number) => {
    const roofAt = 1 - (s.roof ?? 0.15) - 0.01;
    // the windscreen: across the steep middle of the nose's slope (where the roof faces
    // forward), short of the side pillars and of the nose's lip
    if (ws && j >= slopeJ + ws[0] && j < slopeJ + ws[1] && h >= roofAt && Math.abs(x) < 0.78) return WIN;
    if (h >= roofAt) return M.WING;
    for (const [a, c, m] of s.bands) if (m !== WIN && h >= a - 1e-3 && h <= c + 1e-3) return m;
    if (h < 0.05) return M.DARK;
    return BODY;
  };
  const P = prof.length;
  for (let j = 0; j < st.length - 1; j++) {
    const mid: [number, number, number] = [0, (st[j].y + st[j + 1].y) / 2, (s.z0 + Math.min(st[j].top, st[j + 1].top)) / 2];
    for (let i = 0; i < P; i++) {
      const pm = prof[i], pn = prof[(i + 1) % P];
      const m = matAt(j, (pm[0] + pn[0]) / 2, ((pm[1] + pn[1]) / 2 + 1) / 2);
      b.quad(pt(i, j), pt(i + 1, j), pt(i + 1, j + 1), pt(i, j + 1), m, mid);
    }
  }
  // the end faces, in horizontal strips between the profile's two sides, so the paint
  // bands wrap around the ends (the profile is symmetric: top, the right side down to
  // the bottom, then the left side back up)
  const R = P / 2;
  for (const [j, dir] of [[0, -1], [st.length - 1, 1]] as const) {
    const out: [number, number, number] = [0, st[j].y - dir, (s.z0 + st[j].top) / 2];
    for (let k = 0; k < R; k++) {
      const h = ((prof[k][1] + prof[k + 1][1]) / 2 + 1) / 2;
      let m: number = BODY;
      for (const [a0, c0, mm] of s.bands) if (mm !== WIN && h >= a0 - 1e-3 && h <= c0 + 1e-3) m = mm;
      if (h < 0.05) m = M.DARK;
      b.quad(pt(k, j), pt(k + 1, j), pt((P - k - 1) % P, j), pt((P - k) % P, j), m, out);
    }
  }
  const side = s.W / 2;
  const zOf = (h: number) => s.z0 + H * h;

  // doors (a grey panel with a small window), then the windows between them
  const doorW = s.doors?.w ?? 0.95;
  for (const y of s.doors?.y ?? []) {
    const top = zOf(s.doors!.top);
    for (const sx of [1, -1]) {
      b.box(sx * (side - 0.004), y, (s.z0 + 0.06 + top) / 2, 0.03, doorW, top - s.z0 - 0.06, M.ENGINE);
      b.box(sx * (side + 0.004), y, top - 0.55, 0.03, doorW * 0.5, 0.6, WIN);
    }
  }
  // a locomotive's cab side windows: on the cab's straight sides, behind the nose
  if (s.nose) {
    const band = s.bands.find(([, , m]) => m === WIN);
    if (band) {
      const cab = s.cab ?? 2;
      const w = Math.min(1.5, cab * 0.7);
      for (const sx of [1, -1]) b.box(sx * (side + 0.002), noseAt - cab / 2, (zOf(band[0]) + zOf(band[1])) / 2, 0.03, w, zOf(band[1]) - zOf(band[0]), WIN);
    }
  }
  for (const [h0, h1, w, pitch] of s.win ?? []) {
    const margin = s.nose ? 0 : 1.2;
    const lo = back + margin, hi = (s.nose ? noseAt - (s.cab ?? 2) : front) - margin;
    const n = Math.floor((hi - lo - w) / pitch) + 1;
    const first = (lo + hi) / 2 - ((n - 1) * pitch) / 2;
    for (let k = 0; k < n; k++) {
      const y = first + k * pitch;
      if (s.doors?.y.some((d) => Math.abs(d - y) < doorW / 2 + w / 2 + 0.15)) continue;
      for (const sx of [1, -1]) b.box(sx * (side + 0.002), y, (zOf(h0) + zOf(h1)) / 2, 0.03, w, zOf(h1) - zOf(h0), WIN);
    }
  }

  // running gear: bogies (side frames, bolster, wheels) or a Talgo's single axle sets
  const bo = bogieHalf(s.L);
  const wheel = (y: number, r: number) => {
    for (const x of [-0.75, 0.75]) b.disc([x, y, r], r, 0.13, 'x', M.DARK);
    b.box(0, y, r, 1.4, 0.16, 0.16, M.DARK); // axle
  };
  if (s.L > 15) {
    for (const y of [bo, -bo]) {
      for (const x of [-1.0, 1.0]) b.box(x, y, 0.55, 0.14, 3.0, 0.32, M.DARK);
      b.box(0, y, Math.min(0.78, s.z0 - 0.08), 2.3, 0.6, 0.22, M.DARK);
      wheel(y - 1.3, 0.46);
      wheel(y + 1.3, 0.46);
    }
  } else wheel(-bo, 0.4);
  // underframe tanks and boxes between the bogies (a low floor leaves no room)
  if (s.z0 > 0.7) {
    b.box(0, 0, s.z0 - 0.3, s.W * 0.62, s.L > 15 ? (bo - 1.9) * 2 : s.L * 0.4, 0.55, M.DARK);
  }
  // couplers and gangway diaphragms at each coupled end
  const ends = s.nose ? [back] : [back, front];
  for (const y of ends) {
    const out = Math.sign(y);
    b.box(0, y + out * 0.25, 0.88, 0.3, 0.55, 0.28, M.DARK);
    if (!s.nose) {
      const dh = Math.min(H - 0.45, 2.35);
      b.box(0, y + out * 0.22, s.z0 + 0.3 + dh / 2, Math.min(s.W * 0.72, 2.25), 0.44, dh, M.DARK);
    }
  }
  if (s.nose) {
    // pilot (plough) and the lights on the nose
    b.box(0, front - 0.25, 0.62, s.W * 0.86, 0.7, 0.55, M.DARK);
    for (const x of [-0.95, 0.95]) b.box(x * (s.W / 3.2), front + 0.01, s.z0 + 0.45, 0.25, 0.06, 0.18, M.WING);
    // diesel: radiator fans along the roof's rear; electric: the pantograph
    for (let k = 0; k < (s.fans ?? 0); k++) b.box(0, back + 2.0 + k * 1.7, s.z1 + 0.04, 1.35, 1.35, 0.12, M.DARK);
    if (s.fans) b.box(0, back + 7.5, s.z1 + 0.1, 0.5, 0.9, 0.22, M.DARK); // exhaust stack
  }
  if (s.pantograph) {
    const y = -s.L * 0.2;
    b.box(0, y, s.z1 + 0.1, 1.1, 1.8, 0.14, M.DARK);
    b.box(0, y + 0.5, s.z1 + 0.5, 0.06, 1.4, 0.04, M.DARK);
    b.box(0, y + 0.8, s.z1 + 0.85, 0.06, 1.0, 0.04, M.DARK);
    b.box(0, y + 1.2, s.z1 + 1.05, 1.9, 0.12, 0.05, M.ENGINE);
  }
  return b.build();
}

// ---- liveries (body, stripe, accent)
const STAINLESS: [RGB, RGB, RGB] = [[0.72, 0.74, 0.77], [0.07, 0.2, 0.47], [0.75, 0.1, 0.14]];
const PHASE7: [RGB, RGB, RGB] = [[0.17, 0.22, 0.3], [0.0, 0.44, 0.74], [0.86, 0.87, 0.9]];
const MIDWEST: [RGB, RGB, RGB] = [[0.83, 0.84, 0.86], [0.09, 0.28, 0.58], [0.2, 0.22, 0.27]];
const CALIFORNIA: [RGB, RGB, RGB] = [[0.82, 0.83, 0.86], [0.05, 0.24, 0.55], [0.93, 0.72, 0.1]];
const CASCADES: [RGB, RGB, RGB] = [[0.88, 0.84, 0.74], [0.35, 0.22, 0.15], [0.13, 0.35, 0.25]];
const ACELA: [RGB, RGB, RGB] = [[0.84, 0.86, 0.89], [0.1, 0.17, 0.33], [0.4, 0.55, 0.75]];

export interface Consist {
  /** car kinds, front to back */
  cars: string[];
  livery: [RGB, RGB, RGB];
  /** livery of the locomotives, when it differs */
  locoLivery?: [RGB, RGB, RGB];
}

const rep = (k: string, n: number) => Array.from({ length: n }, () => k);

/** the usual consist for a route (Amtraker's route names) */
export function consistFor(route: string): Consist {
  const r = route.toLowerCase();
  if (r.includes('acela')) return { cars: ['acelaPower', ...rep('acelaCar', 9), 'acelaPower'], livery: ACELA };
  if (/zephyr|empire builder|southwest chief|coast starlight|sunset|texas eagle|city of new orleans|capitol limited|floridian/.test(r))
    return { cars: ['p42', 'p42', ...rep('superliner', 8)], livery: STAINLESS };
  if (r.includes('auto train')) return { cars: ['p42', 'p42', ...rep('superliner', 10)], livery: STAINLESS };
  if (/crescent|silver|palmetto|lake shore|cardinal|meteor|star/.test(r))
    return { cars: ['alc42', ...rep('viewliner', 2), ...rep('amfleet', 6)], livery: STAINLESS, locoLivery: PHASE7 };
  if (/northeast regional|keystone|vermonter|carolinian/.test(r))
    return { cars: ['acs64', ...rep('amfleet', 7)], livery: STAINLESS };
  if (/cascades/.test(r)) return { cars: ['sc44', ...rep('talgo', 12)], livery: CASCADES };
  if (/capitol corridor|san joaquin|gold runner|surfliner/.test(r)) return { cars: ['sc44', ...rep('calcar', 5)], livery: CALIFORNIA };
  if (/hiawatha|wolverine|lincoln|illini|saluki|blue water|pere marquette|river runner|sandburg|illinois zephyr|borealis/.test(r))
    return { cars: ['sc44', ...rep('venture', 5)], livery: MIDWEST };
  return { cars: ['alc42', ...rep('amfleet', 5)], livery: STAINLESS, locoLivery: PHASE7 };
}

/** gap between coupled cars (m): couplers and diaphragms */
export const COUPLING = 0.9;
