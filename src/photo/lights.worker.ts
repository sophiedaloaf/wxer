// The lights of a city at night, one map tile (zoom 14) at a time, painted as seen from
// above: rgb, the light street lamps and signs throw; alpha, where buildings stand (whose
// windows PhotoTiles.ts lights) and whether they're homes (HOME) or places of work (255). All of it comes from OpenStreetMap's roads and buildings, none from
// Google's tiles, which mustn't be read for such things.

import { readLayer } from '../buildings/mvt.ts';

export interface LightsRequest {
  id: number;
  url: string;
  x: number;
  y: number;
  size: number;
}
export interface LightsResult {
  id: number;
  error?: string;
  /** RGBA, size × size and every smaller copy after it, down to 1 × 1 */
  levels?: Uint8Array<ArrayBuffer>[];
}

const Z = 14;
/** by class of road: how far apart its lamps are, how wide it is (m), how strong they are */
const ROADS: Record<string, [number, number, number]> = {
  motorway: [44, 24, 1], trunk: [38, 20, 1], primary: [32, 17, 1], secondary: [31, 14, 0.95], tertiary: [31, 11, 0.9],
  minor: [34, 8, 0.8], service: [46, 5, 0.6], path: [42, 3, 0.45], busway: [36, 10, 0.8],
};
const HOME = 150;
/** kinds of lamp: sodium's orange, amber, three whites from warm to cold, mercury's minty green (linear) */
const LAMPS = [[255, 92, 14], [255, 138, 38], [255, 180, 96], [250, 226, 196], [168, 204, 255], [96, 255, 176]];
type Area = 'plain' | 'homes' | 'shops' | 'works' | 'park' | 'campus' | 'rails';
/** …and how common each is, by what's round there: [older quarters, ones that have had their lamps changed] */
const MIXES: Record<Area, [number[], number[]]> = {
  plain: [[0.4, 0.2, 0.16, 0.1, 0.05, 0.09], [0.1, 0.08, 0.24, 0.3, 0.22, 0.06]],
  homes: [[0.5, 0.26, 0.14, 0.03, 0.01, 0.06], [0.06, 0.22, 0.46, 0.2, 0.04, 0.02]],
  shops: [[0.2, 0.2, 0.26, 0.2, 0.08, 0.06], [0.02, 0.05, 0.2, 0.4, 0.3, 0.03]],
  works: [[0.62, 0.1, 0.02, 0.03, 0.05, 0.18], [0.24, 0.04, 0.04, 0.2, 0.32, 0.16]],
  park: [[0.12, 0.4, 0.36, 0.04, 0, 0.08], [0.02, 0.26, 0.56, 0.12, 0, 0.04]],
  campus: [[0.12, 0.12, 0.26, 0.3, 0.12, 0.08], [0, 0.03, 0.2, 0.47, 0.28, 0.02]],
  rails: [[0.7, 0.14, 0.02, 0.02, 0.02, 0.1], [0.34, 0.1, 0.06, 0.2, 0.24, 0.06]],
};
/** the map's kinds of land, painted in this order (later ones lie on earlier ones) */
const LAND: Record<string, Area> = {
  residential: 'homes', suburb: 'homes', quarter: 'homes', neighbourhood: 'homes', cemetery: 'park', park: 'park', garden: 'park', grass: 'park', wood: 'park',
  commercial: 'shops', retail: 'shops', industrial: 'works', garages: 'works', quarry: 'works', dam: 'works', military: 'works', railway: 'rails', bus_station: 'campus',
  school: 'campus', university: 'campus', college: 'campus', hospital: 'campus', library: 'campus', kindergarten: 'campus',
};
const AREAS = Object.keys(MIXES) as Area[];
/** light the great bridges are strung with, each its own */
const SPANS = [[250, 226, 196], [168, 204, 255], [255, 150, 60], [60, 150, 255], [255, 92, 14], [120, 255, 214], [214, 96, 255]];
/** signs over places that have them */
const SIGNS = [[255, 40, 60], [255, 60, 190], [60, 130, 255], [40, 235, 255], [170, 80, 255], [80, 255, 120], [255, 170, 40]];
/** by kind of place: how likely it has one, how strong, and whether it's a sign's colour or this one */
const PLACES: Record<string, [number, number, number[]?]> = {
  bar: [0.95, 0.9], beer: [0.9, 0.8], nightclub: [1, 1.2], theatre: [1, 1.2], cinema: [1, 1.2], casino: [1, 1.4], music: [0.7, 0.7], restaurant: [0.6, 0.6], fast_food: [0.85, 0.8],
  cafe: [0.5, 0.5, [255, 180, 96]], ice_cream: [0.6, 0.6], shop: [0.35, 0.45], clothing_store: [0.4, 0.5, [250, 226, 196]], grocery: [0.7, 0.8, [230, 245, 255]], supermarket: [0.9, 1, [230, 245, 255]],
  fuel: [1, 1.5, [215, 238, 255]], pharmacy: [0.9, 0.7, [60, 255, 110]], hospital: [1, 1.3, [220, 240, 255]], lodging: [0.6, 0.7, [255, 160, 70]], bank: [0.6, 0.5, [190, 220, 255]],
  fire_station: [1, 0.9, [255, 60, 40]], police: [1, 0.9, [60, 110, 255]], railway: [0.8, 0.9, [250, 226, 196]], parking: [0.5, 0.7, [210, 235, 255]], bus: [0.3, 0.4, [190, 220, 255]],
};

const hash = (a: number, b: number) => {
  const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
  return s - Math.floor(s);
};
const lamp = (r: number, mix: number[]) => {
  let i = 0;
  while (i < LAMPS.length - 1 && (r -= mix[i]) > 0) i++;
  return LAMPS[i];
};
const canvas = (n: number) => new OffscreenCanvas(n, n).getContext('2d', { willReadFrequently: true })!;

async function build(q: LightsRequest): Promise<Uint8Array<ArrayBuffer>[]> {
  const r = await fetch(q.url);
  const n = q.size, light = new Float32Array(n * n * 3), mask = canvas(n);
  mask.fillStyle = '#000';
  mask.fillRect(0, 0, n, n);
  if (r.status !== 204 && r.status !== 404) {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    let b = new Uint8Array(await r.arrayBuffer());
    if (b[0] === 0x1f && b[1] === 0x8b) b = new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (q.y + 0.5)) / 2 ** Z)));
    const px = (n * 2 ** Z) / (2 * Math.PI * 6371008.8 * Math.cos(lat)); // (pixels a metre)

    // a lamp's pool of light, and the lamp in the middle of it
    const R = Math.ceil(19 * px), W = R * 2 + 1, pool = new Float32Array(W * W);
    for (let i = 0; i < pool.length; i++) {
      const d = Math.hypot((i % W) - R, Math.floor(i / W) - R) / (19 * px), t = Math.max(0, 1 - d);
      pool[i] = 0.34 * t * t + 0.8 * Math.max(0, 1 - d / 0.13);
    }
    const shine = (cx: number, cy: number, [cr, cg, cb]: number[], k: number) => {
      const X = Math.round(cx) - R, Y = Math.round(cy) - R;
      for (let y = Math.max(0, -Y); y < W && Y + y < n; y++)
        for (let x = Math.max(0, -X), o = ((Y + y) * n + X + x) * 3; x < W && X + x < n; x++, o += 3) {
          const v = pool[y * W + x] * k;
          light[o] += cr * v;
          light[o + 1] += cg * v;
          light[o + 2] += cb * v;
        }
    };
    // what the land's used for: a small picture of it, a number for each kind
    const M = 256, land = canvas(M);
    land.fillStyle = '#000';
    land.fillRect(0, 0, M, M);
    const trace = (c: OffscreenCanvasRenderingContext2D, rings: ArrayLike<number>[], k: number) => {
      c.beginPath();
      for (const l of rings) {
        for (let i = 0; i < l.length; i += 2) (i ? c.lineTo : c.moveTo).call(c, l[i] * k, l[i + 1] * k);
        c.closePath();
      }
    };
    const order = Object.keys(LAND);
    const plots = ['landcover', 'park', 'landuse'].flatMap((name) => {
      const l = readLayer(b, name);
      return (l?.features ?? []).filter((f) => f.type === 3).map((f) => ({ rings: f.rings, k: M / l!.extent, c: name === 'park' ? 'park' : String(f.props.class) }));
    }).filter((p) => LAND[p.c]).sort((a, c) => order.indexOf(a.c) - order.indexOf(c.c));
    for (const p of plots) {
      land.fillStyle = `rgb(${AREAS.indexOf(LAND[p.c])},0,0)`;
      trace(land, p.rings, p.k);
      land.fill();
    }
    const used = land.getImageData(0, 0, M, M).data;
    /** x, y: 0…1 across the tile */
    const areaAt = (x: number, y: number): Area => AREAS[used[(Math.max(0, Math.min(M - 1, Math.floor(y * M))) * M + Math.max(0, Math.min(M - 1, Math.floor(x * M)))) * 4]] ?? 'plain';
    /** how far a quarter has got with changing its lamps: some 800 m across */
    const renewed = (x: number, y: number) => (hash(Math.floor((q.x + x) * 2.5), Math.floor((q.y + y) * 2.5) + 9) < 0.5 ? 0 : 1);

    const roads = readLayer(b, 'transportation');
    roads?.features.forEach((f, fi) => {
      const kind = ROADS[String(f.props.class)];
      if (f.type !== 2 || !kind || f.props.brunnel === 'tunnel') return;
      const [gap, wide, strong] = kind, k = n / roads.extent;
      f.rings.forEach((l, li) => {
        // a street has one kind of lamp, by what's along it; the odd one's been replaced
        const j = (l.length >> 2) * 2, mx = l[j] / roads.extent, my = l[j + 1] / roads.extent, led = renewed(mx, my);
        const big = f.props.class === 'motorway' || f.props.class === 'trunk', yard = f.props.class === 'service';
        const area = big ? 'rails' : areaAt(mx, my), mix = MIXES[area][led];
        const span = f.props.brunnel === 'bridge' && big && hash(Math.round(q.x / 2), Math.round(q.y / 2) + 5) < 0.75;
        const street = span ? SPANS[Math.floor(hash(Math.round(q.x / 2) + 3, Math.round(q.y / 2)) * SPANS.length)] : lamp(hash(fi + q.x, li + q.y), yard && area !== 'homes' ? MIXES.campus[led] : mix);
        let next = gap * (0.2 + 0.6 * hash(fi, li + 3)) * px, side = 1, count = 0;
        for (let i = 2; i < l.length; i += 2) {
          const x0 = l[i - 2] * k, y0 = l[i - 1] * k, dx = l[i] * k - x0, dy = l[i + 1] * k - y0, d = Math.hypot(dx, dy);
          if (d < 1e-6) continue;
          for (; next < d; next += gap * px) {
            const o = (side * wide * 0.5 * px) / d, x = x0 + (dx * next) / d - dy * o, y = y0 + (dy * next) / d + dx * o;
            side = -side;
            const r = hash(fi * 7 + count++, li + q.x);
            if (r > 0.03) shine(x, y, r > 0.9 && !span ? lamp((r - 0.9) / 0.1, mix) : street, strong * (0.75 + 0.25 * r));
          }
          next -= d;
        }
      });
    });

    // places with lights of their own: signs, forecourts, wards
    const places = readLayer(b, 'poi');
    places?.features.forEach((f, i) => {
      const it = PLACES[String(f.props.subclass)] ?? PLACES[String(f.props.class)];
      if (f.type !== 1 || !it || hash(i + q.x, q.y + 1) > it[0]) return;
      const k = n / places.extent, c = it[2] ?? SIGNS[Math.floor(hash(i + q.y, q.x + 2) * SIGNS.length)];
      shine(f.rings[0][0] * k, f.rings[0][1] * k, c, it[1]);
    });
    /** a light every `gap` metres along lines */
    const string = (rings: ArrayLike<number>[], k: number, gap: number, c: number[], strong: number) => {
      for (const l of rings) {
        let next = 0;
        for (let i = 2; i < l.length; i += 2) {
          const x = l[i - 2] * k, y = l[i - 1] * k, dx = l[i] * k - x, dy = l[i + 1] * k - y, d = Math.hypot(dx, dy);
          for (; d > 1e-6 && next < d; next += gap * px) shine(x + (dx * next) / d, y + (dy * next) / d, c, strong);
          next -= d;
        }
      }
    };
    const grounds = readLayer(b, 'landuse'), field = readLayer(b, 'aeroway');
    /** …and here and there all over some plots; clear: but not by runways */
    const flood = (plots: ArrayLike<number>[][], k: number, gap: number, c: (r: number) => number[], strong: number, clear = false) => {
      if (!plots.length) return;
      const m = canvas(M);
      m.fillStyle = '#fff';
      for (const p of plots) trace(m, p, (k * M) / n), m.fill();
      m.globalCompositeOperation = 'destination-out';
      // (an airfield, whatever the map calls the land, is dark but for its own lights)
      if (clear)
        for (const f of field?.features ?? []) {
          if (f.type !== 2) continue;
          m.lineWidth = ((f.props.class === 'runway' ? 700 : 420) * px * M) / n;
          m.beginPath();
          for (const l of f.rings) for (let i = 0; i < l.length; i += 2) (i ? m.lineTo : m.moveTo).call(m, (l[i] * M) / field!.extent, (l[i + 1] * M) / field!.extent);
          m.stroke();
        }
      const on = m.getImageData(0, 0, M, M).data, step = gap * px;
      for (let y = step / 2; y < n; y += step)
        for (let x = step / 2; x < n; x += step) {
          const r = hash(x + q.x, y + q.y), u = x + (hash(y, x) - 0.5) * step * 0.9, v = y + (r - 0.5) * step * 0.9;
          if (hash(x + 5, y) < 0.7 && on[(Math.min(M - 1, Math.max(0, Math.floor((v / n) * M))) * M + Math.min(M - 1, Math.max(0, Math.floor((u / n) * M)))) * 4 + 3] > 127) shine(u, v, c(r), strong);
        }
    };
    if (grounds) {
      const k = n / grounds.extent, plots = (c: string, share = 1) => grounds.features.filter((f, i) => f.type === 3 && f.props.class === c && hash(i, q.x) < share).map((f) => f.rings);
      flood([...plots('stadium'), ...plots('pitch', 0.12)], k, 24, () => [225, 240, 255], 1.1);
      flood(plots('railway'), k, 75, () => LAMPS[0], 1, true);
      flood(plots('industrial'), k, 120, (r) => lamp(r, MIXES.works[renewed(0.5, 0.5)]), 0.9, true);
      flood(plots('retail'), k, 48, () => [225, 240, 255], 0.7, true);
    }
    if (field) {
      const k = n / field.extent;
      for (const f of field.features) {
        if (f.type === 2 && f.props.class === 'runway') string(f.rings, k, 30, [255, 244, 220], 0.8);
        else if (f.type === 2 && f.props.class === 'taxiway') string(f.rings, k, 28, [30, 70, 255], 0.55);
      }
      flood(field.features.filter((f) => f.type === 3 && f.props.class === 'apron').map((f) => f.rings), k, 80, (r) => (r < 0.6 ? LAMPS[1] : LAMPS[3]), 1.1);
    }

    // buildings, a little larger than drawn: the two maps are some metres apart
    const houses = readLayer(b, 'building');
    mask.lineWidth = 8 * px;
    mask.lineJoin = 'bevel';
    // (homes first: next door, a place of work keeps its edges)
    const work = (f: { rings: ArrayLike<number>[]; props: Record<string, unknown> }) => {
      const l = f.rings[0], tall = Number(f.props.render_height) || 6, a = l ? areaAt(l[0] / houses!.extent, l[1] / houses!.extent) : 'plain';
      return a === 'homes' || a === 'park' ? tall > 70 : a === 'plain' ? tall > 14 && hash(l[0], l[1]) < Math.min(0.75, tall / 70) : true;
    };
    for (const at of [false, true]) {
      mask.fillStyle = mask.strokeStyle = at ? '#fff' : `rgb(${HOME},${HOME},${HOME})`;
      mask.beginPath();
      for (const f of houses?.features ?? []) {
        if (f.type !== 3 || work(f) !== at) continue;
        const k = n / houses!.extent;
        for (const l of f.rings) {
          for (let i = 0; i < l.length; i += 2) (i ? mask.lineTo : mask.moveTo).call(mask, l[i] * k, l[i + 1] * k);
          mask.closePath();
        }
      }
      mask.fill();
      mask.stroke();
    }
  }
  const out = new Uint8Array(n * n * 4), m = mask.getImageData(0, 0, n, n).data;
  for (let i = 0, j = 0; i < out.length; i += 4, j += 3) {
    // (too bright for a byte: dimmed as a whole, or orange would go white)
    const k = Math.min(1, 255 / Math.max(light[j], light[j + 1], light[j + 2], 1));
    out[i] = light[j] * k;
    out[i + 1] = light[j + 1] * k;
    out[i + 2] = light[j + 2] * k;
    out[i + 3] = m[i];
  }
  const levels = [out];
  for (let s = n >> 1, a = out; s >= 1; s >>= 1) {
    const c = new Uint8Array(s * s * 4), w = s * 8;
    for (let y = 0; y < s; y++)
      for (let x = 0; x < s; x++)
        for (let k = 0; k < 4; k++) {
          const i = y * 2 * w + x * 8 + k;
          c[(y * s + x) * 4 + k] = (a[i] + a[i + 4] + a[i + w] + a[i + w + 4] + 2) >> 2;
        }
    levels.push((a = c));
  }
  return levels;
}

self.onmessage = async (e: MessageEvent<LightsRequest>) => {
  try {
    const levels = await build(e.data);
    (self as unknown as Worker).postMessage({ id: e.data.id, levels } satisfies LightsResult, levels.map((l) => l.buffer));
  } catch (err) {
    (self as unknown as Worker).postMessage({ id: e.data.id, error: String(err) } satisfies LightsResult);
  }
};
