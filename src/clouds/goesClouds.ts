// Real clouds from NOAA's GOES-East and GOES-West (ABI L2 Cloud Cover Layers and Cloud
// Top Height, full disk, hourly), on AWS's NOAA open-data buckets. No key.
//
// The two satellites see the Americas and the oceans either side. Everywhere else
// (Europe, Africa, Asia, Australia, the poles) the low/middle/high cloud cover of NOAA's
// GFS model fills in: its analysis or short forecast for the hour, 0.25°, read by byte
// range from the GFS bucket (three fields, ~2 MB).
//
// The clouds follow the time on screen: live, the latest hour published (a full-disk
// scan lands ~15–20 min after it starts); in an archive or a past scan, the hour then.
import type { CloudRequest, CloudResponse, CloudSat, GfsFields } from './clouds.worker.ts';

export const GRID_W = 2048;
export const GRID_H = 1024;
const HOUR = 3600000;

export interface CloudField {
  /** start of the scans (ms) */
  time: number;
  a: Uint8Array;
  b: Uint8Array;
  sats: number;
}

/** operational GOES-East and GOES-West at a time (the full-disk cloud layers began in 2023) */
function satsAt(t: number): string[] {
  return [t >= Date.UTC(2025, 3, 7, 15) ? 'goes19' : 'goes16', t >= Date.UTC(2023, 0, 4, 18) ? 'goes18' : 'goes17'];
}

function hourPrefix(product: string, t: number) {
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const doy = Math.floor((Date.UTC(y, d.getUTCMonth(), d.getUTCDate()) - Date.UTC(y, 0, 1)) / 86400000) + 1;
  return `ABI-L2-${product}/${y}/${String(doy).padStart(3, '0')}/${String(d.getUTCHours()).padStart(2, '0')}/`;
}

/** "..._s20263531400217_..." → epoch ms */
function startOf(key: string): number {
  const m = /_s(\d{4})(\d{3})(\d{2})(\d{2})(\d{2})/.exec(key);
  if (!m) return NaN;
  return Date.UTC(+m[1], 0, 1) + (+m[2] - 1) * 86400000 + +m[3] * HOUR + +m[4] * 60000 + +m[5] * 1000;
}

async function list(sat: string, prefix: string, signal?: AbortSignal): Promise<string[]> {
  const r = await fetch(`https://noaa-${sat}.s3.amazonaws.com/?list-type=2&prefix=${encodeURIComponent(prefix)}`, { signal });
  if (!r.ok) return [];
  return [...(await r.text()).matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
}

/** the latest CCLF scan at or before t (this hour or the one before), with its ACHAF */
async function findSat(sat: string, t: number, signal?: AbortSignal): Promise<{ s: CloudSat; time: number } | null> {
  for (const h of [t, t - HOUR, t - 2 * HOUR]) {
    const keys = (await list(sat, hourPrefix('CCLF', h), signal)).filter((k) => startOf(k) <= t);
    if (!keys.length) continue;
    const key = keys[keys.length - 1];
    const time = startOf(key);
    // the cloud-top scan that started with it (ACHAF runs every 10 minutes)
    const hts = await list(sat, hourPrefix('ACHAF', time), signal);
    const ht = hts.find((k) => Math.abs(startOf(k) - time) < 120000);
    const base = `https://noaa-${sat}.s3.amazonaws.com/`;
    return { s: { ccl: base + key, ht: ht ? base + ht : undefined }, time };
  }
  return null;
}

const GFS = 'https://noaa-gfs-bdp-pds.s3.amazonaws.com/';
const GFS_FIELDS = ['LCDC:low cloud layer', 'MCDC:middle cloud layer', 'HCDC:high cloud layer'];

/**
 * The GFS cloud cover for time t: the newest cycle (00/06/12/18Z) published by then, at the
 * forecast hour nearest t. A cycle's files appear ~3.5–5 h after it starts.
 */
async function findGfs(t: number, signal?: AbortSignal): Promise<GfsFields | null> {
  const c0 = Math.floor(t / (6 * HOUR)) * 6 * HOUR;
  for (let k = 0; k < 4; k++) {
    const c = c0 - k * 6 * HOUR;
    const fh = Math.round((t - c) / HOUR);
    const d = new Date(c);
    const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
    const cc = String(d.getUTCHours()).padStart(2, '0');
    const url = `${GFS}gfs.${ymd}/${cc}/atmos/gfs.t${cc}z.pgrb2.0p25.f${String(fh).padStart(3, '0')}`;
    const r = await fetch(url + '.idx', { signal });
    if (!r.ok) continue;
    const lines = (await r.text()).split('\n').filter(Boolean);
    const ranges: [number, number][] = [];
    for (const f of GFS_FIELDS) {
      const i = lines.findIndex((l) => l.includes(':' + f + ':'));
      if (i < 0 || i + 1 >= lines.length) break;
      ranges.push([+lines[i].split(':')[1], +lines[i + 1].split(':')[1] - 1]);
    }
    if (ranges.length === GFS_FIELDS.length) return { url, ranges, time: c + fh * HOUR };
  }
  return null;
}

export class GoesClouds {
  field: CloudField | null = null;
  status = '';
  /** what the field was made from: "GOES + GFS", … */
  source = '';
  private fieldKey = '';
  onField: ((f: CloudField) => void) | null = null;
  private worker: Worker | null = null;
  private seq = 0;
  private want = NaN; // the hour asked for
  private loadedHour = NaN;
  private busy = false;
  private timer = 0;
  private lastCheck = 0;
  private ctrl: AbortController | null = null;

  /**
   * Keep the clouds for the time on screen. Cheap to call often: it acts when the hour
   * changes (debounced, so scrubbing the timeline doesn't fetch every hour passed) and,
   * live, rechecks every 10 minutes for a newer hour.
   */
  update(time: number, live: boolean) {
    const hour = Math.floor(time / HOUR) * HOUR;
    const now = Date.now();
    // live, until this hour's scan is in (it lands ~20 min after the hour), look again
    const recheck = live && hour > this.loadedHour && now - this.lastCheck > 300000 && !this.busy;
    if (hour === this.want && !recheck) return;
    this.want = hour;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.load(time), this.field ? 900 : 0);
  }

  private async load(time: number) {
    if (this.busy) {
      // one at a time: come back when the current load is done
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.load(time), 1500);
      return;
    }
    this.busy = true;
    this.lastCheck = Date.now();
    this.ctrl?.abort();
    const ctrl = (this.ctrl = new AbortController());
    try {
      if (!this.field) this.status = 'loading';
      const [found, gfs] = await Promise.all([
        Promise.all(satsAt(time).map((s) => findSat(s, time, ctrl.signal).catch(() => null))).then((l) =>
          l.filter((x): x is { s: CloudSat; time: number } => !!x),
        ),
        findGfs(time, ctrl.signal).catch(() => null),
      ]);
      if (!found.length && !gfs) {
        this.status = this.field ? this.status : 'no data';
        return;
      }
      const ftime = found.length ? Math.max(...found.map((f) => f.time)) : gfs!.time;
      const key = `${ftime}|${gfs?.url ?? ''}`;
      if (this.field && this.fieldKey === key) {
        this.loadedHour = Math.floor(ftime / HOUR) * HOUR;
        return; // already showing that scan
      }
      this.worker ??= new Worker(new URL('./clouds.worker.ts', import.meta.url), { type: 'module' });
      const id = ++this.seq;
      const res = await new Promise<CloudResponse>((resolve) => {
        const w = this.worker!;
        w.onmessage = (e: MessageEvent<CloudResponse>) => {
          if (e.data.id === id) resolve(e.data);
        };
        w.postMessage({ id, sats: found.map((f) => f.s), gfs: gfs ?? undefined, w: GRID_W, h: GRID_H } satisfies CloudRequest);
      });
      if (!res.a || !res.b) throw new Error(res.error ?? 'cloud decode failed');
      this.field = { time: ftime, a: res.a, b: res.b, sats: res.used ?? found.length };
      this.fieldKey = key;
      this.loadedHour = Math.floor(ftime / HOUR) * HOUR;
      const d = new Date(ftime);
      this.status = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}Z`;
      this.source = [res.used ? 'GOES' : '', res.gfs ? 'GFS' : ''].filter(Boolean).join(' + ');
      this.onField?.(this.field);
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') {
        console.warn('GOES clouds', e);
        if (!this.field) this.status = 'unavailable';
      }
    } finally {
      this.busy = false;
    }
  }
}
