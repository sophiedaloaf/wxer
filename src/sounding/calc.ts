// Thermodynamics and wind parameters of a sounding. Temperatures in °C, pressure in hPa,
// heights in m above sea level, winds as u/v in knots.

export interface Level {
  p: number;
  z: number;
  t: number;
  td: number;
  u: number;
  v: number;
}
export type ParcelKind = 'sb' | 'ml' | 'mu';
export interface Parcel {
  kind: ParcelKind;
  /** where it starts */
  p: number;
  t: number;
  td: number;
  cape: number;
  cin: number;
  lclP: number;
  /** m above ground; NaN when there is none */
  lcl: number;
  lfc: number;
  el: number;
  lfcP: number;
  elP: number;
  /** its path up: pressure, temperature, and virtual temperature with the surroundings' */
  path: { p: number; t: number; tv: number; env: number }[];
}
export interface Indices {
  parcels: Record<ParcelKind, Parcel>;
  /** mm */
  pwat: number;
  /** m above ground, NaN if the surface is below freezing */
  freezing: number;
  lapse03: number;
  lapse75: number;
  /** bulk shear (kt), storm-relative helicity (m²/s²) */
  shear1: number;
  shear6: number;
  srh1: number;
  srh3: number;
  stp: number;
  /** Bunkers right and left movers, and the 0–6 km mean wind (kt) */
  right: [number, number];
  left: [number, number];
  mean: [number, number];
}

const K = 273.15;
const RD = 287.05;
const EPS = 0.62198;
const KAPPA = 0.2857;
const KT = 1.943844;

/** saturation vapour pressure (hPa), Bolton */
const es = (t: number) => 6.112 * Math.exp((17.67 * t) / (t + 243.5));
/** mixing ratio (kg/kg) of air with this dewpoint */
export const mixing = (p: number, td: number) => {
  const e = Math.min(es(td), p * 0.5);
  return (EPS * e) / (p - e);
};
export const dewpointOf = (p: number, r: number) => {
  const x = Math.log((r * p) / (EPS + r) / 6.112);
  return (243.5 * x) / (17.67 - x);
};
const virtual = (t: number, r: number) => (t + K) * (1 + 0.61 * r);
export const theta = (p: number, t: number) => (t + K) * (1000 / p) ** KAPPA;
export const dryTemp = (th: number, p: number) => th * (p / 1000) ** KAPPA - K;
/** temperature at the lifted condensation level (°C), Bolton */
const lclTemp = (t: number, td: number) => 1 / (1 / (td + K - 56) + Math.log((t + K) / (td + K)) / 800) + 56 - K;
function thetaE(p: number, t: number, td: number): number {
  const r = mixing(p, td);
  const tl = lclTemp(t, td) + K;
  return (t + K) * (1000 / p) ** (0.2854 * (1 - 0.28 * r)) * Math.exp((3.376 / tl - 0.00254) * r * 1000 * (1 + 0.81 * r));
}
/** dT/dp of saturated air (K per hPa), pseudoadiabatic */
function moistRate(p: number, t: number): number {
  const L = 2.501e6 - 2370 * t;
  const T = t + K;
  const r = mixing(p, t);
  return ((RD * T + L * r) / (1005 + (L * L * r * EPS) / (RD * T * T))) / p;
}
/** follow a moist adiabat from p0 to p1 */
export function moistTemp(t: number, p0: number, p1: number): number {
  const n = Math.max(1, Math.ceil(Math.abs(p1 - p0) / 5));
  const h = (p1 - p0) / n;
  for (let i = 0, p = p0; i < n; i++, p += h) {
    const k = moistRate(p, t);
    t += h * moistRate(p + h / 2, t + (h / 2) * k);
  }
  return t;
}

/** the sounding at a pressure (linear in log p), or null outside it */
export function atPressure(s: Level[], p: number): Level | null {
  if (!s.length || p > s[0].p + 0.01 || p < s[s.length - 1].p - 0.01) return null;
  let i = 1;
  while (i < s.length - 1 && s[i].p > p) i++;
  const a = s[i - 1], b = s[i];
  const f = Math.log(a.p / p) / Math.log(a.p / b.p);
  return blend(a, b, f, p);
}
function blend(a: Level, b: Level, f: number, p: number): Level {
  const m = (x: number, y: number) => x + (y - x) * f;
  return { p, z: m(a.z, b.z), t: m(a.t, b.t), td: m(a.td, b.td), u: m(a.u, b.u), v: m(a.v, b.v) };
}
/** the sounding at a height above ground (m) */
export function atHeight(s: Level[], agl: number): Level | null {
  const z = s[0].z + agl;
  if (z > s[s.length - 1].z) return null;
  let i = 1;
  while (i < s.length - 1 && s[i].z < z) i++;
  const a = s[i - 1], b = s[i];
  const f = (z - a.z) / (b.z - a.z);
  return blend(a, b, f, a.p * (b.p / a.p) ** f);
}

const STEP = 5;

function lift(s: Level[], kind: ParcelKind, p0: number, t0: number, td0: number): Parcel {
  const r0 = mixing(p0, td0);
  const th = theta(p0, t0);
  const tl = lclTemp(t0, td0);
  const lclP = Math.min(p0, 1000 * ((tl + K) / th) ** (1 / KAPPA));
  const ps: number[] = [p0];
  for (let p = Math.floor((p0 - 0.5) / STEP) * STEP; p >= Math.max(100, s[s.length - 1].p); p -= STEP) ps.push(p);
  if (!ps.includes(lclP) && lclP > ps[ps.length - 1]) {
    ps.push(lclP);
    ps.sort((a, b) => b - a);
  }
  const path: Parcel['path'] = [];
  let wet = tl, at = lclP;
  for (const p of ps) {
    let t: number, r: number;
    if (p >= lclP) (t = dryTemp(th, p)), (r = r0);
    else {
      wet = moistTemp(wet, at, p);
      at = p;
      t = wet;
      r = mixing(p, t);
    }
    const e = atPressure(s, p)!;
    path.push({ p, t, tv: virtual(t, r) - K, env: virtual(e.t, mixing(p, e.td)) - K });
  }
  // the layers it's warmer than its surroundings in, above its cloud base
  type Layer = { from: number; to: number; area: number };
  const layers: Layer[] = [];
  let cur: Layer | null = null;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    if (b.p > lclP + 0.01 || a.p > lclP + 0.01) continue;
    const da = a.tv - a.env, db = b.tv - b.env;
    if (da <= 0 && db <= 0) {
      cur = null;
      continue;
    }
    const cross = (f: number) => a.p * (b.p / a.p) ** f;
    const from = da < 0 ? cross(da / (da - db)) : a.p;
    const to = db < 0 ? cross(da / (da - db)) : b.p;
    const area = RD * ((Math.max(0, da) + Math.max(0, db)) / 2) * Math.log(from / to);
    if (!cur) layers.push((cur = { from, to, area: 0 }));
    cur.to = to;
    cur.area += area;
    if (db < 0) cur = null;
  }
  const main = layers.reduce<Layer | null>((m, l) => (!m || l.area > m.area ? l : m), null);
  const cape = layers.reduce((n, l) => n + l.area, 0);
  let cin = 0;
  if (main && cape >= 1)
    for (let i = 1; i < path.length && path[i - 1].p > main.from + 0.01; i++) {
      const a = path[i - 1], b = path[i];
      cin += RD * Math.min(0, (a.tv - a.env + b.tv - b.env) / 2) * Math.log(a.p / b.p);
    }
  const agl = (p: number) => atPressure(s, p)!.z - s[0].z;
  const has = main !== null && cape >= 1;
  return { kind, p: p0, t: t0, td: td0, cape: has ? cape : 0, cin, lclP, lcl: agl(Math.max(lclP, s[s.length - 1].p)), lfc: has ? agl(main.from) : NaN, el: has ? agl(main.to) : NaN, lfcP: has ? main.from : NaN, elP: has ? main.to : NaN, path };
}

export function indices(s: Level[]): Indices {
  const sfc = s[0];
  // the lowest 100 hPa, mixed
  let th = 0, r = 0, n = 0;
  for (let p = sfc.p; p >= sfc.p - 100; p -= 5) {
    const l = atPressure(s, p);
    if (!l) break;
    th += theta(p, l.t);
    r += mixing(p, l.td);
    n++;
  }
  // the most unstable in the lowest 300 hPa
  let mu = sfc;
  for (const l of s) if (l.p >= sfc.p - 300 && thetaE(l.p, l.t, l.td) > thetaE(mu.p, mu.t, mu.td)) mu = l;
  const parcels = {
    sb: lift(s, 'sb', sfc.p, sfc.t, sfc.td),
    ml: lift(s, 'ml', sfc.p, dryTemp(th / n, sfc.p), dewpointOf(sfc.p, r / n)),
    mu: lift(s, 'mu', mu.p, mu.t, mu.td),
  };

  let pwat = 0;
  for (let i = 1; i < s.length; i++) pwat += (((mixing(s[i - 1].p, s[i - 1].td) + mixing(s[i].p, s[i].td)) / 2) * (s[i - 1].p - s[i].p) * 100) / 9.80665;

  let freezing = NaN;
  if (sfc.t > 0)
    for (let i = 1; i < s.length; i++)
      if (s[i].t <= 0) {
        const a = s[i - 1], b = s[i];
        freezing = a.z + ((b.z - a.z) * a.t) / (a.t - b.t) - sfc.z;
        break;
      }

  const wind = (m: number): [number, number] => {
    const l = atHeight(s, m);
    return l ? [l.u, l.v] : [NaN, NaN];
  };
  const mean = (lo: number, hi: number): [number, number] => {
    let u = 0, v = 0, k = 0;
    for (let m = lo; m <= hi; m += 100, k++) {
      const w = wind(m);
      u += w[0];
      v += w[1];
    }
    return [u / k, v / k];
  };
  const m6 = mean(0, 6000);
  const lowW = mean(0, 500), highW = mean(5500, 6000);
  const sx = highW[0] - lowW[0], sy = highW[1] - lowW[1];
  const len = Math.hypot(sx, sy) || 1;
  const D = 7.5 * KT;
  const right: [number, number] = [m6[0] + (D * sy) / len, m6[1] - (D * sx) / len];
  const left: [number, number] = [m6[0] - (D * sy) / len, m6[1] + (D * sx) / len];
  const srh = (top: number) => {
    let h = 0;
    for (let m = 0; m < top; m += 50) {
      const a = wind(m), b = wind(m + 50);
      h += (b[0] - right[0]) * (a[1] - right[1]) - (a[0] - right[0]) * (b[1] - right[1]);
    }
    return h / (KT * KT);
  };
  const shear = (top: number) => {
    const a = wind(0), b = wind(top);
    return Math.hypot(b[0] - a[0], b[1] - a[1]);
  };
  const shear6 = shear(6000), srh1 = srh(1000);
  const l3 = atHeight(s, 3000), a7 = atPressure(s, 700), a5 = atPressure(s, 500);
  // the fixed-layer significant tornado parameter
  const sb = parcels.sb;
  const lclT = Math.max(0, Math.min(1, (2000 - sb.lcl) / 1000));
  const shT = shear6 / KT < 12.5 ? 0 : Math.min(1.5, shear6 / KT / 20);
  const stp = Math.max(0, (sb.cape / 1500) * lclT * (srh1 / 150) * shT);
  return {
    parcels,
    pwat,
    freezing,
    lapse03: l3 ? (sfc.t - l3.t) / 3 : NaN,
    lapse75: a7 && a5 ? ((a7.t - a5.t) / (a5.z - a7.z)) * 1000 : NaN,
    shear1: shear(1000),
    shear6,
    srh1,
    srh3: srh(3000),
    stp,
    right,
    left,
    mean: m6,
  };
}
