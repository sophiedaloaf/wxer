// Builds public/amtrak/{routes,track}.json from the NTAD Amtrak Routes layer (BTS / FRA,
// public domain): https://services.arcgis.com/xOi1kZaI0eWDREZv/ArcGIS/rest/services/NTAD_Amtrak_Routes/FeatureServer/0
//
//   node scripts/build-amtrak.mjs [routes.geojson]
//
// Without a file argument it downloads the layer (~26 MB of GeoJSON, 700k points).
//
// routes.json: every route's lines, simplified (±0.4 m): the paths trains run along.
// track.json: the same lines with track shared by several routes kept once (the
// Northeast Corridor carries Acela, Regionals, Keystones…): what the map draws, so the
// 3D track isn't doubled where routes overlap.
// Lines are Google encoded polylines at 1e-6° (≈0.1 m), [lat, lon] order.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const SRC =
  'https://services.arcgis.com/xOi1kZaI0eWDREZv/ArcGIS/rest/services/NTAD_Amtrak_Routes/FeatureServer/0/query?where=1%3D1&outFields=name&outSR=4326&f=geojson';
const TOL = 0.4; // m, simplification
const SHARED = 14; // m: a point this close to track already kept is shared track

const gj = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8')) : await (await fetch(SRC)).json();

const R = 6371008.8;
const D = Math.PI / 180;
/** local metres around a reference latitude */
const proj = (lat0) => {
  const kx = R * D * Math.cos(lat0 * D), ky = R * D;
  return ([lon, lat]) => [lon * kx, lat * ky];
};

function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const p = proj(pts[0][1]);
  const m = pts.map(p);
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = m[a], [bx, by] = m[b];
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    let best = -1, bd = tol;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = m[i];
      let t = L2 ? ((px - ax) * dx + (py - ay) * dy) / L2 : 0;
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(px - ax - t * dx, py - ay - t * dy);
      if (d > bd) (bd = d), (best = i);
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

function encode(pts) {
  let out = '', plat = 0, plon = 0;
  const enc = (v) => {
    v = v < 0 ? ~(v << 1) : v << 1;
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>>= 5;
    }
    out += String.fromCharCode(v + 63);
  };
  for (const [lon, lat] of pts) {
    const la = Math.round(lat * 1e6), lo = Math.round(lon * 1e6);
    enc(la - plat);
    enc(lo - plon);
    plat = la;
    plon = lo;
  }
  return out;
}

// ---- routes
const routes = [];
let nIn = 0, nOut = 0;
for (const f of gj.features) {
  const g = f.geometry;
  if (!g) continue;
  const lines = g.type === 'LineString' ? [g.coordinates] : g.coordinates;
  const name = String(f.properties.name ?? '').replace('Lincol Service Missouri River Runner', 'Lincoln Service');
  for (const l of lines) {
    nIn += l.length;
    const s = simplify(l, TOL);
    if (s.length < 2) continue;
    nOut += s.length;
    routes.push({ name, pts: s });
  }
}
console.log(`routes: ${routes.length} lines, ${nIn} → ${nOut} points`);

// ---- shared track kept once: a spatial hash of the segments kept so far
const CELL = 0.0006; // ° (≈50–65 m)
const grid = new Map();
const key = (x, y) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
const segs = [];
function addSeg(a, b) {
  const i = segs.length;
  segs.push([a, b]);
  const x0 = Math.min(a[0], b[0]) - CELL, x1 = Math.max(a[0], b[0]) + CELL;
  const y0 = Math.min(a[1], b[1]) - CELL, y1 = Math.max(a[1], b[1]) + CELL;
  for (let x = Math.floor(x0 / CELL); x <= Math.floor(x1 / CELL); x++)
    for (let y = Math.floor(y0 / CELL); y <= Math.floor(y1 / CELL); y++) {
      const k = `${x},${y}`;
      let c = grid.get(k);
      if (!c) grid.set(k, (c = []));
      c.push(i);
    }
}
function nearKept(p) {
  const c = grid.get(key(p[0], p[1]));
  if (!c) return false;
  const kx = Math.cos(p[1] * D) * R * D, ky = R * D;
  for (const i of c) {
    const [a, b] = segs[i];
    const ax = (a[0] - p[0]) * kx, ay = (a[1] - p[1]) * ky, bx = (b[0] - p[0]) * kx, by = (b[1] - p[1]) * ky;
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    let t = L2 ? -(ax * dx + ay * dy) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    if (Math.hypot(ax + t * dx, ay + t * dy) < SHARED) return true;
  }
  return false;
}
// densify a line so the shared-track test has a point at least every ~20 m
function densify(pts) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const d = Math.hypot((b[0] - a[0]) * Math.cos(a[1] * D) * R * D, (b[1] - a[1]) * R * D);
    const n = Math.ceil(d / 20);
    for (let j = 1; j < n; j++) out.push([a[0] + ((b[0] - a[0]) * j) / n, a[1] + ((b[1] - a[1]) * j) / n, true]);
    out.push(b);
  }
  return out;
}
const track = [];
// longest routes first: the main lines win, branches add what they don't share
const order = routes.map((r, i) => i).sort((a, b) => routes[b].pts.length - routes[a].pts.length);
let tOut = 0;
for (const i of order) {
  const d = densify(routes[i].pts);
  const shared = d.map(nearKept);
  let run = [];
  const flush = () => {
    const pts = run.filter((p, j) => !p[2] || j === 0 || j === run.length - 1).map((p) => [p[0], p[1]]);
    if (pts.length >= 2) {
      track.push(pts);
      tOut += pts.length;
      for (let j = 1; j < pts.length; j++) addSeg(pts[j - 1], pts[j]);
    }
    run = [];
  };
  for (let j = 0; j < d.length; j++) {
    if (!shared[j]) {
      // start a run one point back, so it joins the shared track it leaves
      if (!run.length && j > 0) run.push(d[j - 1]);
      run.push(d[j]);
    } else if (run.length) {
      run.push(d[j]);
      flush();
    }
  }
  if (run.length) flush();
}
console.log(`track: ${track.length} lines, ${tOut} points`);

mkdirSync('public/amtrak', { recursive: true });
const byName = new Map();
for (const r of routes) {
  let a = byName.get(r.name);
  if (!a) byName.set(r.name, (a = []));
  a.push(encode(r.pts));
}
const attrib = 'Amtrak routes: NTAD / BTS (FRA), public domain';
writeFileSync('public/amtrak/routes.json', JSON.stringify({ attribution: attrib, routes: Object.fromEntries(byName) }));
writeFileSync('public/amtrak/track.json', JSON.stringify({ attribution: attrib, lines: track.map(encode) }));
console.log('wrote public/amtrak/routes.json, track.json');
