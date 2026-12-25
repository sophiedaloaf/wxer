// What the water in view is like, from OpenStreetMap's shapes (the basemap's own vector
// tiles): seen from above, a square round the view with, for each spot, how far off the
// shore is, which way a river runs there and how fast, and how open the water is.

import { readLayer, type MvtFeature } from '../buildings/mvt.ts';
import { FAR_SHORE, KINDS, kindOf, MIX, OPEN } from './kinds.ts';

export interface FieldRequest {
  id: number;
  /** the vector tiles' address */
  url: string;
  maxzoom: number;
  /** the square: its north-west corner and side (mercator 0…1), and its cells across */
  x: number;
  y: number;
  side: number;
  n: number;
}
export interface FieldResult {
  id: number;
  error?: string;
  /** n × n, north first: √(distance to shore ÷ FAR_SHORE; 0 on land) · current east, north (127 = none) · openness */
  data?: Uint8Array<ArrayBuffer>;
  /** MIX × MIX: how much of the water round there is sea, lake, river (one goes over into the next, as the Hudson into the harbour) */
  mix?: Uint8Array<ArrayBuffer>;
  wet?: boolean;
}

interface Shapes {
  extent: number;
  features: MvtFeature[];
}
const tiles = new Map<string, Promise<Shapes | null>>();
function tile(url: string): Promise<Shapes | null> {
  let t = tiles.get(url);
  if (!t) {
    t = (async () => {
      const r = await fetch(url);
      if (r.status === 204 || r.status === 404) return null;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      let b = new Uint8Array(await r.arrayBuffer());
      if (b[0] === 0x1f && b[1] === 0x8b) b = new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
      const l = readLayer(b, 'water');
      return l && { extent: l.extent, features: l.features.filter((f) => f.type !== 1) };
    })();
    t.catch(() => tiles.delete(url));
    tiles.set(url, t);
    if (tiles.size > 120) tiles.delete(tiles.keys().next().value!);
  }
  return t;
}

/** for each cell, how far (cells²) the nearest `is` cell is, and which (Felzenszwalb & Huttenlocher) */
function nearest(is: Uint8Array, n: number): [Float32Array, Int32Array] {
  const INF = 1e12, d = new Float32Array(n * n), at = new Int32Array(n * n).fill(-1);
  const f = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1), from = new Int32Array(n);
  for (let i = 0; i < d.length; i++) (d[i] = is[i] ? 0 : INF), is[i] && (at[i] = i);
  const line = (o: number, step: number) => {
    let any = false;
    for (let q = 0; q < n; q++) (f[q] = d[o + q * step]), (from[q] = at[o + q * step]), (any ||= f[q] < INF);
    if (!any) return;
    let k = -1;
    for (let q = 0; q < n; q++) {
      if (f[q] >= INF) continue;
      let s = -Infinity;
      while (k >= 0 && (s = (f[q] + q * q - f[v[k]] - v[k] * v[k]) / (2 * (q - v[k]))) <= z[k]) k--;
      if (k < 0) s = -Infinity;
      v[++k] = q;
      z[k] = s;
      z[k + 1] = Infinity;
    }
    for (let q = 0, j = 0; q < n; q++) {
      while (z[j + 1] < q) j++;
      d[o + q * step] = (q - v[j]) ** 2 + f[v[j]];
      at[o + q * step] = from[v[j]];
    }
  };
  for (let x = 0; x < n; x++) line(x, n);
  for (let y = 0; y < n; y++) line(y * n, 1);
  return [d, at];
}

/** a mean over (2r + 1)² cells, in place */
function blur(a: Float32Array, n: number, r: number) {
  const t = new Float32Array(n);
  for (const [step, next] of [[1, n], [n, 1]])
    for (let j = 0; j < n; j++) {
      const o = j * next;
      let s = 0;
      for (let i = -r; i <= r; i++) s += a[o + Math.max(0, Math.min(n - 1, i)) * step];
      for (let i = 0; i < n; i++) {
        t[i] = s / (2 * r + 1);
        s += a[o + Math.min(n - 1, i + r + 1) * step] - a[o + Math.max(0, i - r) * step];
      }
      for (let i = 0; i < n; i++) a[o + i * step] = t[i];
    }
}

async function build(q: FieldRequest): Promise<{ data: Uint8Array<ArrayBuffer>; mix: Uint8Array<ArrayBuffer>; wet: boolean }> {
  const n = q.n, z = Math.max(0, Math.min(q.maxzoom, 14, Math.floor(Math.log2(1 / q.side)) + 2)), N = 2 ** z;
  const list: [number, number][] = [];
  for (let y = Math.max(0, Math.floor(q.y * N)); y <= Math.min(N - 1, Math.floor((q.y + q.side) * N)); y++)
    for (let x = Math.floor(q.x * N); x <= Math.floor((q.x + q.side) * N); x++) list.push([x, y]);
  const got = await Promise.all(list.map(([x, y]) => tile(q.url.replace('{z}', String(z)).replace('{x}', String(((x % N) + N) % N)).replace('{y}', String(y)))));
  const m = (q.side * 40030173 * Math.cos(Math.atan(Math.sinh(Math.PI * (1 - 2 * (q.y + q.side / 2)))))) / n; // (metres a cell)

  const c = new OffscreenCanvas(n, n).getContext('2d', { willReadFrequently: true })!;
  const line = new Uint8Array(n * n), dirX = new Float32Array(n * n), dirY = new Float32Array(n * n);
  got.forEach((t, i) => {
    if (!t) return;
    const k = n / (q.side * N * t.extent), ox = ((list[i][0] / N - q.x) / q.side) * n, oy = ((list[i][1] / N - q.y) / q.side) * n;
    for (const f of t.features) {
      const kind = kindOf(f.props.kind, f.props.kind_detail);
      if (kind < 0) continue;
      if (f.type === 3) {
        // (red: water; green: one that runs; blue: the sea)
        c.fillStyle = kind === KINDS.river ? '#ff0' : kind === KINDS.sea ? '#f0f' : '#f00';
        c.beginPath();
        for (const l of f.rings) {
          for (let j = 0; j < l.length; j += 2) (j ? c.lineTo : c.moveTo).call(c, ox + l[j] * k, oy + l[j + 1] * k);
          c.closePath();
        }
        c.fill('evenodd');
      } else if (kind === KINDS.river) {
        // (OpenStreetMap draws them the way they run)
        const speed = f.props.kind === 'river' ? 1 : f.props.kind === 'stream' ? 0.7 : 0.12;
        for (const l of f.rings)
          for (let j = 2; j < l.length; j += 2) {
            const x0 = ox + l[j - 2] * k, y0 = oy + l[j - 1] * k, dx = ox + l[j] * k - x0, dy = oy + l[j + 1] * k - y0, d = Math.hypot(dx, dy);
            if (d < 1e-4) continue;
            for (let s = 0; s <= d; s += 0.7) {
              const x = Math.floor(x0 + (dx * s) / d), y = Math.floor(y0 + (dy * s) / d);
              if (x < 0 || y < 0 || x >= n || y >= n) continue;
              const o = y * n + x;
              line[o] = 1;
              dirX[o] = (dx / d) * speed;
              dirY[o] = (-dy / d) * speed;
            }
          }
      }
    }
  });
  const px = c.getImageData(0, 0, n, n).data, land = new Uint8Array(n * n);
  let wet = false;
  for (let i = 0; i < land.length; i++) px[i * 4 + 3] < 110 ? (land[i] = 1) : (wet = true);
  const out = new Uint8Array(n * n * 4), mix = new Uint8Array(MIX * MIX * 4);
  if (!wet) return { data: out, mix, wet };
  // which kinds, blurred over some hundred metres of water
  const parts = [0, 1, 2].map(() => new Float32Array(MIX * MIX)), wide1 = n / MIX;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const i = y * n + x;
    if (!land[i]) parts[px[i * 4 + 2] > 100 ? 0 : px[i * 4 + 1] > 100 ? 2 : 1][Math.floor(y / wide1) * MIX + Math.floor(x / wide1)]++;
  }
  // (twice: far, and a little of it near, so that a pond near the sea stays a pond)
  const far = parts.map((a) => a.slice()), rf = Math.max(1, Math.min(40, Math.round(450 / (m * wide1))));
  for (const a of parts) blur(a, MIX, 1);
  for (const a of far) blur(a, MIX, rf), blur(a, MIX, rf);
  for (let i = 0; i < MIX * MIX; i++) {
    const near = parts[0][i] + parts[1][i] + parts[2][i], all = far[0][i] + far[1][i] + far[2][i];
    // (a lake is a lake to its shore; seas and rivers run into one another)
    const lake = near > 0 ? parts[1][i] / near : all > 0 ? far[1][i] / all : 0, run = far[0][i] + far[2][i];
    const sea = run > 0 ? far[0][i] / run : 0;
    mix[i * 4] = 255 * (1 - lake) * sea;
    mix[i * 4 + 1] = 255 * lake;
    mix[i * 4 + 2] = 255 * (1 - lake) * (1 - sea);
    mix[i * 4 + 3] = near > 0 || all > 0 ? 255 : 0;
  }

  const [d2] = nearest(land, n), shore = new Float32Array(n * n);
  for (let i = 0; i < shore.length; i++) shore[i] = land[i] ? 0 : Math.min(FAR_SHORE, Math.max(0.3, Math.sqrt(d2[i]) - 0.5) * m);
  // how open: the widest water within a kilometre or so
  const g = 64, step = n / g, open = new Float32Array(g * g), wide = new Float32Array(g * g), R = Math.max(1, Math.round(1100 / (m * step)));
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const o = Math.floor(y / step) * g + Math.floor(x / step);
    open[o] = Math.max(open[o], shore[y * n + x]);
  }
  for (let y = 0; y < g; y++) for (let x = 0; x < g; x++) {
    let w = 0;
    for (let j = Math.max(0, y - R); j <= Math.min(g - 1, y + R); j++) for (let i = Math.max(0, x - R); i <= Math.min(g - 1, x + R); i++) w = Math.max(w, open[j * g + i]);
    wide[y * g + x] = Math.min(1, w / OPEN);
  }
  blur(wide, g, Math.max(1, Math.round(R / 2)));

  // the current: the nearest centreline's way, fastest in the middle
  const run = line.includes(1);
  const [l2, which] = run ? nearest(line, n) : [null, null];
  const fx = new Float32Array(n * n), fy = new Float32Array(n * n);
  if (run) {
    for (let i = 0; i < fx.length; i++) {
      // (as wide as the river is, past its banks too, for the blur)
      if (!land[i] && px[i * 4 + 1] < 100) continue;
      const far = Math.sqrt(l2![i]) * m, w = which![i];
      if (w < 0 || far > 1500) continue;
      const k = land[i] ? 0.5 : 0.35 + 0.65 * Math.min(1, (1.6 * shore[i]) / (shore[i] + far + 1));
      fx[i] = dirX[w] * k;
      fy[i] = dirY[w] * k;
    }
    const r = Math.max(1, Math.min(8, Math.round(25 / m)));
    for (const a of [fx, fy]) blur(a, n, r), blur(a, n, r);
  }
  blur(shore, n, 1);
  for (let y = 0, i = 0; y < n; y++)
    for (let x = 0; x < n; x++, i++) {
      const gx = Math.max(0, Math.min(g - 1.001, (x + 0.5) / step - 0.5)), gy = Math.max(0, Math.min(g - 1.001, (y + 0.5) / step - 0.5));
      const a = Math.floor(gy) * g + Math.floor(gx), u = gx % 1, v = gy % 1;
      out[i * 4] = Math.round(255 * Math.sqrt(shore[i] / FAR_SHORE));
      out[i * 4 + 1] = 127 + Math.round(fx[i] * 126);
      out[i * 4 + 2] = 127 + Math.round(fy[i] * 126);
      out[i * 4 + 3] = 255 * ((wide[a] * (1 - u) + wide[a + 1] * u) * (1 - v) + (wide[a + g] * (1 - u) + wide[a + g + 1] * u) * v);
    }
  return { data: out, mix, wet };
}

self.onmessage = async (e: MessageEvent<FieldRequest>) => {
  const post = (r: FieldResult, t: Transferable[] = []) => (self as unknown as Worker).postMessage(r, t);
  try {
    const { data, mix, wet } = await build(e.data);
    post({ id: e.data.id, data, mix, wet }, [data.buffer, mix.buffer]);
  } catch (err) {
    post({ id: e.data.id, error: String(err) });
  }
};
