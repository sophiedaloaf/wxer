// Sea state for the ocean shader: Open-Meteo marine (waves) and forecast (wind) data,
// keyless, CORS-enabled. Each request costs one unit per location against a free
// budget (600 a minute, ~10k a day), so points are fetched in fixed blocks of a
// global lattice, one UTC day (24 hourly values) at a time, and kept in Cache Storage:
// panning back, reloading or replaying a day costs nothing.

export const BLOCK = 4; // points per block side (16 locations a request)
/** location-units a minute we allow ourselves (the free limit is 600) */
const MINUTE_BUDGET = 480;

export interface SeaGrid {
  /** lon/lat of the first and last point centres */
  lon0: number;
  lat0: number;
  lon1: number;
  lat1: number;
  w: number;
  h: number;
  /** per point: swell height (m), swell propagation (east, north unit), swell period (s) */
  a: Float32Array;
  /** per point: wind-sea height (m), wind toward (east, north m/s), wind-sea period (s) */
  b: Float32Array;
  /** mean significant wave height over the points that had data (m), for the UI */
  meanHs: number;
  /** fraction of the blocks in view that have loaded */
  complete: number;
}

interface Block {
  /** [point][hour][swH, swDir, swT, wwH, wwT, U, windDir, Hs] (NaN = no data) */
  v: Float32Array;
}

const VARS = 8;
const DAY = 86400000;
const CACHE = 'wxer-marine-v1';

/**
 * Lattice spacing (deg) for a zoom: finer as you zoom in (the wave model is ~0.1–0.25°).
 * Zoomed out, waves are far below a pixel and only steer roughness and foam, so a
 * coarse lattice is plenty, and keeps a national view to a few hundred locations.
 */
export function spacingFor(zoom: number): number {
  return zoom < 4.5 ? 8 : zoom < 6 ? 4 : zoom < 7.5 ? 2 : zoom < 9 ? 1 : zoom < 10.5 ? 0.5 : 0.25;
}

const dayStr = (t: number) => new Date(Math.floor(t / DAY) * DAY).toISOString().slice(0, 10);

function windUrl(day: string): string {
  const age = (Date.now() - Date.parse(day)) / DAY;
  if (age < 60) return 'https://api.open-meteo.com/v1/forecast';
  if (day >= '2022-01-01') return 'https://historical-forecast-api.open-meteo.com/v1/forecast';
  return 'https://archive-api.open-meteo.com/v1/archive';
}

export class MarineStore {
  private blocks = new Map<string, Block | 'loading' | 'failed'>();
  private queue: { key: string; s: number; bx: number; by: number; day: string }[] = [];
  private active = 0;
  private backoffUntil = 0;
  /** [time, cost] of recent requests, to stay under the per-minute limit */
  private spent: [number, number][] = [];
  /** Wait until a network request of this cost fits the per-minute budget (cache hits don't call this). */
  private gate = async (cost: number) => {
    for (;;) {
      const now = Date.now();
      this.spent = this.spent.filter(([t]) => now - t < 60000);
      const used = this.spent.reduce((a, [, c]) => a + c, 0);
      let wait = this.backoffUntil - now;
      if (used + cost > MINUTE_BUDGET && this.spent.length) wait = Math.max(wait, this.spent[0][0] + 60000 - now);
      if (wait <= 0) {
        this.spent.push([now, cost]);
        return;
      }
      await new Promise((r) => setTimeout(r, wait + 50));
    }
  };
  /** called when a block arrives */
  onData: () => void = () => {};

  private key(s: number, bx: number, by: number, day: string) {
    return `${s}|${bx}|${by}|${day}`;
  }

  /** Request the blocks that cover these block indices for the day of time t. */
  ensure(s: number, cells: Iterable<[number, number]>, t: number) {
    const day = dayStr(t);
    const wanted = new Set<string>();
    for (const [bx, by] of cells) {
      const key = this.key(s, bx, by, day);
      wanted.add(key);
      if (this.blocks.has(key)) continue;
      this.blocks.set(key, 'loading');
      this.queue.push({ key, s, bx, by, day });
    }
    // blocks still queued for a view since left are not worth the budget
    this.queue = this.queue.filter((j) => {
      if (wanted.has(j.key)) return true;
      this.blocks.delete(j.key);
      return false;
    });
    this.pump();
  }

  private pump() {
    while (this.active < 2 && this.queue.length) {
      const job = this.queue.shift()!;
      this.active++;
      this.load(job.s, job.bx, job.by, job.day)
        .then((b) => {
          this.blocks.set(job.key, b);
          this.onData();
        })
        .catch((e: unknown) => {
          if (e instanceof RateLimited) {
            // put it back and pause; everything else waits too
            this.backoffUntil = Date.now() + 65000;
            this.blocks.set(job.key, 'loading');
            this.queue.unshift(job);
          } else this.blocks.set(job.key, 'failed');
        })
        .finally(() => {
          this.active--;
          this.pump();
        });
    }
  }

  private async load(s: number, bx: number, by: number, day: string): Promise<Block> {
    const lats: string[] = [];
    const lons: string[] = [];
    for (let j = 0; j < BLOCK; j++)
      for (let i = 0; i < BLOCK; i++) {
        lats.push(((by * BLOCK + j) * s).toFixed(3));
        lons.push(((bx * BLOCK + i) * s).toFixed(3));
      }
    const loc = `latitude=${lats.join(',')}&longitude=${lons.join(',')}&start_date=${day}&end_date=${day}&timezone=GMT`;
    const marine = `https://marine-api.open-meteo.com/v1/marine?${loc}&hourly=wave_height,swell_wave_height,swell_wave_direction,swell_wave_period,wind_wave_height,wind_wave_period`;
    const wind = `${windUrl(day)}?${loc}&hourly=wind_speed_10m,wind_direction_10m&wind_speed_unit=ms`;
    // today's (and yesterday's) values still change: re-fetch them after 3 hours
    const maxAge = Date.now() - Date.parse(day) < 2 * DAY ? 3 * 3600000 : Infinity;
    const gate = () => this.gate(BLOCK * BLOCK);
    const [m, w] = await Promise.all([cachedJson(marine, maxAge, gate), cachedJson(wind, maxAge, gate)]);
    const n = BLOCK * BLOCK;
    const v = new Float32Array(n * 24 * VARS).fill(NaN);
    const arr = (x: unknown) => (Array.isArray(x) ? x : [x]) as { hourly?: Record<string, (number | null)[]> }[];
    const ms = arr(m);
    const ws = arr(w);
    const num = (a: (number | null)[] | undefined, h: number) => {
      const x = a?.[h];
      return x == null ? NaN : x;
    };
    for (let p = 0; p < n; p++) {
      const mh = ms[p]?.hourly;
      const wh = ws[p]?.hourly;
      for (let h = 0; h < 24; h++) {
        const o = (p * 24 + h) * VARS;
        v[o] = num(mh?.swell_wave_height, h);
        v[o + 1] = num(mh?.swell_wave_direction, h);
        v[o + 2] = num(mh?.swell_wave_period, h);
        v[o + 3] = num(mh?.wind_wave_height, h);
        v[o + 4] = num(mh?.wind_wave_period, h);
        v[o + 5] = num(wh?.wind_speed_10m, h);
        v[o + 6] = num(wh?.wind_direction_10m, h);
        v[o + 7] = num(mh?.wave_height, h);
      }
    }
    return { v };
  }

  /**
   * The sea state at time t on the lattice of spacing s covering [lon0, lat0]–[lon1, lat1]
   * (block-aligned), from whatever has loaded. Gaps (land, missing blocks) are filled
   * from the nearest points that have data, so coasts get their offshore values.
   */
  grid(s: number, bx0: number, by0: number, bx1: number, by1: number, t: number): SeaGrid | null {
    const day = dayStr(t);
    const fh = Math.min(23, Math.max(0, (t - Date.parse(day)) / 3600000));
    const h0 = Math.floor(fh);
    const h1 = Math.min(23, h0 + 1);
    const f = fh - h0;
    const w = (bx1 - bx0 + 1) * BLOCK;
    const h = (by1 - by0 + 1) * BLOCK;
    const a = new Float32Array(w * h * 4).fill(NaN);
    const b = new Float32Array(w * h * 4).fill(NaN);
    let have = 0;
    let total = 0;
    let hsSum = 0;
    let hsN = 0;
    const DEG = Math.PI / 180;
    for (let by = by0; by <= by1; by++)
      for (let bx = bx0; bx <= bx1; bx++) {
        total++;
        const blk = this.blocks.get(this.key(s, bx, by, day));
        if (!blk || typeof blk === 'string') continue;
        have++;
        for (let j = 0; j < BLOCK; j++)
          for (let i = 0; i < BLOCK; i++) {
            const p = j * BLOCK + i;
            const val = (k: number) => {
              const x0 = blk.v[(p * 24 + h0) * VARS + k];
              const x1 = blk.v[(p * 24 + h1) * VARS + k];
              return Number.isNaN(x1) ? x0 : Number.isNaN(x0) ? x1 : x0 + (x1 - x0) * f;
            };
            const gx = (bx - bx0) * BLOCK + i;
            const gy = (by - by0) * BLOCK + j;
            const o = (gy * w + gx) * 4;
            const swH = val(0);
            if (!Number.isNaN(swH)) {
              // directions are where waves/wind come FROM; the shader wants where they go
              const sd = (val(1) + 180) * DEG;
              a[o] = swH;
              a[o + 1] = Math.sin(sd);
              a[o + 2] = Math.cos(sd);
              a[o + 3] = val(2);
              const hs = val(7);
              if (!Number.isNaN(hs)) {
                hsSum += hs;
                hsN++;
              }
            }
            const U = val(5);
            if (!Number.isNaN(U)) {
              const wd = (val(6) + 180) * DEG;
              b[o] = val(3);
              b[o + 1] = U * Math.sin(wd);
              b[o + 2] = U * Math.cos(wd);
              b[o + 3] = val(4);
            }
          }
      }
    if (!have) return null;
    fillGaps(a, w, h);
    fillGaps(b, w, h);
    return {
      lon0: bx0 * BLOCK * s,
      lat0: by0 * BLOCK * s,
      lon1: (bx1 * BLOCK + BLOCK - 1) * s,
      lat1: (by1 * BLOCK + BLOCK - 1) * s,
      w,
      h,
      a,
      b,
      meanHs: hsN ? hsSum / hsN : NaN,
      complete: have / total,
    };
  }
}

class RateLimited extends Error {}

async function cachedJson(url: string, maxAge: number, gate: () => Promise<void>): Promise<unknown> {
  let cache: Cache | null = null;
  try {
    cache = await caches.open(CACHE);
    const hit = await cache.match(url);
    if (hit) {
      const at = Number(hit.headers.get('x-fetched') ?? 0);
      if (Date.now() - at < maxAge) return hit.json();
    }
  } catch {
    cache = null; // no Cache Storage (e.g. insecure context): just fetch
  }
  await gate();
  const res = await fetch(url);
  if (res.status === 429) throw new RateLimited();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (cache)
    await cache
      .put(url, new Response(text, { headers: { 'content-type': 'application/json', 'x-fetched': String(Date.now()) } }))
      .catch(() => {});
  return JSON.parse(text);
}

/**
 * Fill NaN values of a 4-channel grid, each channel on its own (wind exists over land
 * where waves don't), outward from the data by repeated 3×3 averaging of known cells;
 * a channel with no data at all becomes 0 (the shader's calm default).
 */
function fillGaps(g: Float32Array, w: number, h: number) {
  const n = w * h;
  const known = new Uint8Array(n);
  for (let k = 0; k < 4; k++) {
    let missing = 0;
    for (let c = 0; c < n; c++) {
      known[c] = Number.isNaN(g[c * 4 + k]) ? 0 : 1;
      if (!known[c]) missing++;
    }
    if (missing === n) {
      for (let c = 0; c < n; c++) g[c * 4 + k] = 0;
      continue;
    }
    const add: number[] = [];
    while (missing) {
      add.length = 0;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const c = y * w + x;
          if (known[c]) continue;
          let sum = 0;
          let cnt = 0;
          for (let dy = -1; dy <= 1; dy++)
            for (let dx = -1; dx <= 1; dx++) {
              const xx = x + dx;
              const yy = y + dy;
              if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
              const q = yy * w + xx;
              if (!known[q]) continue;
              sum += g[q * 4 + k];
              cnt++;
            }
          if (cnt) add.push(c, sum / cnt);
        }
      for (let i = 0; i < add.length; i += 2) {
        g[add[i] * 4 + k] = add[i + 1];
        known[add[i]] = 1;
        missing--;
      }
    }
  }
}
