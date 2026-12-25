// Live Amtrak trains (Amtraker, an open API over Amtrak's own train map: no key, CORS
// open) placed on the route lines (NTAD, see scripts/build-amtrak.mjs).
//
// A report gives a position, speed and compass heading, as of a fix time (Amtrak's
// positions come every minute or few). Each train is snapped onto its route, then runs
// along the line from the fix at the reported speed (for a limited time: trains stop at
// stations), and eases onto each new fix rather than jumping. The cars follow the
// line behind the locomotive, each set on its two bogies, so a train bends around
// curves.

import { bogieHalf, COUPLING, CARS, consistFor, type Consist } from './trains.ts';

const API = 'https://api-v3.amtraker.com/v3/trains';
const POLL = 60000;
/** how long a fix is extrapolated (trains stop at stations; the next fix catches up) */
const MAX_RUN = 8 * 60;

export interface LL {
  lon: number;
  lat: number;
}

/** a polyline with cumulative distances (m) */
export interface Path {
  lon: Float64Array;
  lat: Float64Array;
  s: Float64Array;
}

export function decodePolyline(str: string): [number, number][] {
  const out: [number, number][] = [];
  let i = 0, lat = 0, lon = 0;
  const next = () => {
    let r = 0, sh = 0, b;
    do {
      b = str.charCodeAt(i++) - 63;
      r |= (b & 0x1f) << sh;
      sh += 5;
    } while (b >= 0x20);
    return r & 1 ? ~(r >> 1) : r >> 1;
  };
  while (i < str.length) {
    lat += next();
    lon += next();
    out.push([lon / 1e6, lat / 1e6]);
  }
  return out;
}

const R = 6371008.8, D = Math.PI / 180;
export function dist(aLon: number, aLat: number, bLon: number, bLat: number): number {
  const x = (bLon - aLon) * D * Math.cos(((aLat + bLat) / 2) * D), y = (bLat - aLat) * D;
  return Math.hypot(x, y) * R;
}

/**
 * Round a polyline's corners into arcs, so trains and the 3D track follow curves rather
 * than kinks. The route data is a polyline (dense on curves, sparse on straights); each
 * corner becomes a fillet as wide as half the shorter neighbouring segment allows, with
 * a radius capped at 6 km (a fast mainline curve), sampled every ~3° of turn (bends
 * under half a degree are left alone: curves in the data are runs of those). Purely
 * local, so the same corner rounds the same way in every line that shares it.
 */
export function smoothLine(pts: [number, number][]): [number, number][] {
  const n = pts.length;
  if (n < 3) return pts;
  const ky = R * D;
  const out: [number, number][] = [pts[0]];
  for (let i = 1; i < n - 1; i++) {
    const [ax, ay] = pts[i - 1], [px, py] = pts[i], [bx, by] = pts[i + 1];
    const kx = Math.cos(py * D) * R * D;
    const ux = (px - ax) * kx, uy = (py - ay) * ky, vx = (bx - px) * kx, vy = (by - py) * ky;
    const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
    if (lu < 1e-3 || lv < 1e-3) {
      out.push(pts[i]);
      continue;
    }
    const cos = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)));
    const turn = Math.acos(cos);
    // a bend under half a degree stays as it is (curves in the data are already many of those)
    if (turn < 0.009 || turn > 2.6) {
      out.push(pts[i]);
      continue;
    }
    const t = Math.min(lu / 2, lv / 2, 6000 * Math.tan(turn / 2));
    // a quadratic Bézier from t before the corner to t after it, the corner its control
    const s0x = px - ((px - ax) * t) / lu, s0y = py - ((py - ay) * t) / lu;
    const s1x = px + ((bx - px) * t) / lv, s1y = py + ((by - py) * t) / lv;
    const k = Math.max(1, Math.ceil(turn / 0.052));
    for (let j = 0; j <= k; j++) {
      const f = j / k, g = 1 - f;
      out.push([g * g * s0x + 2 * g * f * px + f * f * s1x, g * g * s0y + 2 * g * f * py + f * f * s1y]);
    }
  }
  out.push(pts[n - 1]);
  return out;
}

/** moves points within 16 m of the lines onto the nearest point of them (a grid of segments) */
function snapper(lines: [number, number][][]): (pts: [number, number][]) => [number, number][] {
  const CELL = 0.002, MAX = 16;
  const grid = new Map<number, number[]>();
  const key = (cx: number, cy: number) => (cx + 200000) * 200000 + (cy + 100000);
  lines.forEach((line, li) => {
    for (let i = 0; i < line.length - 1; i++) {
      const [ax, ay] = line[i], [bx, by] = line[i + 1];
      for (let cx = Math.floor(Math.min(ax, bx) / CELL); cx <= Math.floor(Math.max(ax, bx) / CELL); cx++)
        for (let cy = Math.floor(Math.min(ay, by) / CELL); cy <= Math.floor(Math.max(ay, by) / CELL); cy++) {
          const k = key(cx, cy);
          let c = grid.get(k);
          if (!c) grid.set(k, (c = []));
          c.push(li, i);
        }
    }
  });
  // most route points are track points too (the track is the routes, shared parts once)
  const on = new Set<string>();
  for (const line of lines) for (const p of line) on.add(p[0] + ',' + p[1]);
  return (pts) =>
    pts.map((p) => {
      if (on.has(p[0] + ',' + p[1])) return p;
      const kx = Math.cos(p[1] * D) * R * D, ky = R * D;
      const cx = Math.floor(p[0] / CELL), cy = Math.floor(p[1] / CELL);
      let best = MAX, out = p;
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++) {
          const c = grid.get(key(cx + dx, cy + dy));
          if (!c) continue;
          for (let j = 0; j < c.length; j += 2) {
            const line = lines[c[j]], i = c[j + 1];
            const ax = (line[i][0] - p[0]) * kx, ay = (line[i][1] - p[1]) * ky;
            const bx = (line[i + 1][0] - p[0]) * kx, by = (line[i + 1][1] - p[1]) * ky;
            const ex = bx - ax, ey = by - ay, L2 = ex * ex + ey * ey;
            const t = L2 ? Math.max(0, Math.min(1, -(ax * ex + ay * ey) / L2)) : 0;
            const d = Math.hypot(ax + t * ex, ay + t * ey);
            if (d < best) {
              best = d;
              out = [line[i][0] + (line[i + 1][0] - line[i][0]) * t, line[i][1] + (line[i + 1][1] - line[i][1]) * t];
            }
          }
        }
      return out;
    });
}

/**
 * A route comes as several pieces of line. Pieces whose ends meet (within 40 m) are
 * joined into one, so a train crossing from one to the next keeps its cars on the
 * line instead of piling them up at the end of a piece.
 */
export function joinLines(lines: [number, number][][]): [number, number][][] {
  const ls = lines.filter((l) => l.length >= 2).map((l) => l.slice());
  const near = (a: [number, number], b: [number, number]) => dist(a[0], a[1], b[0], b[1]) < 40;
  for (let merged = true; merged; ) {
    merged = false;
    for (let i = 0; i < ls.length && !merged; i++)
      for (let j = 0; j < ls.length && !merged; j++) {
        if (i === j) continue;
        const a = ls[i], b = ls[j];
        let joined: [number, number][] | null = null;
        if (near(a[a.length - 1], b[0])) joined = a.concat(b.slice(1));
        else if (near(a[a.length - 1], b[b.length - 1])) joined = a.concat(b.slice(0, -1).reverse());
        else if (near(a[0], b[b.length - 1])) joined = b.concat(a.slice(1));
        else if (near(a[0], b[0])) joined = b.slice().reverse().concat(a.slice(1));
        if (joined) {
          ls[i] = joined;
          ls.splice(j, 1);
          merged = true;
        }
      }
  }
  return ls;
}

export function toPath(pts: [number, number][]): Path {
  const n = pts.length;
  const p: Path = { lon: new Float64Array(n), lat: new Float64Array(n), s: new Float64Array(n) };
  for (let i = 0; i < n; i++) {
    p.lon[i] = pts[i][0];
    p.lat[i] = pts[i][1];
    if (i) p.s[i] = p.s[i - 1] + dist(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
  }
  return p;
}

/** the point at distance s along a path (clamped), and the segment it's on */
export function pointAt(p: Path, s: number, hint = 0): { lon: number; lat: number; i: number } {
  const n = p.s.length;
  s = Math.max(0, Math.min(p.s[n - 1], s));
  let i = Math.max(0, Math.min(n - 2, hint));
  if (!hint) {
    // (nothing to go by: halving, not from the start of a line that crosses the country)
    let hi = n - 1;
    while (hi - i > 1) {
      const m = (i + hi) >> 1;
      if (p.s[m] <= s) i = m;
      else hi = m;
    }
  }
  while (i > 0 && p.s[i] > s) i--;
  while (i < n - 2 && p.s[i + 1] < s) i++;
  const seg = p.s[i + 1] - p.s[i] || 1;
  const f = (s - p.s[i]) / seg;
  return { lon: p.lon[i] + (p.lon[i + 1] - p.lon[i]) * f, lat: p.lat[i] + (p.lat[i + 1] - p.lat[i]) * f, i };
}

/** as pointAt, but past either end it carries straight on along the end segment (a
 * train's cars running off the end of the line data stay in a line, facing its way) */
export function pointAtX(p: Path, s: number, hint = 0): { lon: number; lat: number; i: number } {
  const n = p.s.length, end = p.s[n - 1];
  if (s >= 0 && s <= end) return pointAt(p, s, hint);
  const [i, j, d] = s < 0 ? [1, 0, -s] : [n - 2, n - 1, s - end];
  const seg = p.s[j] > p.s[i] ? p.s[j] - p.s[i] : p.s[i] - p.s[j] || 1;
  const k = d / seg;
  return { lon: p.lon[j] + (p.lon[j] - p.lon[i]) * k, lat: p.lat[j] + (p.lat[j] - p.lat[i]) * k, i: Math.min(i, j) };
}

/** nearest point of a path to (lon, lat): distance along it and off it */
function project(p: Path, lon: number, lat: number): { s: number; d: number; i: number } {
  const kx = Math.cos(lat * D) * R * D, ky = R * D;
  let best = { s: 0, d: Infinity, i: 0 };
  for (let i = 0; i < p.s.length - 1; i++) {
    const ax = (p.lon[i] - lon) * kx, ay = (p.lat[i] - lat) * ky;
    const bx = (p.lon[i + 1] - lon) * kx, by = (p.lat[i + 1] - lat) * ky;
    // quick reject: both ends far
    if (Math.min(Math.abs(ax), Math.abs(bx)) > best.d && Math.sign(ax) === Math.sign(bx)) continue;
    if (Math.min(Math.abs(ay), Math.abs(by)) > best.d && Math.sign(ay) === Math.sign(by)) continue;
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    let t = L2 ? -(ax * dx + ay * dy) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best.d) best = { s: p.s[i] + t * (p.s[i + 1] - p.s[i]), d, i };
  }
  return best;
}

/** bearing (deg clockwise from north) from a to b */
export function bearing(aLon: number, aLat: number, bLon: number, bLat: number): number {
  const x = (bLon - aLon) * Math.cos(((aLat + bLat) / 2) * D), y = bLat - aLat;
  return (Math.atan2(x, y) / D + 360) % 360;
}

const COMPASS: Record<string, number> = { N: 0, NE: 45, E: 90, SE: 135, S: 180, SW: 225, W: 270, NW: 315 };

/** route names in the feed → the route layer's names, where they differ */
const ROUTE_ALIAS: Record<string, string[]> = {
  hiawatha: ['Hiawatha Service'],
  keystone: ['Keystone Service'],
  'san joaquins': ['Gold Runner'],
  'lincoln river runner': ['Lincoln Service', 'Missouri River Runner'],
  'mardi gras service': ['Amtrak Mardi Gras Service'],
  'city of new orleans': ['City Of New Orleans'],
  cascades: ['Amtrak Cascades'],
  'hartford line': ['Amtrak Hartford Line'],
};

interface RawTrain {
  routeName: string;
  trainNum: string;
  trainID: string;
  lat: number;
  lon: number;
  heading: string;
  velocity: number;
  trainState: string;
  provider: string;
  lastValTS: string;
  destName?: string;
}

export interface Train {
  id: string;
  num: string;
  route: string;
  dest: string;
  consist: Consist;
  /** the line it runs on (its route's part nearest the fix) */
  path: Path | null;
  /** direction of travel along the path: +1 / −1 */
  dir: number;
  /** distance along the path at the fix, and the fix time (ms) */
  s0: number;
  t0: number;
  /** speed (m/s) */
  v: number;
  /** easing onto a new fix: the along-path offset still to absorb, and when it was set */
  ease: number;
  easeAt: number;
  /** without a path: the fix and heading */
  lon: number;
  lat: number;
  heading: number;
  /** length of the whole consist (m) */
  length: number;
}

export class AmtrakFeed {
  trains = new Map<string, Train>();
  routes: Map<string, Path[]> | null = null;
  trackLines: [number, number][][] | null = null;
  status = '';
  onChange: (() => void) | null = null;
  private timer = 0;
  private busy = false;
  private on = false;

  setOn(on: boolean) {
    if (on === this.on) return;
    this.on = on;
    if (on) {
      void this.load();
      this.timer = window.setInterval(() => void this.poll(), POLL);
    } else {
      clearInterval(this.timer);
      this.trains.clear();
    }
  }

  private async load() {
    try {
      if (!this.routes) {
        const [rj, tj] = await Promise.all([fetch('/amtrak/routes.json').then((r) => r.json()), fetch('/amtrak/track.json').then((r) => r.json())]);
        const track = (tj.lines as string[]).map(decodePolyline);
        // the routes onto the drawn track: where routes share a line, the track keeps
        // one copy of it, and another route's copy can lie metres to the side. Snapped
        // before rounding the corners (fewer points); both round the same corners the
        // same way to within centimetres.
        const snap = snapper(track);
        const routes = new Map<string, Path[]>();
        for (const [name, lines] of Object.entries(rj.routes as Record<string, string[]>))
          routes.set(name, joinLines(lines.map((l) => snap(decodePolyline(l)))).map((l) => toPath(smoothLine(l))));
        this.routes = routes;
        this.trackLines = track.map(smoothLine);
      }
      await this.poll();
    } catch (e) {
      console.error('amtrak', e);
      this.status = 'unavailable';
      this.onChange?.();
    }
  }

  private async poll() {
    if (!this.on || this.busy || !this.routes || document.hidden) return;
    this.busy = true;
    try {
      const j = (await (await fetch(API)).json()) as Record<string, RawTrain[]>;
      const seen = new Set<string>();
      const now = Date.now();
      for (const t of Object.values(j).flat()) {
        if (t.provider !== 'Amtrak' || t.trainState !== 'Active' || !Number.isFinite(t.lat)) continue;
        seen.add(t.trainID);
        this.update(t, now);
      }
      for (const id of [...this.trains.keys()]) if (!seen.has(id)) this.trains.delete(id);
      this.status = `${this.trains.size} trains`;
    } catch (e) {
      console.error('amtrak', e);
      this.status = 'unavailable';
    } finally {
      this.busy = false;
      this.onChange?.();
    }
  }

  private pathsFor(route: string): Path[] {
    const rs = this.routes!;
    const want = ROUTE_ALIAS[route.toLowerCase()] ?? [route];
    const out: Path[] = [];
    for (const [name, paths] of rs) if (want.some((w) => w.toLowerCase() === name.toLowerCase())) out.push(...paths);
    return out;
  }

  private update(r: RawTrain, now: number) {
    const fixT = Date.parse(r.lastValTS);
    const t0 = Number.isFinite(fixT) && fixT <= now + 60000 ? fixT : now;
    const v = Math.max(0, (r.velocity || 0) * 0.44704);
    const heading = COMPASS[r.heading] ?? 0;
    const prev = this.trains.get(r.trainID);
    const consist = prev?.consist ?? consistFor(r.routeName);
    let length = 0;
    for (const k of consist.cars) length += CARS[k].L + COUPLING;

    // snap onto the route (any route's line as a fallback: shared track)
    let best: { p: Path; s: number; d: number; i: number } | null = null;
    const tryPaths = (ps: Iterable<Path>, maxD: number) => {
      for (const p of ps) {
        const pr = project(p, r.lon, r.lat);
        if (pr.d < maxD && (!best || pr.d < best.d)) best = { p, ...pr };
      }
    };
    tryPaths(this.pathsFor(r.routeName), 3000);
    if (!best) for (const ps of this.routes!.values()) tryPaths(ps, 1500);
    // (a fix far off every line is a stale or bad position: snapped from up to 8 km, else
    // the train shows as its marker only, not as a model loose on the map)
    if (!best) for (const ps of this.routes!.values()) tryPaths(ps, 8000);
    const tr: Train = {
      id: r.trainID,
      num: r.trainNum,
      route: r.routeName,
      dest: r.destName ?? '',
      consist,
      path: null,
      dir: 1,
      s0: 0,
      t0,
      v,
      ease: 0,
      easeAt: now,
      lon: r.lon,
      lat: r.lat,
      heading,
      length,
    };
    if (best) {
      const b = best as { p: Path; s: number; d: number; i: number };
      const i = Math.min(b.i, b.p.s.length - 2);
      const segB = bearing(b.p.lon[i], b.p.lat[i], b.p.lon[i + 1], b.p.lat[i + 1]);
      const diff = Math.abs((((heading - segB) % 360) + 540) % 360 - 180);
      tr.path = b.p;
      tr.dir = diff <= 90 ? 1 : -1;
      tr.s0 = b.s;
      // keep moving smoothly: absorb the jump to the new fix over a while
      if (prev && prev.path === b.p) {
        const was = alongNow(prev, now);
        const is = alongNow(tr, now);
        if (Math.abs(was - is) < 3000) {
          tr.ease = was - is;
          tr.easeAt = now;
        }
      }
    }
    this.trains.set(r.trainID, tr);
  }
}

/** a train's distance along its path now (the head of the train) */
export function alongNow(t: Train, now: number): number {
  const run = Math.min(MAX_RUN, Math.max(0, (now - t.t0) / 1000));
  // the eased-out offset from the previous fix decays over ~20 s
  const e = t.ease * Math.exp(-(now - t.easeAt) / 20000);
  return t.s0 + t.dir * t.v * run + e;
}

/** each car's position: centre lon/lat, heading (deg) */
export interface CarPose {
  kind: string;
  lon: number;
  lat: number;
  heading: number;
  /** index in the consist */
  n: number;
  /** the front and rear bogie centres (on the line), and half the distance between them (m) */
  f: LL;
  b: LL;
  bo: number;
  /** the path and the along-path distances of the bogies, for sampling the track's height */
  path: Path | null;
  sF: number;
  sB: number;
}

export function carPoses(t: Train, now: number): CarPose[] {
  const out: CarPose[] = [];
  // off the route data: no model, just its marker (see update)
  if (!t.path) return out;
  const head = alongNow(t, now);
  let off = 0;
  let hint = 0;
  t.consist.cars.forEach((kind, n) => {
    const L = CARS[kind].L;
    // the car's bogies: on the line, the car on the chord between them
    const bo = bogieHalf(CARS[kind]);
    const sF = head - t.dir * (off + L / 2 - bo);
    const sB = head - t.dir * (off + L / 2 + bo);
    const a = pointAtX(t.path!, sF, hint);
    const b = pointAtX(t.path!, sB, a.i);
    hint = b.i;
    off += L + COUPLING;
    const lon = (a.lon + b.lon) / 2, lat = (a.lat + b.lat) / 2;
    let h = a.lon === b.lon && a.lat === b.lat ? t.heading : bearing(b.lon, b.lat, a.lon, a.lat);
    let f: LL = a, r: LL = b, fs = sF, rs = sB;
    // the rear power car of a set faces backward
    if (n === t.consist.cars.length - 1 && n > 0 && CARS[kind].nose) {
      h = (h + 180) % 360;
      [f, r, fs, rs] = [b, a, sB, sF];
    }
    out.push({ kind, lon, lat, heading: h, n, f, b: r, bo, path: t.path, sF: fs, sB: rs });
  });
  return out;
}
