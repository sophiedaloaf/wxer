// Correlation coefficient at the radar's own resolution. The Level III product is cut to
// 1° radials; the raw (Level II) low tilts carry it every 0.5°, with the same 0.25 km
// gates and the same value codes. So a Level III scan is shown first and its picture is
// swapped for the raw sweep's when that has loaded.
//
// Recent scans (about three days) come from the real-time feed, which files each volume
// in pieces of 120 radials with the time each was uploaded: one sweep is 6 of them,
// 0.4–1 MB. Older ones are read from the archived volume, stopping once the sweep is in.

import type { L3Radial } from '../level3/parse.ts';
import { listVolumes, BUCKET, type Level2Loader } from './loader.ts';
import { HDR, ROWS, decodeValue, type RadialPack } from './parse.ts';

const CHUNKS = 'https://unidata-nexrad-level2-chunks.s3.amazonaws.com';
export const FEED_MS = 2.5 * 86400000;
/** split low tilts, which are the ones scanned every 0.5°, end below this */
const MAX_ELEV = 1.65;
/**
 * A lowest-tilt scan's time is its sweep's start, to a few seconds (it's repeated within a
 * volume). The tilts above are stamped with the volume's start instead.
 */
const TOL = 6000;
const isLowest = (elev: number) => elev < 0.7;
const sameTilt = (a: number, b: number) => Math.abs(a - b) < 0.2;
const KEEP = 48;

interface Piece {
  key: string;
  /** uploaded, epoch ms (to the second) */
  at: number;
}

const stampTime = (s: string) => {
  const m = /(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)/.exec(s);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN;
};
async function getText(url: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Level II list failed (${r.status})`);
  return r.text();
}

/**
 * The raw values are noisy gate to gate. The radar's own processing averages five along
 * the beam before making the Level III product (2 each side is the closest match to it).
 */
const SMOOTH = 2;
function smooth(d: Uint8Array, off: number, gates: number, g: number): number {
  const c = d[off + g];
  if (c < 2) return c;
  let sum = 0, n = 0;
  for (let k = Math.max(0, g - SMOOTH); k <= Math.min(gates - 1, g + SMOOTH); k++) {
    const v = d[off + k];
    if (v >= 2) (sum += v), n++;
  }
  return Math.round(sum / n);
}

/** A sweep being put together from records: the first at `elev` from `time` on. */
class Sweep {
  private packs: RadialPack[] = [];
  private num = -1;
  private time: number;
  private elev: number;

  constructor(time: number, elev: number) {
    this.time = time;
    this.elev = elev;
  }

  add(p: RadialPack) {
    if (p.n && p.moments.RHO) this.packs.push(p);
  }
  /** all the way round? (call after the records so far are in) */
  get complete(): boolean {
    const cuts = new Map<number, { start: number; elevs: number[]; span: number }>();
    for (const p of this.packs)
      for (let i = 0; i < p.n; i++) {
        const [e, elev, , span, t] = p.hdr.subarray(i * HDR, i * HDR + 5);
        let c = cuts.get(e);
        if (!c) cuts.set(e, (c = { start: t, elevs: [], span: 0 }));
        c.start = Math.min(c.start, t);
        c.elevs.push(elev);
        c.span += span;
      }
    this.num = -1;
    let first = isLowest(this.elev) ? this.time + TOL : Infinity;
    for (const [e, c] of cuts) {
      // (the antenna is still settling on the tilt in the first radials: go by the middle one)
      const elev = c.elevs.sort((a, b) => a - b)[c.elevs.length >> 1];
      if (c.span > 358 && sameTilt(elev, this.elev) && c.start >= this.time - TOL && c.start < first) (first = c.start), (this.num = e);
    }
    return this.num >= 0;
  }

  /** the sweep in the Level III product's own bins, at 0.5°; null if it isn't finer */
  picture(l3: L3Radial): Uint8Array | null {
    const W = l3.nBins;
    const out = new Uint8Array(ROWS * W);
    const filled = new Uint8Array(ROWS);
    for (const p of this.packs) {
      const m = p.moments.RHO!;
      for (let i = 0; i < p.n; i++) {
        if (p.hdr[i * HDR] !== this.num || !m.gates[i]) continue;
        if (p.hdr[i * HDR + 3] !== 0.5) return null;
        const row = Math.floor((p.hdr[i * HDR + 2] - 0.25) / 0.5 + 0.5 + ROWS) % ROWS;
        // (the first gate's range is to its middle)
        const gk = m.gateKm[i], near = m.firstKm[i] - gk / 2;
        for (let b = 0; b < W; b++) {
          const g = Math.floor(((l3.firstBin + b + 0.5) * l3.gateKm - near) / gk);
          if (g >= 0 && g < m.gates[i]) out[row * W + b] = smooth(m.data, m.offs[i], m.gates[i], g);
        }
        filled[row] = 1;
      }
    }
    // a radial landing a hair off its row leaves a gap: take its neighbour's
    for (let r = 0; r < ROWS; r++) {
      if (filled[r]) continue;
      const nb = [(r + 1) % ROWS, (r + ROWS - 1) % ROWS].find((x) => filled[x]);
      if (nb !== undefined) out.copyWithin(r * W, nb * W, (nb + 1) * W);
    }
    return out;
  }
}

export class SharpCC {
  private cache = new Map<string, L3Radial>();
  /** per site: its volume numbers in the feed (a ring of 999), oldest first */
  private rings = new Map<string, { at: number; nums: Promise<number[]> }>();
  private starts = new Map<string, Promise<number>>();
  private pieces = new Map<string, Promise<Piece[]>>();

  private loader: Level2Loader;

  constructor(loader: Level2Loader) {
    this.loader = loader;
  }

  /** The product with the raw sweep's picture; null when there's nothing sharper. */
  async load(icao: string, l3: L3Radial, time: number, values: Float32Array): Promise<L3Radial | null> {
    if (l3.elevAngle > MAX_ELEV || l3.nRadials >= ROWS) return null;
    // (the raw codes go straight into the product's colours: only if they mean the same)
    if (Math.abs(values[200] - decodeValue('RHO', 200)) > 1e-3) return null;
    const id = `${icao}/${time}/${l3.elevAngle}`;
    const hit = this.cache.get(id);
    if (hit) return hit;
    const sweep = new Sweep(time, l3.elevAngle);
    const got = Date.now() - time < FEED_MS ? await this.fromFeed(icao, time, l3.elevAngle, sweep) : await this.fromArchive(icao, time, sweep);
    const data = got ? sweep.picture(l3) : null;
    if (!data) return null;
    const p: L3Radial = { ...l3, nRadials: ROWS, data };
    this.cache.set(id, p);
    while (this.cache.size > KEEP) this.cache.delete(this.cache.keys().next().value!);
    return p;
  }

  // ---------- the real-time feed ----------

  private start(icao: string, n: number): Promise<number> {
    const id = `${icao}/${n}`;
    let p = this.starts.get(id);
    if (!p) {
      p = getText(`${CHUNKS}/?list-type=2&prefix=${id}/&max-keys=1`).then((x) => stampTime(/<Key>([^<]+)/.exec(x)?.[1] ?? ''));
      p.catch(() => this.starts.delete(id));
      this.starts.set(id, p);
    }
    return p;
  }

  private ring(icao: string): Promise<number[]> {
    const have = this.rings.get(icao);
    if (have && Date.now() - have.at < 60000) return have.nums;
    const nums = (async () => {
      const x = await getText(`${CHUNKS}/?list-type=2&prefix=${icao}/&delimiter=/`);
      const ns = [...x.matchAll(/<Prefix>\w+\/(\d+)\/<\/Prefix>/g)].map((m) => +m[1]).sort((a, b) => a - b);
      // numbers run 1…999 and wrap: the oldest comes after the gap, or, with no gap left,
      // where the start times drop
      let cut = 0, gap = ns.length ? ns[0] + 999 - ns[ns.length - 1] : 0;
      for (let i = 1; i < ns.length; i++) if (ns[i] - ns[i - 1] > gap) (gap = ns[i] - ns[i - 1]), (cut = i);
      if (gap < 10 && ns.length > 1) {
        const t0 = await this.start(icao, ns[0]);
        let lo = 0, hi = ns.length;
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if ((await this.start(icao, ns[mid])) >= t0) lo = mid;
          else hi = mid;
        }
        cut = hi % ns.length;
      }
      return [...ns.slice(cut), ...ns.slice(0, cut)];
    })();
    // (a volume number is reused days later: forget what it was)
    if (have) for (const m of [this.starts, this.pieces]) if (m.size > 600) m.clear();
    this.rings.set(icao, { at: Date.now(), nums });
    nums.catch(() => this.rings.delete(icao));
    return nums;
  }

  private list(icao: string, n: number, time: number): Promise<Piece[]> {
    const id = `${icao}/${n}`;
    const have = this.pieces.get(id);
    if (have) return have;
    const p = getText(`${CHUNKS}/?list-type=2&prefix=${id}/`).then((x) =>
      [...x.matchAll(/<Key>([^<]+)<\/Key><LastModified>([^<]+)</g)].map((m) => ({ key: m[1], at: Date.parse(m[2]) })),
    );
    // a volume still being scanned keeps growing
    if (Date.now() - time > 20 * 60000) this.pieces.set(id, p);
    p.catch(() => this.pieces.delete(id));
    return p;
  }

  private async piece(key: string): Promise<RadialPack> {
    const r = await fetch(`${CHUNKS}/${key}`);
    if (!r.ok) throw new Error(`Level II piece failed (${r.status})`);
    // a 4-byte length, then the record (the volume's first piece, with its header, holds no radials)
    return this.loader.decodeRecord((await r.arrayBuffer()).slice(4));
  }

  private async fromFeed(icao: string, time: number, elev: number, sweep: Sweep): Promise<boolean> {
    const ring = await this.ring(icao);
    // the last volume that starts by then
    let lo = 0, hi = ring.length;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if ((await this.start(icao, ring[mid])) <= time + TOL) lo = mid;
      else hi = mid;
    }
    if (!ring.length) return false;
    const all = (await this.list(icao, ring[lo], time)).filter((p) => !p.key.endsWith('-S')).sort((a, b) => (a.key < b.key ? -1 : 1));
    // pieces are uploaded as they fill, seconds after their first radial
    let i = all.findIndex((p) => p.at > time + 1500);
    if (i < 0) return false;
    // A tilt further up: the low tilts are 6 pieces a sweep, so look at one from the middle
    // of each until it's the one.
    if (!isLowest(elev))
      for (; ; i += 6) {
        if (i + 3 >= all.length) return false;
        const p = await this.piece(all[i + 3].key);
        if (!p.n || p.hdr[3] !== 0.5) return false;
        if (p.moments.RHO && sameTilt(p.hdr[1], elev)) break;
      }
    for (const count of [6, 1, 1, 1]) {
      const next = all.slice(i, i + count);
      i += count;
      for (const p of await Promise.all(next.map((p) => this.piece(p.key)))) sweep.add(p);
      if (sweep.complete) return true;
    }
    return false;
  }

  // ---------- the archive ----------

  private async fromArchive(icao: string, time: number, sweep: Sweep): Promise<boolean> {
    const vol = (await listVolumes(icao, time - 20 * 60000, time + TOL)).pop();
    if (!vol || vol.key.endsWith('.gz')) return false;
    const stop = new AbortController();
    const r = await fetch(`${BUCKET}/${vol.key}`, { signal: stop.signal });
    if (!r.ok || !r.body) return false;
    const reader = r.body.getReader();
    let buf = new Uint8Array(0);
    let first = true;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return sweep.complete;
        const joined = new Uint8Array(buf.length + value.length);
        joined.set(buf);
        joined.set(value, buf.length);
        buf = joined;
        if (first && buf.length < 24) continue;
        let pos = first ? 24 : 0;
        first = false;
        const jobs: Promise<RadialPack>[] = [];
        while (pos + 4 <= buf.length) {
          const n = Math.abs(new DataView(buf.buffer, pos, 4).getInt32(0));
          if (!n) return sweep.complete;
          if (pos + 4 + n > buf.length) break;
          jobs.push(this.loader.decodeRecord(buf.slice(pos + 4, pos + 4 + n).buffer));
          pos += 4 + n;
        }
        buf = buf.slice(pos);
        if (!jobs.length) continue;
        for (const p of await Promise.all(jobs)) sweep.add(p);
        if (sweep.complete) return true;
      }
    } finally {
      stop.abort();
    }
  }
}
