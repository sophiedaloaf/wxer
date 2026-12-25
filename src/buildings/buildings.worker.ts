// Builds the 3D buildings of one vector tile: fetch, decode (OpenMapTiles `building`
// layer), clip each footprint to the tile, extrude its walls and triangulate its roof.
//
// Vertex (24 bytes, interleaved):
//   0  int16 ×2   x, y               quarter tile units (`extent` counts in these too)
//   4  uint16 ×2  z, top             decimetres above the building's ground
//   8  int8 ×4    nx, ny, nz, kind   normal ×127 (east, north, up); 0 house 1 office 2 tower, +4 under a pitched roof
//   12 uint16 ×2  u, wall length     decimetres along the wall (flat roofs: 0, 0; pitched: along and up the slope)
//   16 uint16 ×2  building, seed     index in the tile; a per-building random 0…65535
//   20 uint8 ×4   r, g, b, a         OSM colour when tagged (a = 255), else 0
// Buildings are written largest first, and `lods` gives the index counts that cover the
// buildings above each size threshold: a far tile draws only a prefix of its indices.

import earcut from 'earcut';
import { readLayer, ringArea } from './mvt.ts';
import { roofFor } from './roofs.ts';

export interface BuildRequest {
  id: number;
  url: string;
  z: number;
  x: number;
  y: number;
}
export interface BuildResult {
  id: number;
  verts?: ArrayBuffer;
  idx?: Uint32Array;
  /** building centroids, tile units (x, y per building) */
  centroids?: Float32Array;
  extent?: number;
  /** index counts covering buildings with size ≥ LOD_SIZES[i] */
  lods?: number[];
  error?: string;
}

/** footprint "size" thresholds (√area × height^0.5, metres): far tiles keep the big ones */
export const LOD_SIZES = [60, 25, 0];
const STRIDE = 24;

const EARTH = 2 * Math.PI * 6371008.8;

self.onmessage = async (e: MessageEvent<BuildRequest>) => {
  const q = e.data;
  try {
    const r = await fetch(q.url);
    if (r.status === 204 || r.status === 404) return post({ id: q.id, verts: new ArrayBuffer(0), idx: new Uint32Array(0), centroids: new Float32Array(0), extent: 4096, lods: LOD_SIZES.map(() => 0) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    let bytes = new Uint8Array(await r.arrayBuffer());
    // (gzip without a content-encoding header, as some tile servers send it)
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      bytes = new Uint8Array(await new Response(s).arrayBuffer());
    }
    post(build(q, bytes));
  } catch (err) {
    post({ id: q.id, error: String(err) });
  }
};

function post(r: BuildResult) {
  const t: Transferable[] = [];
  if (r.verts) t.push(r.verts);
  if (r.idx) t.push(r.idx.buffer);
  if (r.centroids) t.push(r.centroids.buffer);
  (self as unknown as Worker).postMessage(r, t);
}

interface Poly {
  rings: number[][];
  height: number;
  min: number;
  colour: [number, number, number] | null;
  size: number;
  cx: number;
  cy: number;
}

function build(q: BuildRequest, bytes: Uint8Array): BuildResult {
  const L = readLayer(bytes, 'building');
  const E = L?.extent ?? 4096;
  // metres per tile unit at the tile's middle
  const n = Math.PI - (2 * Math.PI * (q.y + 0.5)) / 2 ** q.z;
  const lat = Math.atan(Math.sinh(n));
  const mpu = (EARTH * Math.cos(lat)) / 2 ** q.z / E;

  const polys: Poly[] = [];
  for (const f of L?.features ?? []) {
    if (f.type !== 3 || f.props.hide_3d === true) continue;
    const height = Math.max(0, Number(f.props.render_height ?? f.props.height ?? 0));
    const min = Math.max(0, Number(f.props.render_min_height ?? f.props.min_height ?? 0));
    if (!(height > min + 0.5)) continue;
    const colour = parseColour(f.props.colour);
    // rings → polygons: an exterior ring (positive area, y down), then its holes
    let cur: number[][] | null = null;
    let sign = 0;
    const flush = () => {
      if (!cur) return;
      const clipped = cur.map(clip(E)).filter((r) => r.length >= 6 && Math.abs(ringArea(r)) > 0.5);
      if (clipped.length && ringArea(clipped[0]) * sign > 0) {
        const a = Math.abs(ringArea(clipped[0])) * mpu * mpu;
        let cx = 0, cy = 0;
        const o = clipped[0];
        for (let i = 0; i < o.length; i += 2) {
          cx += o[i];
          cy += o[i + 1];
        }
        polys.push({ rings: clipped, height, min, colour, size: Math.sqrt(a) * Math.sqrt(Math.max(3, height) / 10), cx: cx / (o.length / 2), cy: cy / (o.length / 2) });
      }
      cur = null;
    };
    for (const r of f.rings) {
      const a = ringArea(r);
      if (!sign) sign = Math.sign(a) || 1;
      if (a * sign > 0) {
        flush();
        cur = [r];
      } else if (cur) cur.push(r);
    }
    flush();
  }
  // largest first, for the LOD prefixes
  polys.sort((a, b) => b.size - a.size);
  if (polys.length > 65535) polys.length = 65535;

  // OSM overlaps itself: footprints mapped twice, parts stacked on parts, outlines over
  // parts. Coincident faces z-fight, so: every wall edge (either direction) is indexed,
  // and a wall that another building's wall covers over its whole height is dropped
  // (the taller one, or the first, stays); a part with another standing on it gets no
  // parapet; a building all of whose walls went gets no roof at the same height either.
  const ekey = (r: number[], i: number, j: number) => {
    const a = `${r[i * 2]},${r[i * 2 + 1]}`, b = `${r[j * 2]},${r[j * 2 + 1]}`;
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  };
  const edges = new Map<string, number[]>(); // building indices
  polys.forEach((p, b) => {
    for (const r of p.rings) {
      const m = r.length / 2;
      for (let i = 0; i < m; i++) {
        const k = ekey(r, i, (i + 1) % m);
        const l = edges.get(k);
        if (!l) edges.set(k, [b]);
        else if (l[l.length - 1] !== b) l.push(b);
      }
    }
  });
  const covered = (b: number, k: string) => {
    const p = polys[b];
    for (const o of edges.get(k)!) {
      if (o === b) continue;
      const q = polys[o];
      if (q.min <= p.min + 0.05 && q.height >= p.height - 0.05 && (q.height > p.height + 0.05 || q.min < p.min - 0.05 || o < b)) return true;
    }
    return false;
  };
  const stacked = (b: number, k: string) => {
    for (const o of edges.get(k)!) if (o !== b && Math.abs(polys[o].min - polys[b].height) < 1.5) return true;
    return false;
  };

  // (finer than the tile's own units: a roof's corners rarely fall on them)
  const SUB = Math.max(1, Math.floor(16384 / E));
  let buf = new ArrayBuffer(1 << 20);
  let dv = new DataView(buf);
  const idx: number[] = [];
  const centroids = new Float32Array(polys.length * 2);
  const lods = LOD_SIZES.map(() => 0);
  let v = 0;
  const put = (x: number, y: number, z: number, top: number, nx: number, ny: number, nz: number, kind: number, u: number, len: number, b: number, seed: number, col: [number, number, number] | null) => {
    const o = v * STRIDE;
    if (o + STRIDE > buf.byteLength) {
      const big = new ArrayBuffer(buf.byteLength * 2);
      new Uint8Array(big).set(new Uint8Array(buf));
      dv = new DataView((buf = big));
    }
    dv.setInt16(o, Math.round(x * SUB), true);
    dv.setInt16(o + 2, Math.round(y * SUB), true);
    dv.setUint16(o + 4, Math.min(65535, Math.round(z * 10)), true);
    dv.setUint16(o + 6, Math.min(65535, Math.round(top * 10)), true);
    dv.setInt8(o + 8, Math.round(nx * 127));
    dv.setInt8(o + 9, Math.round(ny * 127));
    dv.setInt8(o + 10, Math.round(nz * 127));
    dv.setInt8(o + 11, kind);
    dv.setUint16(o + 12, Math.min(65535, Math.round(u * 10)), true);
    dv.setUint16(o + 14, Math.min(65535, Math.round(len * 10)), true);
    dv.setUint16(o + 16, b, true);
    dv.setUint16(o + 18, seed, true);
    if (col) {
      dv.setUint8(o + 20, col[0]);
      dv.setUint8(o + 21, col[1]);
      dv.setUint8(o + 22, col[2]);
      dv.setUint8(o + 23, 255);
    }
    return v++;
  };
  polys.forEach((p, b) => {
    centroids[b * 2] = p.cx * SUB;
    centroids[b * 2 + 1] = p.cy * SUB;
    let kind = p.height < 13 ? 0 : p.height < 45 ? 1 : 2;
    const o = p.rings[0];
    const seed = hash(o[0] * 7919 + o[1] * 104729 + q.x * 31 + q.y * 17) & 0xffff;
    // flat-roofed blocks get a parapet: the walls run on past the roof (the shader knows
    // the same height from the seed: 1.0–1.4 m)
    // (low ones, only some, and half as tall)
    let hasPar = kind > 0 || (seed % 7 < 4 && p.size > 8), kept = 0, alone = true, whole = p.min < 0.5 && p.rings.length === 1;
    for (const r of p.rings) {
      const m = r.length / 2;
      for (let i = 0; i < m; i++) {
        const k = ekey(r, i, (i + 1) % m);
        if (stacked(b, k)) hasPar = whole = false;
        if (onEdge(r, i, (i + 1) % m, E)) whole = false;
        if (edges.get(k)!.length > 1) alone = false;
      }
    }
    const pitched = kind === 0 && whole ? roofFor(p.rings[0], mpu, p.height, seed, !alone) : null;
    if (pitched) kind += 4;
    const roofAt = pitched ? pitched.eave : p.height;
    const wallTop = hasPar && !pitched ? p.height + (1 + 0.1 * (seed % 5)) * (kind ? 1 : 0.5) : roofAt;
    // walls: one quad per edge (skipping edges along the tile's border, where the
    // footprint was cut and the neighbouring tile carries on)
    for (const r of p.rings) {
      const m = r.length / 2;
      let u = 0;
      for (let i = 0; i < m; i++) {
        const j = (i + 1) % m;
        const x0 = r[i * 2], y0 = r[i * 2 + 1], x1 = r[j * 2], y1 = r[j * 2 + 1];
        const len = Math.hypot(x1 - x0, y1 - y0) * mpu;
        if (onEdge(r, i, j, E) || len < 0.05 || covered(b, ekey(r, i, j))) {
          u = 0;
          continue;
        }
        // outward, in screen terms (y down) (dy, −dx); world north is −y
        const d = Math.hypot(x1 - x0, y1 - y0);
        const nx = (y1 - y0) / d, ny = (x1 - x0) / d; // (east, north)
        const a = put(x0, y0, p.min, roofAt, nx, ny, 0, kind, 0, len, b, seed, p.colour);
        put(x1, y1, p.min, roofAt, nx, ny, 0, kind, len, len, b, seed, p.colour);
        put(x1, y1, wallTop, roofAt, nx, ny, 0, kind, len, len, b, seed, p.colour);
        put(x0, y0, wallTop, roofAt, nx, ny, 0, kind, 0, len, b, seed, p.colour);
        idx.push(a, a + 1, a + 2, a, a + 2, a + 3);
        u += len;
        kept++;
      }
    }
    // roof (not for a duplicate wholly inside another)
    if (!kept && p.rings.some((r) => r.length >= 6 && Array.from({ length: r.length / 2 }, (_, i) => i).some((i) => !onEdge(r, i, (i + 1) % (r.length / 2), E)))) {
      for (let k = 0; k < LOD_SIZES.length; k++) if (p.size >= LOD_SIZES[k]) lods[k] = idx.length;
      return;
    }
    if (pitched) {
      for (const f of pitched.faces) {
        const base = v;
        f.p.forEach((c, i) => put(c[0], c[1], c[2], pitched.eave, f.n[0], f.n[1], f.n[2], kind, f.uv[i][0], f.wall || f.uv[i][1], b, seed, p.colour));
        for (let i = 2; i < f.p.length; i++) idx.push(base, base + i - 1, base + i);
      }
      for (let k = 0; k < LOD_SIZES.length; k++) if (p.size >= LOD_SIZES[k]) lods[k] = idx.length;
      return;
    }
    const flat: number[] = [];
    const holes: number[] = [];
    for (const r of p.rings) {
      if (flat.length) holes.push(flat.length / 2);
      for (const c of r) flat.push(c);
    }
    const base = v;
    for (let i = 0; i < flat.length; i += 2) put(flat[i], flat[i + 1], p.height, p.height, 0, 0, 1, kind, 0, 0, b, seed, p.colour);
    const tri = earcut(flat, holes.length ? holes : undefined);
    for (const t of tri) idx.push(base + t);
    for (let k = 0; k < LOD_SIZES.length; k++) if (p.size >= LOD_SIZES[k]) lods[k] = idx.length;
  });
  // (a size class nothing reached still covers the larger ones before it)
  for (let k = 1; k < lods.length; k++) lods[k] = Math.max(lods[k], lods[k - 1]);
  return { id: q.id, verts: buf.slice(0, v * STRIDE), idx: new Uint32Array(idx), centroids, extent: E * SUB, lods };
}

/** an edge that lies along the tile's border (the footprint was cut there) */
function onEdge(r: number[], i: number, j: number, E: number) {
  const x0 = r[i * 2], y0 = r[i * 2 + 1], x1 = r[j * 2], y1 = r[j * 2 + 1];
  return (x0 === x1 && (x0 <= 0 || x0 >= E)) || (y0 === y1 && (y0 <= 0 || y0 >= E));
}

/** Sutherland–Hodgman against the tile square [0, E]² (the tile's buffer is dropped: the neighbour has it) */
function clip(E: number) {
  return (ring: number[]): number[] => {
    let pts = ring;
    const planes: [number, number, boolean][] = [
      [0, 0, false], // x ≥ 0
      [0, E, true], // x ≤ E
      [1, 0, false], // y ≥ 0
      [1, E, true], // y ≤ E
    ];
    for (const [ax, lim, upper] of planes) {
      const out: number[] = [];
      const m = pts.length / 2;
      if (!m) break;
      const inside = (k: number) => (upper ? pts[k * 2 + ax] <= lim : pts[k * 2 + ax] >= lim);
      for (let i = 0; i < m; i++) {
        const j = (i + 1) % m;
        const ii = inside(i), ij = inside(j);
        if (ii) out.push(pts[i * 2], pts[i * 2 + 1]);
        if (ii !== ij) {
          const a = pts[i * 2 + ax], b = pts[j * 2 + ax];
          const t = (lim - a) / (b - a);
          const x = pts[i * 2] + (pts[j * 2] - pts[i * 2]) * t;
          const y = pts[i * 2 + 1] + (pts[j * 2 + 1] - pts[i * 2 + 1]) * t;
          out.push(ax === 0 ? lim : x, ax === 1 ? lim : y);
        }
      }
      pts = out;
    }
    return pts;
  };
}

function parseColour(c: unknown): [number, number, number] | null {
  if (typeof c !== 'string') return null;
  const m = /^#?([0-9a-f]{6})$/i.exec(c.trim());
  if (!m) return null;
  const v = parseInt(m[1], 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function hash(n: number) {
  let h = Math.floor(n) | 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  return (h ^ (h >>> 16)) >>> 0;
}
