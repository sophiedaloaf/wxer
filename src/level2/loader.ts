// Lists, downloads and decodes NEXRAD Level II volumes from the Unidata
// mirror on AWS (CORS-enabled). Records are decompressed in parallel workers.

import { assembleVolume, type RadialPack, type Volume } from './parse.ts';

const BUCKET = 'https://unidata-nexrad-level2.s3.amazonaws.com';

export interface VolumeKey {
  key: string;
  time: number;
  size: number;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Level II volumes for a site whose start time lies in [start, end]. */
export async function listVolumes(icao: string, start: number, end: number, signal?: AbortSignal): Promise<VolumeKey[]> {
  const days = new Set<string>();
  for (let t = start - 86400000; t <= end + 3600000; t += 3600000) {
    const d = new Date(t);
    days.add(`${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`);
  }
  const out: VolumeKey[] = [];
  await Promise.all(
    [...days].map(async (day) => {
      let token = '';
      for (;;) {
        const url = `${BUCKET}/?list-type=2&prefix=${day}/${icao}/${token ? `&continuation-token=${encodeURIComponent(token)}` : ''}`;
        const res = await fetch(url, { signal });
        if (!res.ok) return;
        const xml = await res.text();
        for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>.*?<Size>(\d+)<\/Size>/gs)) {
          const key = m[1];
          const t = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(_V\d+)?(\.gz)?$/.exec(key);
          if (!t || key.endsWith('_MDM')) continue;
          const time = Date.UTC(+t[1], +t[2] - 1, +t[3], +t[4], +t[5], +t[6]);
          if (time >= start && time <= end) out.push({ key, time, size: +m[2] });
        }
        const next = /<NextContinuationToken>([^<]+)</.exec(xml);
        if (!next) break;
        token = next[1];
      }
    }),
  );
  return out.sort((a, b) => a.time - b.time);
}

export type Progress = (phase: 'download' | 'decode', frac: number) => void;

export class Level2Loader {
  private workers: Worker[] = [];
  private seq = 0;
  private pending = new Map<number, { resolve: (p: RadialPack) => void; reject: (e: Error) => void }>();
  private cache = new Map<string, Promise<Volume>>();
  /** records in flight per worker */
  private busy: number[] = [];

  private pool() {
    if (!this.workers.length) {
      const n = Math.min(6, Math.max(2, (navigator.hardwareConcurrency || 4) - 1));
      for (let i = 0; i < n; i++) {
        const w = new Worker(new URL('./level2.worker.ts', import.meta.url), { type: 'module' });
        w.onmessage = (ev) => {
          const p = this.pending.get(ev.data.id);
          if (!p) return;
          this.pending.delete(ev.data.id);
          if (ev.data.error) p.reject(new Error(ev.data.error));
          else p.resolve(ev.data.pack);
        };
        this.workers.push(w);
        this.busy.push(0);
      }
    }
    return this.workers;
  }

  /** Drop a cached volume (e.g. after its arrays were freed). */
  forget(key: string) {
    this.cache.delete(key);
  }

  load(site: string, key: string, onProgress?: Progress): Promise<Volume> {
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const p = this.fetchAndDecode(site, key, onProgress);
    this.cache.set(key, p);
    p.catch(() => this.cache.delete(key));
    while (this.cache.size > 3) this.cache.delete(this.cache.keys().next().value!);
    return p;
  }

  /** Decode one record on the least busy worker. */
  private decodeRecord(rec: ArrayBuffer): Promise<RadialPack> {
    const workers = this.pool();
    let w = 0;
    for (let i = 1; i < workers.length; i++) if (this.busy[i] < this.busy[w]) w = i;
    this.busy[w]++;
    const id = ++this.seq;
    return new Promise<RadialPack>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      workers[w].postMessage({ id, buf: rec }, [rec]);
    }).finally(() => this.busy[w]--);
  }

  /**
   * Download and decode. Records are bzip2 streams of ~100–200 kB each, so they go to
   * the workers as soon as each one has fully arrived: decompression (~1 s of CPU per
   * volume) overlaps the download instead of starting after it.
   */
  private async fetchAndDecode(site: string, key: string, onProgress?: Progress): Promise<Volume> {
    if (key.endsWith('.gz')) throw new Error('gzip-compressed (pre-2008) volumes are not supported');
    const res = await fetch(`${BUCKET}/${key}`);
    if (!res.ok || !res.body) throw new Error(`Level II download failed (${res.status})`);
    const total = +(res.headers.get('content-length') ?? 0);
    const reader = res.body.getReader();
    let buf = new Uint8Array(total || 1 << 24);
    let got = 0;
    let pos = 24; // next record header (after the volume header)
    let ended = false;
    const jobs: Promise<RadialPack>[] = [];
    let decoded = 0;
    let downloaded = false;
    const report = () => {
      // decode progress counts only once the record count is known
      if (downloaded) onProgress?.('decode', decoded / jobs.length);
    };
    const dispatch = () => {
      while (!ended && pos + 4 <= got) {
        const n = Math.abs(new DataView(buf.buffer, pos, 4).getInt32(0));
        if (!n) {
          ended = true;
          break;
        }
        if (pos + 4 + n > got) break;
        const rec = buf.slice(pos + 4, pos + 4 + n).buffer;
        const job = this.decodeRecord(rec).then((p) => {
          decoded++;
          report();
          return p;
        });
        job.catch(() => {}); // a failure is reported by Promise.all below, not as unhandled
        jobs.push(job);
        pos += 4 + n;
      }
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (got + value.length > buf.length) {
          let cap = buf.length * 2;
          while (cap < got + value.length) cap *= 2;
          const next = new Uint8Array(cap);
          next.set(buf.subarray(0, got));
          buf = next;
        }
        buf.set(value, got);
        got += value.length;
        if (total) onProgress?.('download', got / total);
        dispatch();
      }
    } catch (e) {
      // don't leave records decoding for a volume nobody will see
      await Promise.allSettled(jobs);
      throw e;
    }
    dispatch();
    downloaded = true;
    report();
    const packs = await Promise.all(jobs);
    return assembleVolume(site, packs);
  }
}
