// Where things grow, one map tile (zoom 14) at a time.
//
// First a weight map is painted for the tile, 512 × 512, the way a level designer would
// paint foliage weights on a landscape: how likely trees (red), shrubs (green) and grass
// (blue) are at each spot, and how dry it is there (alpha). The paint comes from:
//  - ESA WorldCover 2021: land cover for the whole world, 10 m, from satellites;
//  - the US land-cover map (NLCD, 30 m), which also tells evergreen woods from leafy ones
//    and lawns from streets; elsewhere latitude decides how many trees are conifers;
//  - OpenStreetMap: woods, parks and pitches painted in; roads, railways, water, runways
//    and buildings painted out, so nothing grows on them.
// Then trees and shrubs are planted: a jittered grid, each spot rolling against the
// weights, always the same for the same tile. (Grass, ferns and flowers are far too many
// to list: the graphics card grows them round the camera from the same map.)

import { readLayer, type MvtFeature } from '../buildings/mvt.ts';

export interface PlantRequest {
  id: number;
  kind: 'tile' | 'dem' | 'pictures';
  url?: string;
  x: number;
  y: number;
  /** pictures: their names, and how big to make them */
  names?: string[];
  size?: number;
}
export interface PlantResult {
  id: number;
  error?: string;
  /** 8 bytes each: uint16 x, y (of the tile) · kind · height (1/6 m) · turn · tint */
  plants?: Uint8Array<ArrayBuffer>;
  /** CHUNKS² + 1 starts: plants are stored square by square, most important first */
  starts?: Uint32Array;
  paint?: Uint8Array<ArrayBuffer>;
  dem?: Float32Array<ArrayBuffer>;
  /** one plant's pictures: colour and cover; facing and shade (half the size) */
  picture?: { i: number; colour: Uint8Array<ArrayBuffer>; facing: Uint8Array<ArrayBuffer> };
}

export const CHUNKS = 4;
export const PAINT = 512;
export const DEM_N = 256;
/** in the order of their pictures (PlantLayer.ts) */
export const KIND = { fir: 0, pine: 1, broad: 2, slim: 3, wide: 4, bush: 5, scrub: 6, dry: 7, fern: 8, grass: 9, straw: 10, flower: 11 } as const;

const Z = 14;
const HALF = 20037508.342789244;
const C = 256;
/** between trees in a closed wood (m) */
const APART = 6.5;

// The land-cover maps come a block of 4 × 4 tiles at a time (one zoom 12 tile, 1024 px).
const BLOCK = 4;
const NLCD = (x: number, y: number) => {
  const s = (HALF * 2) / 2 ** (Z - 2), w = x * s - HALF, n = HALF - y * s;
  return `https://dmsdata.cr.usgs.gov/geoserver/mrlc_Land-Cover-Native_conus_year_data/wms?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=Land-Cover-Native_conus_year_data&STYLES=&SRS=EPSG:3857&BBOX=${w},${n - s},${w + s},${n}&WIDTH=${C * BLOCK}&HEIGHT=${C * BLOCK}&FORMAT=image/png`;
};
/** WorldCover's files are squares of 3°, named by their south-west corner: those a block touches (usually one) */
const COVER = (x: number, y: number): string[] => {
  const n = 2 ** (Z - 2), lat = (v: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * v) / n))) * 180) / Math.PI;
  const names = new Set<string>();
  for (const v of [y + 1e-6, y + 1 - 1e-6])
    for (const u of [x + 1e-6, x + 1 - 1e-6]) {
      const a = Math.floor(lat(v) / 3) * 3, o = Math.floor(((u / n) * 360 - 180) / 3) * 3;
      names.add(`${a < 0 ? 'S' : 'N'}${String(Math.abs(a)).padStart(2, '0')}${o < 0 ? 'W' : 'E'}${String(Math.abs(o)).padStart(3, '0')}`);
    }
  return [...names].map((f) => `https://planetarycomputer.microsoft.com/api/data/v1/item/tiles/WebMercatorQuad/${Z - 2}/${x}/${y}@4x.png?collection=esa-worldcover&item=ESA_WorldCover_10m_2021_v200_${f}&assets=map&asset_bidx=map|1&nodata=0&colormap_name=esa-worldcover`);
};
const DEM = (x: number, y: number) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${Z}/${x}/${y}.png`;

/** class colour → trees, shrubs, grass, dryness, conifers (−1: not known) */
type Mix = [number, number, number, number, number];
const cls = (rgb: number, ...m: Mix) => [rgb >> 16, (rgb >> 8) & 255, rgb & 255, ...m];
const WORLD = [
  cls(0x006400, 0.92, 0.12, 0.25, 0.1, -1), // trees
  cls(0xffbb22, 0.03, 0.6, 0.3, 0.7, -1), // shrubs
  cls(0xffff4c, 0.015, 0.05, 0.85, 0.35, -1), // grass
  cls(0xf096ff, 0.004, 0.01, 0.08, 0.3, -1), // crops
  cls(0xfa0000, 0.03, 0.03, 0.12, 0.2, -1), // built up
  cls(0xb4b4b4, 0, 0.05, 0.04, 1, -1), // bare
  cls(0xf0f0f0, 0, 0, 0, 0, -1), // snow
  cls(0x0064c8, 0, 0, 0, 0, -1), // water
  cls(0x0096a0, 0.03, 0.12, 0.9, 0.1, -1), // marsh
  cls(0x00cf75, 0.95, 0.1, 0, 0, 0), // mangroves
  cls(0xfae6a0, 0, 0.05, 0.4, 0.4, -1), // moss
];
// (the US map only refines the one above: its trees count where that has none of its own)
const USA = [
  cls(0x466b9f, 0, 0, 0, 0, -1), // water
  cls(0xd1def8, 0, 0, 0, 0, -1), // ice
  cls(0xdec5c5, 0.12, 0.08, 0.6, 0.15, -1), // parks, verges, big gardens
  cls(0xd99282, 0.1, 0.08, 0.4, 0.15, -1), // houses with gardens
  cls(0xeb0000, 0.04, 0.03, 0.12, 0.2, -1), // town
  cls(0xab0000, 0.01, 0, 0.02, 0.2, -1), // city
  cls(0xb3ac9f, 0, 0.04, 0.03, 1, -1), // bare
  cls(0x68ab5f, 0.8, 0.15, 0.2, 0.05, 0.04), // leafy woods
  cls(0x1c5f2c, 0.8, 0.12, 0.2, 0.3, 0.95), // evergreen woods
  cls(0xb5c58f, 0.8, 0.15, 0.2, 0.1, 0.5), // mixed woods
  cls(0xccb879, 0.02, 0.6, 0.25, 0.85, 0.7), // shrubs
  cls(0xdfdfc2, 0.01, 0.06, 0.8, 0.8, 0.6), // wild grass
  cls(0xdcd939, 0.01, 0.02, 0.7, 0.12, -1), // hay, pasture
  cls(0xab6c28, 0.003, 0, 0.05, 0.3, -1), // crops
  cls(0xb8d9eb, 0.8, 0.25, 0.2, 0, 0.15), // wooded marsh
  cls(0x6c9fb8, 0.03, 0.1, 0.95, 0.05, 0.1), // marsh
];

/** how wide roads are painted out, m */
const ROADS: Record<string, number> = { motorway: 30, trunk: 24, primary: 18, secondary: 15, tertiary: 12, minor: 9, service: 6, track: 4, path: 2.5, rail: 15, transit: 13, busway: 10, raceway: 14 };

self.onmessage = async (e: MessageEvent<PlantRequest>) => {
  const q = e.data;
  try {
    if (q.kind === 'pictures') await pictures(q);
    else if (q.kind === 'dem') post({ id: q.id, dem: await heights(q.x, q.y) });
    else post(await build(q));
  } catch (err) {
    post({ id: q.id, error: String(err) });
  }
};

function post(r: PlantResult) {
  const t: Transferable[] = [];
  for (const a of [r.plants, r.starts, r.paint, r.dem, r.picture?.colour, r.picture?.facing]) if (a) t.push(a.buffer as ArrayBuffer);
  (self as unknown as Worker).postMessage(r, t);
}

const canvas = (w: number, h = w) => new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })!;

async function picture(url: string): Promise<ImageBitmap | null> {
  const r = await fetch(url);
  if (r.status === 404 || r.status === 204) return null;
  if (!r.ok || !/image/.test(r.headers.get('content-type') ?? '')) throw new Error(`HTTP ${r.status}`);
  return createImageBitmap(await r.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
}
async function pixels(urls: string[], n: number): Promise<Uint8ClampedArray> {
  const c = canvas(n);
  c.imageSmoothingEnabled = false;
  for (const img of await Promise.all(urls.map(picture))) {
    if (!img) continue;
    c.drawImage(img, 0, 0, n, n);
    img.close();
  }
  return c.getImageData(0, 0, n, n).data;
}

/** a block's land cover: which line of WORLD and USA each spot is (255: not known), kept for its other tiles */
interface Block {
  world: Uint8Array;
  usa: Uint8Array | null;
}
const blocks = new Map<string, Promise<Block>>();
function block(x: number, y: number, inUsa: boolean): Promise<Block> {
  const key = `${x}/${y}`;
  let b = blocks.get(key);
  if (!b) {
    b = (async () => {
      const n = C * BLOCK;
      const [world, usa] = await Promise.all([pixels(COVER(x, y), n), inUsa ? pixels([NLCD(x, y)], n).catch(() => null) : null]);
      return { world: classes(WORLD, world), usa: usa && classes(USA, usa) };
    })();
    b.catch(() => blocks.delete(key));
    blocks.set(key, b);
    for (const old of blocks.keys()) {
      if (blocks.size <= 10) break;
      blocks.delete(old);
    }
  }
  return b;
}
function classes(table: number[][], d: Uint8ClampedArray): Uint8Array {
  const out = new Uint8Array(d.length / 4), seen = new Map<number, number>();
  for (let i = 0; i < out.length; i++) {
    const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2], key = d[i * 4 + 3] < 128 ? -1 : (r << 16) | (g << 8) | b;
    let v = seen.get(key);
    if (v === undefined) seen.set(key, (v = key < 0 ? 255 : nearest(table, r, g, b)));
    out[i] = v;
  }
  return out;
}

/** Each picture file holds three side by side: colour, facing and shade, cover. */
async function pictures(q: PlantRequest) {
  const n = q.size!, m = n / 2;
  await Promise.all(
    q.names!.map(async (name, i) => {
      const r = await fetch(`${q.url}${name}.webp`);
      if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
      const img = await createImageBitmap(await r.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      const s = img.height;
      const part = (k: number, size: number) => {
        const c = canvas(size);
        c.imageSmoothingQuality = 'high';
        c.drawImage(img, k * s, 0, s, s, 0, 0, size, size);
        return c.getImageData(0, 0, size, size).data;
      };
      const colour = new Uint8Array(part(0, n)), cover = part(2, n), facing = new Uint8Array(part(1, m));
      img.close();
      for (let p = 0; p < colour.length; p += 4) colour[p + 3] = cover[p + 1];
      post({ id: q.id, picture: { i, colour, facing } });
    }),
  );
}

async function heights(x: number, y: number): Promise<Float32Array<ArrayBuffer>> {
  const d = await pixels([DEM(x, y)], DEM_N), out = new Float32Array(DEM_N * DEM_N);
  for (let i = 0; i < out.length; i++) out[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
  return out;
}

async function vectors(url: string): Promise<Uint8Array | null> {
  const r = await fetch(url);
  if (r.status === 204 || r.status === 404) return null;
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  let b = new Uint8Array(await r.arrayBuffer());
  if (b[0] === 0x1f && b[1] === 0x8b) b = new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  return b;
}

function nearest(table: number[][], r: number, g: number, b: number): number {
  let best = 255, d = 900;
  table.forEach((t, i) => {
    const k = (t[0] - r) ** 2 + (t[1] - g) ** 2 + (t[2] - b) ** 2;
    if (k < d) {
      d = k;
      best = i;
    }
  });
  return best;
}

async function build(q: PlantRequest): Promise<PlantResult> {
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (q.y + 0.5)) / 2 ** Z))) * 180) / Math.PI;
  const lng = ((q.x + 0.5) / 2 ** Z) * 360 - 180;
  const metres = (2 * Math.PI * 6371008.8 * Math.cos((lat * Math.PI) / 180)) / 2 ** Z;
  const inUsa = lat > 24.4 && lat < 49.5 && lng > -125 && lng < -66.8;
  const [{ world, usa }, osm] = await Promise.all([block(q.x >> 2, q.y >> 2, inUsa), vectors(q.url!)]);
  const corner = ((q.y & 3) * C * BLOCK + (q.x & 3)) * C;

  // the land cover, as weights
  const al = Math.abs(lat);
  const northern = al > 60 ? 0.9 : al > 45 ? 0.45 : al > 30 ? 0.3 : 0.03;
  const base = new ImageData(C, C), dry = new Float32Array(C * C), needles = new Float32Array(C * C);
  for (let i = 0; i < C * C; i++) {
    const at = corner + Math.floor(i / C) * C * BLOCK + (i % C);
    const w: number[] | undefined = WORLD[world[at]], u: number[] | undefined = usa ? USA[usa[at]] : undefined;
    let t = w?.[3] ?? 0, s = w?.[4] ?? 0, g = w?.[5] ?? 0, d = w?.[6] ?? 0;
    const c = u && u[7] >= 0 ? u[7] : northern;
    if (u && w) {
      const none = w[3] === 0 && w[4] === 0; // (water, snow)
      if (!none) {
        // (10 m against 30 m: the finer map says where the trees are)
        if (t < 0.5) t = Math.max(t, u[3] * (u[3] > 0.5 ? 0.35 : 1));
        s = (s + u[4]) / 2;
        g = t > 0.5 ? g : (g + u[5]) / 2;
        d = u[6];
      }
    }
    // (deserts and dry steppe, where there's only the world map to go by)
    if (!u && al > 12 && al < 36 && s > 0.3) d = 0.9;
    base.data.set([t * 255, s * 255, g * 255, 255], i * 4);
    dry[i] = d;
    needles[i] = c;
  }
  const small = canvas(C);
  small.putImageData(base, 0, 0);
  const c = canvas(PAINT);
  c.imageSmoothingQuality = 'high';
  c.drawImage(small.canvas, 0, 0, PAINT, PAINT);

  // the street map over it
  const px = PAINT / metres;
  const layer = (name: string) => (osm ? readLayer(osm, name) : null);
  const path = (f: MvtFeature, k: number) => {
    c.beginPath();
    for (const r of f.rings) {
      for (let i = 0; i < r.length; i += 2) (i ? c.lineTo : c.moveTo).call(c, r[i] * k, r[i + 1] * k);
      if (f.type === 3) c.closePath();
    }
  };
  const each = (name: string, f: (p: MvtFeature, k: number) => void) => {
    const l = layer(name);
    for (const x of l?.features ?? []) f(x, PAINT / l!.extent);
  };
  c.lineJoin = c.lineCap = 'round';
  const areas = (f: MvtFeature, k: number) => {
    if (f.type !== 3) return;
    const kind = String(f.props.class), sub = String(f.props.subclass ?? '');
    path(f, k);
    if (kind === 'wood' || kind === 'forest') {
      c.globalCompositeOperation = 'lighten';
      c.fillStyle = 'rgb(200,20,60)';
    } else if (/pitch|stadium|playground|track/.test(kind) || /pitch/.test(sub)) {
      c.globalCompositeOperation = 'multiply';
      c.fillStyle = 'rgb(0,0,150)';
    } else if (kind === 'grass' || kind === 'cemetery' || kind === 'park') {
      c.globalCompositeOperation = 'lighten';
      c.fillStyle = /park|garden|cemetery/.test(sub + kind) ? 'rgb(26,14,215)' : 'rgb(0,0,215)';
    } else if (/sand|rock|ice|quarry/.test(kind)) {
      c.globalCompositeOperation = 'multiply';
      c.fillStyle = 'rgb(50,60,40)';
    } else return;
    c.fill('evenodd');
  };
  each('landcover', areas);
  each('landuse', areas);
  c.globalCompositeOperation = 'source-over';
  c.fillStyle = c.strokeStyle = '#000';
  const out = (f: MvtFeature, k: number, wide: number) => {
    path(f, k);
    if (f.type === 3) c.fill('evenodd');
    if (wide) {
      c.lineWidth = Math.max(1, wide * px);
      c.stroke();
    }
  };
  const under = (f: MvtFeature) => f.props.brunnel === 'tunnel';
  each('water', (f, k) => under(f) || out(f, k, 4));
  each('waterway', (f, k) => under(f) || out(f, k, f.props.class === 'river' ? 14 : 4));
  each('aeroway', (f, k) => (f.type === 3 || f.type === 2) && out(f, k, f.type === 3 ? 0 : f.props.class === 'runway' ? 70 : 34));
  each('transportation', (f, k) => under(f) || f.type === 1 || out(f, k, f.type === 3 ? 0 : (ROADS[String(f.props.class)] ?? 6)));
  each('building', (f, k) => out(f, k, 5));

  const paint = new Uint8Array(c.getImageData(0, 0, PAINT, PAINT).data);
  const smallAt = (a: Float32Array, u: number, v: number) => a[Math.min(C - 1, Math.floor(v * C)) * C + Math.min(C - 1, Math.floor(u * C))];
  for (let y = 0; y < PAINT; y++) for (let x = 0; x < PAINT; x++) paint[(y * PAINT + x) * 4 + 3] = dry[(y >> 1) * C + (x >> 1)] * 255;

  // the planting
  const rnd = random(q.x * 73856093 + q.y * 19349663);
  const n = Math.round(metres / APART);
  const squares: { rank: number; b: number[] }[][] = Array.from({ length: CHUNKS * CHUNKS }, () => []);
  const tropics = al < 24;
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const u = (i + 0.08 + rnd() * 0.84) / n, v = (j + 0.08 + rnd() * 0.84) / n;
      const r1 = rnd(), r2 = rnd(), r3 = rnd(), r4 = rnd(), rank = rnd();
      const k = (Math.floor(v * PAINT) * PAINT + Math.floor(u * PAINT)) * 4;
      const tree = paint[k] / 255, shrub = paint[k + 1] / 255, d = paint[k + 3] / 255;
      let kind: number, h: number;
      if (r1 < tree) {
        // (alike trees stand together)
        const stand = noise(q.x * metres + u * metres, q.y * metres + v * metres);
        const needle = r2 * 0.45 + stand * 0.55 < smallAt(needles, u, v) * 0.8 + 0.1 && smallAt(needles, u, v) > 0.02;
        const wood = Math.min(1, tree * 1.3);
        if (needle) {
          kind = r3 < 0.25 + d * 0.9 - (al > 45 ? 0.2 : 0) ? KIND.pine : KIND.fir;
          h = (9 + 14 * r4) * (0.65 + 0.45 * wood);
        } else {
          kind = r3 < (tropics ? 0.6 : 0.42) ? KIND.wide : r3 < 0.72 ? KIND.broad : KIND.slim;
          h = (8 + 9 * r4) * (0.6 + 0.45 * wood);
        }
        h *= 1 - 0.4 * d;
      } else if (r2 < shrub * 0.8) {
        kind = d < 0.45 ? KIND.bush : r3 < 0.45 ? KIND.scrub : KIND.dry;
        h = kind === KIND.dry ? 0.7 + 0.8 * r4 : 1.1 + 1.7 * r4;
      } else continue;
      const s = Math.floor(v * CHUNKS) * CHUNKS + Math.floor(u * CHUNKS);
      const X = Math.min(65535, Math.floor(u * 65536)), Y = Math.min(65535, Math.floor(v * 65536));
      squares[s].push({ rank: rank + (kind >= KIND.bush ? 0.6 : 0) - h * 0.012, b: [X & 255, X >> 8, Y & 255, Y >> 8, kind, Math.min(255, Math.round(h * 6)), Math.floor(rnd() * 256), Math.floor(rnd() * 256)] });
    }
  const starts = new Uint32Array(CHUNKS * CHUNKS + 1);
  squares.forEach((s, i) => (starts[i + 1] = starts[i] + s.length));
  const plants = new Uint8Array(starts[CHUNKS * CHUNKS] * 8);
  let o = 0;
  for (const s of squares) {
    s.sort((a, b) => a.rank - b.rank);
    for (const p of s) {
      plants.set(p.b, o);
      o += 8;
    }
  }
  return { id: q.id, plants, starts, paint };
}

function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** smooth, 0…1, over some 70 m */
function noise(x: number, y: number) {
  x /= 70;
  y /= 70;
  const i = Math.floor(x), j = Math.floor(y), f = x - i, g = y - j;
  const h = (a: number, b: number) => {
    const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
    return s - Math.floor(s);
  };
  const u = f * f * (3 - 2 * f), v = g * g * (3 - 2 * g);
  return (h(i, j) * (1 - u) + h(i + 1, j) * u) * (1 - v) + (h(i, j + 1) * (1 - u) + h(i + 1, j + 1) * u) * v;
}
