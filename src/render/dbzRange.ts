// The dBZ range: reflectivity outside it isn't drawn. Shared by the radar's own scans
// (their colour table), the picture tiles (dbzTiles.worker.ts) and the 3D volume.

import { addProtocol } from 'maplibre-gl';

/** The ends of the slider. A handle at its end means no limit on that side. */
export const DBZ_MIN = 0;
export const DBZ_MAX = 75;
export type DbzRange = [min: number, max: number];

/** the limits as numbers to compare with: ±Infinity where there is none */
export const limits = ([a, b]: DbzRange): [number, number] => [a <= DBZ_MIN ? -Infinity : a, b >= DBZ_MAX ? Infinity : b];
export const isOpen = ([a, b]: DbzRange) => a <= DBZ_MIN && b >= DBZ_MAX;
export function fixRange(v: unknown): DbzRange {
  if (!Array.isArray(v) || v.length !== 2 || !v.every((x) => typeof x === 'number' && Number.isFinite(x))) return [DBZ_MIN, DBZ_MAX];
  const [a, b] = v.map((x) => Math.round(Math.max(DBZ_MIN, Math.min(DBZ_MAX, x))));
  return a < b ? [a, b] : [DBZ_MIN, DBZ_MAX];
}
export function rangeText(r: DbzRange): string {
  if (isOpen(r)) return 'All';
  if (r[1] >= DBZ_MAX) return `≥ ${r[0]} dBZ`;
  if (r[0] <= DBZ_MIN) return `≤ ${r[1]} dBZ`;
  return `${r[0]}–${r[1]} dBZ`;
}

/** a colour table (256 RGBA) with the levels outside the range transparent */
export function gateLut(lut: Uint8Array, values: ArrayLike<number>, r: DbzRange): Uint8Array {
  const [lo, hi] = limits(r);
  for (let i = 0; i < 256; i++) if (values[i] < lo || values[i] > hi) lut[i * 4 + 3] = 0;
  return lut;
}

// ---------- picture tiles ----------

const SCHEME = 'dbz';
/** the tile address that comes back with the range applied (unchanged when it's open) */
export function gateTiles(url: string, r: DbzRange): string {
  const kind = /conus_[bc]ref/.test(url) ? 'nws' : /USCOMP-N0Q|hrrr::REFD/.test(url) ? 'iem' : null;
  return !kind || isOpen(r) ? url : `${SCHEME}://${kind}/${r[0]}/${r[1]}/${url}`;
}

let worker: Worker | null = null;
let seq = 0;
const waiting = new Map<number, { resolve: (b: any) => void; reject: (e: Error) => void }>();
function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./dbzTiles.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (ev: MessageEvent<{ id: number; out?: ImageBitmap | TileValue | null; error?: string }>) => {
    const { id, out, error } = ev.data;
    const w = waiting.get(id);
    waiting.delete(id);
    if (!w) out && 'close' in out && out.close();
    else if (error === undefined) w.resolve(out);
    else w.reject(new Error(error));
  };
  return worker;
}

/** `v`: dBZ, or for a picture read off its legend how far along that (0…1) */
export interface TileValue {
  v: number;
  rgb: [number, number, number];
}
/** What a picture tile set shows at a place (null: nothing there). */
export function tileValue(set: { tiles: string; tileSize: number; maxzoom: number }, zoom: number, lng: number, lat: number, legend?: string): Promise<TileValue | null> {
  const z = Math.max(0, Math.min(set.maxzoom, Math.round(zoom + Math.log2(512 / set.tileSize))));
  const n = 2 ** z;
  const x = (((lng + 180) / 360) % 1 + 1) % 1 * n;
  const y = (0.5 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / (2 * Math.PI)) * n;
  const tx = Math.floor(x), ty = Math.floor(y);
  if (ty < 0 || ty >= n) return Promise.resolve(null);
  // (the box written just as MapLibre writes it, so the browser already has the picture)
  const merc = (px: number, py: number) => {
    const res = (2 * Math.PI * 6378137) / 256 / n;
    return [px * res - (2 * Math.PI * 6378137) / 2, py * res - (2 * Math.PI * 6378137) / 2];
  };
  const fy = n - ty - 1;
  const box = [...merc(tx * 256, fy * 256), ...merc((tx + 1) * 256, (fy + 1) * 256)].join(',');
  const url = set.tiles.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty)).replace('{bbox-epsg-3857}', box);
  const w = getWorker();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    w.postMessage({ id, probe: [x - tx, y - ty], url, legend, kind: legend !== undefined ? 'legend' : /conus_[bc]ref/.test(url) ? 'nws' : 'iem' });
  });
}

addProtocol(SCHEME, async ({ url }, abort) => {
  const m = /^dbz:\/\/(nws|iem)\/(\d+)\/(\d+)\/(.+)$/.exec(url);
  if (!m) throw new Error('bad dBZ tile address');
  const [lo, hi] = limits([+m[2], +m[3]]);
  const w = getWorker();
  const id = ++seq;
  const data = await new Promise<ImageBitmap>((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    abort.signal.addEventListener('abort', () => {
      if (!waiting.delete(id)) return;
      w.postMessage({ cancel: id });
      reject(new DOMException('Aborted', 'AbortError'));
    });
    w.postMessage({ id, url: m[4], kind: m[1], lo, hi });
  });
  return { data };
});
