// GOES Geostationary Lightning Mapper (GLM) flashes from NOAA's open data on AWS.
// Files of 20 s each, listed per hour, parsed in a worker. No API key.
import type { GlmFlashes, GlmRequest, GlmResponse } from './glm.worker.ts';

export interface Flash {
  t0: number;
  t1: number;
  lat: number;
  lon: number;
  energy: number;
  area: number;
  /** stable per flash (file key + id), for seeded randomness */
  seed: number;
}

type Bbox = [number, number, number, number];

const FILE_MS = 20000;

/** Satellite whose GLM covers a longitude at a time (operational East/West). */
export function satellitesFor(time: number, west: number, east: number): { sat: string; lonMin: number; lonMax: number }[] {
  const eastSat = time >= Date.UTC(2025, 3, 7, 15) ? 'goes19' : 'goes16';
  const westSat = time >= Date.UTC(2023, 0, 4, 18) ? 'goes18' : time >= Date.UTC(2019, 1, 12) ? 'goes17' : null;
  const split = -110;
  const out: { sat: string; lonMin: number; lonMax: number }[] = [];
  if (east > split || !westSat) out.push({ sat: eastSat, lonMin: westSat ? split : -180, lonMax: 180 });
  if (westSat && west <= split) out.push({ sat: westSat, lonMin: -180, lonMax: split });
  return out;
}

function hourPrefix(t: number) {
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const doy = Math.floor((Date.UTC(y, d.getUTCMonth(), d.getUTCDate()) - Date.UTC(y, 0, 1)) / 86400000) + 1;
  return `GLM-L2-LCFA/${y}/${String(doy).padStart(3, '0')}/${String(d.getUTCHours()).padStart(2, '0')}/`;
}

/** Start time from "..._s20241280230000_e..." (year, day of year, h m s, tenths). */
// query() runs every animation frame over every cached file: parse each key once
const starts = new Map<string, number>();
function keyStart(key: string) {
  let t = starts.get(key);
  if (t !== undefined) return t;
  const m = /_s(\d{4})(\d{3})(\d{2})(\d{2})(\d{2})(\d)/.exec(key);
  t = m ? Date.UTC(+m[1], 0, 1) + (+m[2] - 1) * 86400000 + +m[3] * 3600000 + +m[4] * 60000 + +m[5] * 1000 + +m[6] * 100 : NaN;
  if (starts.size > 8000) starts.clear();
  starts.set(key, t);
  return t;
}

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export class GlmStore {
  private listings = new Map<string, { keys: { key: string; start: number }[]; at: number }>();
  private listing = new Map<string, Promise<void>>();
  private files = new Map<string, Flash[]>(); // key|bbox → flashes
  private loading = new Map<string, Promise<void>>();
  private failed = new Set<string>();
  private worker: Worker | null = null;
  private seq = 0;
  private waiting = new Map<number, (r: GlmResponse) => void>();
  private active = 0;
  private queue: (() => void)[] = [];
  /** called when new flashes arrive */
  onData: () => void = () => {};

  private parse(buf: ArrayBuffer, bbox: Bbox, start: number): Promise<GlmResponse> {
    if (!this.worker) {
      this.worker = new Worker(new URL('./glm.worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e: MessageEvent<GlmResponse>) => {
        this.waiting.get(e.data.id)?.(e.data);
        this.waiting.delete(e.data.id);
      };
    }
    const id = ++this.seq;
    return new Promise((res) => {
      this.waiting.set(id, res);
      this.worker!.postMessage({ id, buf, bbox, start } satisfies GlmRequest, [buf]);
    });
  }

  /** at most 4 downloads at a time */
  private slot<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise((res, rej) => {
      const go = () => {
        this.active++;
        fn()
          .then(res, rej)
          .finally(() => {
            this.active--;
            this.queue.shift()?.();
          });
      };
      if (this.active < 4) go();
      else this.queue.push(go);
    });
  }

  private async list(sat: string, prefix: string, live: boolean) {
    const id = `${sat}/${prefix}`;
    const have = this.listings.get(id);
    // the current hour keeps growing: re-list it now and then
    if (have && (!live || Date.now() - have.at < 20000)) return;
    let p = this.listing.get(id);
    if (!p) {
      p = (async () => {
        const keys: { key: string; start: number }[] = [];
        let token = '';
        for (let page = 0; page < 3; page++) {
          const url = `https://noaa-${sat}.s3.amazonaws.com/?list-type=2&prefix=${encodeURIComponent(prefix)}${token ? `&continuation-token=${encodeURIComponent(token)}` : ''}`;
          const xml = await (await fetch(url)).text();
          for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push({ key: m[1], start: keyStart(m[1]) });
          const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml);
          if (!next) break;
          token = next[1];
        }
        this.listings.set(id, { keys, at: Date.now() });
      })().finally(() => this.listing.delete(id));
      this.listing.set(id, p);
    }
    await p;
  }

  /** Latest time covered by the files listed (for the live delay). */
  latestEnd(time: number, west: number, east: number): number {
    let t = 0;
    for (const { sat } of satellitesFor(time, west, east)) {
      for (const h of [time, time - 3600000]) {
        const l = this.listings.get(`${sat}/${hourPrefix(h)}`);
        if (l?.keys.length) t = Math.max(t, ...l.keys.map((k) => k.start + FILE_MS));
      }
    }
    return t;
  }

  /**
   * Make sure files covering [t0, t1] inside bbox are loaded (fire-and-forget;
   * onData fires as they arrive). Returns true when everything is in.
   */
  ensure(t0: number, t1: number, bbox: Bbox, live: boolean): boolean {
    let complete = true;
    for (const s of satellitesFor(t1, bbox[0], bbox[2])) {
      const sb: Bbox = [Math.max(bbox[0], s.lonMin), bbox[1], Math.min(bbox[2], s.lonMax), bbox[3]];
      for (let h = Math.floor(t0 / 3600000) * 3600000; h <= t1; h += 3600000) {
        const prefix = hourPrefix(h);
        const id = `${s.sat}/${prefix}`;
        const l = this.listings.get(id);
        const isLive = live && t1 - h < 3600000;
        if (!l || (isLive && Date.now() - l.at > 20000)) {
          complete = false;
          this.list(s.sat, prefix, isLive).then(() => this.onData(), () => {});
          if (!l) continue;
        }
        for (const k of l.keys) {
          if (k.start + FILE_MS < t0 || k.start > t1) continue;
          const fk = `${k.key}|${sb.join(',')}`;
          if (this.files.has(fk) || this.failed.has(fk)) continue;
          complete = false;
          if (this.loading.has(fk)) continue;
          const p = this.slot(async () => {
            const buf = await (await fetch(`https://noaa-${s.sat}.s3.amazonaws.com/${k.key}`)).arrayBuffer();
            const r = await this.parse(buf, sb, k.start);
            if (!r.flashes) throw new Error(r.error);
            this.files.set(fk, toFlashes(r.flashes, k.key));
            this.trim();
            this.onData();
          })
            .catch(() => {
              this.failed.add(fk);
            })
            .finally(() => this.loading.delete(fk));
          this.loading.set(fk, p);
        }
      }
    }
    return complete;
  }

  /** Flashes starting in [t0, t1] inside bbox, sorted by time. */
  query(t0: number, t1: number, bbox: Bbox): Flash[] {
    const out: Flash[] = [];
    for (const [fk, list] of this.files) {
      const start = keyStart(fk);
      if (start + FILE_MS < t0 - 2000 || start > t1) continue;
      for (const f of list)
        if (f.t0 >= t0 && f.t0 <= t1 && f.lon >= bbox[0] && f.lon <= bbox[2] && f.lat >= bbox[1] && f.lat <= bbox[3]) out.push(f);
    }
    return out.sort((a, b) => a.t0 - b.t0);
  }

  /** keep the cache bounded (oldest files first) */
  private trim() {
    if (this.files.size <= 400) return;
    const keys = [...this.files.keys()].sort((a, b) => keyStart(a) - keyStart(b));
    for (const k of keys.slice(0, this.files.size - 400)) this.files.delete(k);
  }
}

function toFlashes(r: GlmFlashes, key: string): Flash[] {
  const out: Flash[] = [];
  const base = hash(key);
  for (let i = 0; i < r.lat.length; i++)
    out.push({
      t0: r.t0[i],
      t1: r.t1[i],
      lat: r.lat[i],
      lon: r.lon[i],
      energy: r.energy[i],
      area: r.area[i],
      seed: (base ^ Math.imul(r.id[i] + 1, 2654435761)) >>> 0,
    });
  return out;
}
