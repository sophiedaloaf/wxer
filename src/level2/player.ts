// Drives the 3D volume through time.
//
// Keeps a few Level II volumes loaded around the display time, prepares the
// selected field for each (worker), estimates storm motion between consecutive
// volumes, and every animation frame decides what the renderer shows:
//
// - smooth motion off: the latest volume at or before the display time
// - smooth motion on, archive: the two volumes bracketing the display time,
//   each advected toward it along the motion field and blended
//   (motion-compensated interpolation); past the last loaded volume, it is
//   extrapolated forward
// - smooth motion on, live: the latest volume extrapolated to the current
//   time, morphing into the next real scan when it arrives
//
// The renderer only re-marches when the picture would visibly change, so in
// real time (where storms move a pixel every few seconds) it costs little.

import type { VolumeLayer, VolumeSource, Slot, VolumeStyle } from '../render/VolumeLayer.ts';
import type { Level2Loader, VolumeKey } from './loader.ts';
import type { Moment, Volume } from './parse.ts';
import type { Composite, MixInput, MixResult, MotionField } from './prep.ts';
import { judge, type Observed, type StormCell } from './storms.ts';
import type { PrepClient } from './prepClient.ts';
import type { PrepRequest } from './prep.worker.ts';

export interface PlayerHooks {
  /** loading progress: null hides the bar */
  progress(frac: number | null, label?: string): void;
  status(text: string): void;
  /** warnings for observed tornadoes in force at a time */
  observed(t: number): Promise<Observed[]>;
  /** the volume with the most weight on screen changed */
  shown(vol: Volume): void;
}

interface Base {
  ref: Uint8Array;
  top: number;
  comp: Composite;
}

interface Entry {
  key: string;
  listTime: number;
  size: number;
  vol?: Volume;
  refTime: number;
  loading?: Promise<void>;
  failed?: string;
  base?: Base;
  basing?: Promise<Base>;
  /** the supercells in it (clouds), and all the whirls they were picked from */
  cells?: StormCell[];
  found?: StormCell[];
  /** when the warnings of its time were last asked for (performance.now), and whether they came */
  asked?: number;
  told?: boolean;
  srcs: Map<string, VolumeSource>;
  /** raw moments were freed; reload before preparing another field */
  compacted?: boolean;
  preparing: Map<string, Promise<void>>;
  used: number;
}

/** Two consecutive scans a→b, extrapolated past b by e (w = 1 + e). */
interface Trend {
  a: Entry;
  b: Entry;
  m: MotionField;
  e: number;
}
/** How far past the latest scan the growth/decay trend is carried (fraction of the a→b change). */
const TREND_MAX = 0.6;
/** Live clouds: when a new scan lands, the trend first relaxes back to the last real scan. */
const TREND_RELAX_MS = 700;

interface SingleCfg {
  e: Entry;
  m: MotionField | null;
  id: string;
}

const MAX_ENTRIES = 4;
const MAX_ENTRIES_PLAYING = 9;
const MAX_DT_MIN = 20;

export class VolumePlayer {
  private layer: VolumeLayer;
  private loader: Level2Loader;
  private prep: PrepClient;
  private hooks: PlayerHooks;

  private site = '';
  private list: VolumeKey[] = [];
  private entries = new Map<string, Entry>();
  private motions = new Map<string, MotionField>();
  private motionPending = new Map<string, Promise<void>>();

  field = 'ref';
  /** cloud base for the mix product (km above ground) */
  baseKm = 1.2;
  /** reflectivity limits clouds are built from (±Infinity: none) */
  dbz: [number, number] = [-Infinity, Infinity];
  smooth = true;
  active = false;
  /** Ultra graphics: clouds also get a finer grid, shown in place of the first whenever the timeline isn't playing */
  private hd = false;
  private hdBusy = false;
  /** how far the storms have carried the clouds' fine detail, km, and until when */
  private carried = { t: NaN, x: 0, y: 0 };
  /** a video is being made: times are asked for one by one (exportAt), not played */
  private exporting = false;
  /** …getting this many scans ready ahead of time */
  private ahead = 2;
  /** …with ray-traced clouds, from finer grids */
  private fine = false;
  /** how far the storms have travelled by the scan last exported from, km */
  private odo: { t: number; x: number; y: number; m: MotionField | null } | null = null;

  // clock
  private target = 0;
  private live = false;
  private playing = false;
  private tweenFrom = 0;
  private tweenStart = 0;
  private tweenMs = 0;
  private instant = true;

  // what is on screen
  private lastSingle: SingleCfg | null = null;
  private morph: { from: SingleCfg; start: number; dur: number; trend: Trend | null } | null = null;
  /** live clouds: growth/decay extrapolation currently shown, and when it started */
  private lastTrend: Trend | null = null;
  private trendAt = 0;
  private pairId = '';
  /** later scan of the pair shown last ('' when the last frame was not a pair) */
  private pairB = '';
  private pairAt = 0;
  private pushed = { id: '', dt0: NaN, dt1: NaN, w: NaN };
  private primaryKey = '';
  private raf = 0;
  private lastStatus = 0;

  /** km per CSS pixel at the current zoom, for deciding when motion is visible */
  kmPerPx = 0.5;
  private lastAnim = 0;

  constructor(layer: VolumeLayer, loader: Level2Loader, prep: PrepClient, hooks: PlayerHooks) {
    this.layer = layer;
    this.loader = loader;
    this.prep = prep;
    this.hooks = hooks;
  }

  get primary(): Volume | undefined {
    return this.entries.get(this.primaryKey)?.vol;
  }

  start() {
    this.active = true;
    this.instant = true;
    cancelAnimationFrame(this.raf);
    const loop = () => {
      this.raf = requestAnimationFrame(loop);
      this.frame();
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    this.active = false;
    cancelAnimationFrame(this.raf);
    this.entries.clear();
    this.motions.clear();
    this.motionPending.clear();
    this.list = [];
    this.site = '';
    this.lastSingle = null;
    this.morph = null;
    this.pairId = '';
    this.primaryKey = '';
    this.pushed = { id: '', dt0: NaN, dt1: NaN, w: NaN };
    this.layer.setSlots([]);
    this.hooks.progress(null);
  }

  setList(site: string, list: VolumeKey[]) {
    if (site !== this.site) {
      this.entries.clear();
      this.motions.clear();
      this.motionPending.clear();
      this.lastSingle = null;
      this.morph = null;
      this.pairId = '';
      this.primaryKey = '';
      this.instant = true;
      this.layer.setSlots([]);
      this.pushed.id = '';
    }
    this.site = site;
    this.list = list;
    this.schedule();
  }

  /** Display time. live: follow the wall clock. tweenMs: glide there (playback). */
  setClock(target: number, opts: { live: boolean; playing: boolean; tweenMs?: number }) {
    const now = performance.now();
    const cur = this.displayTime(now);
    this.live = opts.live;
    this.playing = opts.playing;
    if (opts.tweenMs && opts.playing && Math.abs(target - cur) < 30 * 60000) {
      this.tweenFrom = cur;
      this.tweenStart = now;
      this.tweenMs = opts.tweenMs;
    } else {
      this.tweenMs = 0;
      if (!opts.live && Math.abs(target - this.target) > 1000) this.instant = true;
    }
    this.target = target;
    this.schedule();
  }

  setField(field: string) {
    if (field === this.field) return;
    this.field = field;
    this.instant = true;
    this.lastSingle = null;
    this.morph = null;
    this.pushed.id = '';
    this.schedule();
  }

  setBase(km: number) {
    if (km === this.baseKm) return;
    this.baseKm = km;
    if (this.field === 'mix') {
      this.pushed.id = '';
      this.schedule();
    }
  }

  setDbz(lo: number, hi: number) {
    if (lo === this.dbz[0] && hi === this.dbz[1]) return;
    this.dbz = [lo, hi];
    if (this.field === 'mix') {
      this.pushed.id = '';
      this.schedule();
    }
  }

  setDetail(hd: boolean) {
    if (hd === this.hd) return;
    this.hd = hd;
    if (!hd) for (const e of this.entries.values()) this.dropHd(e);
    this.pushed.id = '';
    this.schedule();
  }

  private dropHd(e: Entry) {
    for (const k of [...e.srcs.keys()]) if (k.endsWith('@hd')) e.srcs.delete(k);
  }

  /** a scan's clouds, the finer ones if they're in */
  private src(e: Entry, fk: string): VolumeSource {
    return (!this.playing && !this.exporting && e.srcs.get(`${fk}@hd`)) || e.srcs.get(fk)!;
  }

  /** One at a time, the wanted scans' finer grids: seconds of work each, so only for a picture that stays. */
  private refine(want: string[]) {
    for (const e of this.entries.values()) if (!want.includes(e.key)) this.dropHd(e);
    if (!this.hd || this.hdBusy || this.playing || this.field !== 'mix') return;
    const fk = this.fieldKey(), key = `${fk}@hd`;
    const e = want.map((k) => this.entries.get(k)).find((e) => e?.vol && e.base && e.srcs.has(fk) && !e.srcs.has(key));
    if (!e) return;
    this.hdBusy = true;
    const how = this.mixHow();
    const site = this.site;
    // (playback lets go of the moments it doesn't show: read them again)
    const raw = e.compacted ? this.loader.load(site, e.key, () => {}) : Promise.resolve(e.vol!);
    let ok = false;
    raw
      .then((v) => this.prep.run<MixResult>(this.mixJob(e, v, e.base!, { ...how, hd: true })))
      .then((res) => {
        ok = true;
        // (only if it's still what's asked for)
        if (site !== this.site || fk !== this.fieldKey() || !this.hd || !this.wanted().includes(e.key)) return;
        const v = e.vol!;
        e.srcs.set(key, { kind: 'cart', lat: v.lat, lon: v.lon, antKm: v.antennaM / 1000, ...res });
        this.pushed.id = '';
      })
      .catch((err: Error) => console.warn('finer clouds', err.message))
      .finally(() => {
        this.hdBusy = false;
        if (ok) this.schedule();
      });
  }

  private mixHow() {
    return { baseKm: this.baseKm, minDbz: this.dbz[0], maxDbz: this.dbz[1], fine: this.fine };
  }

  private mixJob(e: Entry, v: Volume, b: Base, how: Pick<MixInput, 'fine' | 'hd' | 'baseKm' | 'minDbz' | 'maxDbz'>): PrepRequest {
    return {
      op: 'mix',
      input: {
        ref: b.ref,
        refW: v.moments.REF!.width,
        dopW: (v.moments.ZDR ?? v.moments.RHO)?.width ?? 0,
        tilts: v.tilts,
        antKm: v.antennaM / 1000,
        site: { lat: v.lat, lon: v.lon },
        maxRangeKm: v.maxRangeKm,
        time: e.refTime,
        topKm: b.top,
        cells: e.cells,
        ...how,
      },
      zdrRaw: v.moments.ZDR?.data,
      rhoRaw: v.moments.RHO?.data,
    };
  }

  setSmooth(on: boolean) {
    this.smooth = on;
    this.instant = true;
    this.morph = null;
    this.pushed.id = '';
    this.schedule();
  }

  style(s: VolumeStyle) {
    this.layer.setStyle(s);
  }

  // ---------------------------------------------------------------------------

  private fieldKey() {
    return this.field === 'mix' ? `mix@${this.baseKm.toFixed(2)}@${this.dbz}${this.fine ? '@fine' : ''}` : this.field;
  }

  private displayTime(now = performance.now()) {
    if (this.live) return Date.now();
    if (this.tweenMs > 0) {
      const f = Math.min(1, (now - this.tweenStart) / this.tweenMs);
      return this.tweenFrom + (this.target - this.tweenFrom) * f;
    }
    return this.target;
  }

  /** Index in the list of the latest volume starting at or before t. */
  private indexAt(t: number) {
    let i = -1;
    for (let k = 0; k < this.list.length; k++) if (this.list[k].time <= t) i = k;
    return i;
  }

  /** Keys to have ready, most important first. */
  private wanted(): string[] {
    const L = this.list;
    if (!L.length) return [];
    if (this.live) {
      const i = L.length - 1;
      return [L[i], L[i - 1]].filter(Boolean).map((v) => v.key);
    }
    const T = this.displayTime();
    // volumes are named by start time; the scan centre is ~2.5 min later
    let i = this.indexAt(T - 150000 + 90000);
    if (i < 0) i = 0;
    if (!this.smooth) return [L[i].key];
    const out = [L[i], L[i + 1]];
    if (this.playing) {
      // playback: prefetch the next volumes not yet ready, in loop order; over a
      // couple of loops the whole window ends up cached
      const fk = this.fieldKey();
      let added = 0;
      for (let k = 2; k < L.length && added < 3; k++) {
        const v = L[(i + k) % L.length];
        out.push(v);
        if (!this.entries.get(v.key)?.srcs.has(fk)) added++;
      }
    }
    if (!L[i + 1]) out.push(L[i - 1]);
    return out.filter(Boolean).map((v) => v.key);
  }

  private schedule() {
    if (!this.active || !this.site || this.exporting) return;
    const want = this.wanted();
    const now = performance.now();
    for (const k of want) {
      let e = this.entries.get(k);
      if (!e) {
        const v = this.list.find((x) => x.key === k)!;
        e = { key: k, listTime: v.time, size: v.size, refTime: v.time + 150000, srcs: new Map(), preparing: new Map(), used: now };
        this.entries.set(k, e);
      }
      e.used = now;
    }
    // evict the least recently wanted
    // cloud volumes are ~50 MB each: cache fewer of them
    const max = this.playing ? (this.field === 'mix' ? 6 : MAX_ENTRIES_PLAYING) : MAX_ENTRIES;
    if (this.entries.size > max) {
      const keep = new Set([
        ...want,
        this.primaryKey,
        this.lastSingle?.e.key,
        this.morph?.from.e.key,
        this.lastTrend?.a.key,
        this.morph?.trend?.a.key,
      ]);
      // never drop a volume that is still on its way: the download would be wasted
      const busy = (e: Entry) => (e.loading && !e.vol && !e.failed) || e.preparing.size > 0;
      // queued-but-not-started entries cost nothing to recreate: drop those first
      const idle = (e: Entry) => !e.vol && !e.loading;
      for (const e of [...this.entries.values()]) if (this.entries.size > max && idle(e) && e.key !== want[0] && e.key !== want[1]) this.entries.delete(e.key);
      let victims = [...this.entries.values()].filter((e) => !keep.has(e.key) && !busy(e));
      if (this.playing && this.list.length) {
        // looping playback: drop the volume needed furthest in the future (LRU would
        // always drop the one needed next)
        const n = this.list.length;
        const cur = Math.max(0, this.list.findIndex((v) => v.key === want[0]));
        const ahead = (e: Entry) => (this.list.findIndex((v) => v.key === e.key) - cur + n) % n;
        victims.sort((a, b) => ahead(b) - ahead(a));
      } else victims = victims.sort((a, b) => a.used - b.used);
      for (const v of victims) {
        if (this.entries.size <= max) break;
        this.entries.delete(v.key);
        for (const mk of [...this.motions.keys()]) if (mk.includes(v.key)) this.motions.delete(mk);
      }
    }
    // load in priority order, two at a time
    let inflight = [...this.entries.values()].filter((e) => e.loading && !e.vol).length;
    for (const k of want) {
      const e = this.entries.get(k);
      if (!e || e.vol || e.loading || e.failed) continue;
      if (inflight >= 2) break;
      inflight++;
      this.load(e, k === want[0]);
    }
    for (const e of this.entries.values()) if (e.vol) this.prepare(e);
    this.refine(want);
    // motion between consecutive wanted volumes (and the predecessor, for extrapolation)
    const idx = want.map((k) => this.list.findIndex((v) => v.key === k)).filter((i) => i >= 0);
    for (const i of idx) {
      const a = this.list[i - 1]?.key;
      const b = this.list[i]?.key;
      const c = this.list[i + 1]?.key;
      if (this.smooth) {
        if (a && this.entries.get(a)) this.motionFor(a, b);
        if (c && this.entries.get(c)) this.motionFor(b, c);
      }
    }
  }

  private load(e: Entry, primary: boolean) {
    const mb = (e.size / 1e6).toFixed(1);
    const site = this.site;
    e.loading = this.loader
      .load(site, e.key, (phase, frac) => {
        if (!primary) return;
        this.hooks.progress(phase === 'download' ? frac * 0.6 : 0.6 + frac * 0.25, phase === 'download' ? `Downloading ${mb} MB` : 'Decoding volume');
      })
      .then((vol) => {
        if (site !== this.site) return;
        e.vol = vol;
        const tt = vol.tiltTimes.filter((t) => t > 0);
        e.refTime = tt.length ? (tt[0] + tt[tt.length - 1]) / 2 : vol.time + 150000;
        this.schedule();
      })
      .catch((err: Error) => {
        e.failed = err.message;
        if (primary) {
          this.hooks.progress(null);
          this.hooks.status(`Failed: ${err.message}`);
        }
      });
  }

  private ensureBase(e: Entry): Promise<Base> {
    if (e.base) return Promise.resolve(e.base);
    if (!e.basing) {
      const v = e.vol!;
      const m = v.moments.REF!;
      e.basing = this.prep
        .run<Base>({ op: 'base', ref: m.data, W: m.width, tilts: v.tilts, antKm: v.antennaM / 1000, maxRangeKm: v.maxRangeKm })
        .then((b) => (e.base = b));
    }
    return e.basing;
  }

  /** Look for supercells in it, once: whatever goes wrong there, the clouds still come. */
  private async findStorms(e: Entry, v: Volume) {
    const { REF, VEL, RHO } = v.moments;
    if (e.cells) return;
    if (!REF || !VEL) return void (e.found = e.cells = []);
    e.found = await this.prep
      .run<StormCell[]>({
        op: 'storms',
        input: { ref: REF.data, refW: REF.width, vel: VEL.data, velW: VEL.width, nyq: VEL.nyq ?? [], rho: RHO?.data, rhoW: RHO?.width ?? 0, tilts: v.tilts, antKm: v.antennaM / 1000, site: { lat: v.lat, lon: v.lon } },
      })
      .catch((err: Error) => (console.warn('storms', err.message), []));
    e.cells = judge(e.found, [], v);
    // (the clouds don't wait long for the warnings: they can come later. A video does.)
    const asked = this.askObserved(e);
    await (this.exporting ? asked : Promise.race([asked, new Promise((r) => setTimeout(r, 2500))]));
  }

  /** Weigh its whirls against the tornado warnings of the time; live, against those of right now. */
  private async askObserved(e: Entry) {
    if (!e.found?.length || !e.vol) return void (e.told = true);
    e.asked = performance.now();
    const site = { lat: e.vol.lat, lon: e.vol.lon };
    const newest = this.live && e.key === this.list.at(-1)?.key;
    try {
      e.cells = judge(e.found, await this.hooks.observed(newest ? Date.now() : e.refTime), site);
      e.told = true;
      this.pushed.id = '';
    } catch {
      e.told = false; // (asked again in a while, see frame)
    }
  }

  /** the supercells of the scan with the most weight on screen */
  get storms(): { lat: number; lon: number; cells: StormCell[] } | null {
    const e = this.entries.get(this.primaryKey);
    return this.field === 'mix' && e?.vol && e.cells ? { lat: e.vol.lat, lon: e.vol.lon, cells: e.cells } : null;
  }

  private prepare(e: Entry) {
    const fk = this.fieldKey();
    if (e.srcs.has(fk) || e.preparing.has(fk)) return;
    const v = e.vol!;
    if (!v.moments.REF) return;
    const field = this.field;
    const need = field === 'vel' ? 'VEL' : field === 'zdr' ? 'ZDR' : field === 'cc' ? 'RHO' : field === 'mix' ? 'ZDR' : null;
    // (the clouds look for supercells in the winds, once)
    if (e.compacted && ((need && !v.moments[need]) || (field === 'mix' && !e.cells && !v.moments.VEL))) {
      // freed earlier during playback: fetch again
      e.vol = undefined;
      e.loading = undefined;
      e.compacted = false;
      return;
    }
    const how = this.mixHow();
    const isPrimary = () => this.wanted()[0] === e.key;
    const p = Promise.all([this.ensureBase(e), field === 'mix' ? this.findStorms(e, v) : null])
      .then(async ([b]) => {
        const site = { lat: v.lat, lon: v.lon, antKm: v.antennaM / 1000 };
        const R = Math.min(v.maxRangeKm, 460);
        const top = b.top + 1.5;
        if (field === 'mix') {
          if (isPrimary() && !e.srcs.size) this.hooks.progress(0.9, 'Building cloud volume');
          const res = await this.prep.run<MixResult>(this.mixJob(e, v, b, how));
          e.srcs.set(fk, { kind: 'cart', ...site, ...res });
          // clouds built with earlier settings are ~50 MB each: once the current ones are in, let them go
          if (fk === this.fieldKey()) for (const k of [...e.srcs.keys()]) if (k !== fk && k !== `${fk}@hd` && k.startsWith('mix@')) e.srcs.delete(k);
          return;
        }
        const moment: Moment = ({ ref: 'REF', vel: 'VEL', zdr: 'ZDR', cc: 'RHO' } as Record<string, Moment>)[field] ?? 'REF';
        const mm = v.moments[moment] ?? v.moments.REF!;
        const isRef = mm === v.moments.REF;
        if (isPrimary() && !e.srcs.size) this.hooks.progress(0.9, 'Preparing');
        const res = await this.prep.run<{ data: Uint8Array; occ: Uint8Array }>({
          op: 'field',
          m: isRef ? 'REF' : moment,
          data: isRef ? b.ref : mm.data,
          W: mm.width,
          smooth: !isRef && moment !== 'VEL',
          tilts: v.tilts,
          antKm: site.antKm,
          site,
          R,
          top,
        });
        e.srcs.set(fk, {
          kind: 'polar',
          ...site,
          tilts: v.tilts,
          data: isRef ? b.ref : res.data,
          width: mm.width,
          mask: b.ref,
          maskWidth: v.moments.REF!.width,
          occ: res.occ,
          R,
          top,
        });
      })
      .catch((err: Error) => this.hooks.status(`Failed: ${err.message}`))
      .then(() => this.compact(e))
      .finally(() => {
        e.preparing.delete(fk);
        if (isPrimary()) this.hooks.progress(null);
        this.pushed.id = '';
        if (this.active && !this.exporting) this.refine(this.wanted());
      });
    e.preparing.set(fk, p);
  }

  /**
   * While playing, many volumes stay cached: free the raw moments the shown
   * field no longer needs (reflectivity stays for cross-sections). A later
   * switch to another field reloads the volume.
   */
  private compact(e: Entry) {
    if (!this.playing || !e.vol || e.key === this.primaryKey) return;
    const keep = this.field === 'vel' ? 'VEL' : this.field === 'zdr' ? 'ZDR' : this.field === 'cc' ? 'RHO' : null;
    const m = e.vol.moments;
    let dropped = false;
    for (const k of ['VEL', 'ZDR', 'RHO'] as const)
      if (k !== keep && m[k]) {
        delete m[k];
        dropped = true;
      }
    if (dropped) {
      e.compacted = true;
      this.loader.forget(e.key);
    }
  }

  private motionFor(ka: string, kb: string) {
    const mk = `${ka}|${kb}`;
    if (this.motions.has(mk) || this.motionPending.has(mk)) return;
    const a = this.entries.get(ka);
    const b = this.entries.get(kb);
    if (!(a?.vol || a?.base) || !(b?.vol || b?.base)) return;
    const p = Promise.all([this.ensureBase(a), this.ensureBase(b)])
      .then(async ([ba, bb]) => {
        const dtMin = (b.refTime - a.refTime) / 60000;
        if (dtMin <= 0.5 || dtMin > 20) return;
        const m = await this.prep.run<MotionField>({ op: 'motion', a: ba.comp, b: bb.comp, dtMin });
        this.motions.set(mk, m);
        this.pushed.id = '';
      })
      .catch(() => {})
      .finally(() => this.motionPending.delete(mk));
    this.motionPending.set(mk, p);
  }

  private neighbour(e: Entry, d: -1 | 1) {
    const i = this.list.findIndex((v) => v.key === e.key);
    return this.list[i + d]?.key;
  }

  /**
   * Best motion field to move a lone volume with. Projected forward, prefer the motion
   * toward the next scan: it is the one the (e, next) pair will use, so the cloud does
   * not shift when interpolation takes over. Backward (or live), the motion into e.
   */
  private motionOf(e: Entry, forward = false): MotionField | null {
    if (!this.smooth) return null;
    const prev = this.neighbour(e, -1);
    const next = this.neighbour(e, 1);
    const into = prev ? this.motions.get(`${prev}|${e.key}`) : undefined;
    const out = next ? this.motions.get(`${e.key}|${next}`) : undefined;
    return (forward ? out ?? into : into ?? out) ?? null;
  }

  // ---------------------------------------------------------------------------
  // export (src/export): the volumes for any instant, however long they take to get ready

  /** `cpu`: scans to work on ahead of the one being drawn, each on its own processor core */
  beginExport(fine: boolean, cpu = 2) {
    this.ahead = cpu;
    this.prep.resize(Math.max(2, cpu));
    this.exporting = true;
    this.fine = fine && this.field === 'mix';
    this.odo = null;
    // (one more try for scans that failed)
    for (const e of [...this.entries.values()]) if (e.failed) this.entries.delete(e.key);
  }

  endExport() {
    // (their raw data has been let go: the player loads what it wants again)
    for (const [k, e] of this.entries) if (!e.vol || this.fine) this.entries.delete(k);
    // (a fine grid's worker holds on to 300 MB: start afresh)
    if (this.fine) this.prep.resize(0);
    this.prep.resize(2);
    this.exporting = this.fine = false;
    this.lastSingle = null;
    this.morph = null;
    this.pairId = '';
    this.pushed.id = '';
    this.instant = true;
    this.schedule();
  }

  /** What to draw for time T: one scan, or the two either side of it. null: no scan near it. */
  async exportAt(T: number): Promise<{ slots: Slot[]; w: number; drift: [number, number] } | null> {
    const L = this.list;
    const fk = this.fieldKey();
    let ia = Math.max(0, this.indexAt(T - 150000));
    // (the two it takes, side by side; the rest wait until those are in)
    for (let i = ia; i < ia + 2; i++) void this.need(L[i]);
    let A = await this.need(L[ia]);
    while ((!A || A.refTime > T) && ia > 0) A = (await this.need(L[--ia])) ?? A;
    let ib = ia + 1;
    let B = await this.need(L[ib]);
    // (past a scan that couldn't be read, on to the next)
    while (ib < L.length && (!B || B.refTime <= T)) {
      if (B) (A = B), (ia = ib);
      B = await this.need(L[++ib]);
    }
    if (A && A.refTime > T) (B = A), (A = null);
    const near = (e: Entry | null) => !!e && Math.abs(e.refTime - T) < 30 * 60000;
    if (!near(A) && !near(B)) return null;
    // only these stay in memory, and the next few start loading
    const next = L.slice(ib + 1, ib + 1 + this.ahead);
    for (const [k, e] of this.entries) if (e !== A && e !== B && !next.some((v) => v.key === k) && !e.preparing.size) this.entries.delete(k);
    for (const v of next) void this.need(v);

    const pair = A && B && this.smooth;
    let m: MotionField | null = null;
    if (pair) {
      this.motionFor(A!.key, B!.key);
      await this.motionPending.get(`${A!.key}|${B!.key}`);
      m = this.motions.get(`${A!.key}|${B!.key}`) ?? null;
    }
    const one = near(A) ? A! : B!;
    if (!m && this.smooth && one === A) m = this.odo?.m ?? null; // (past the last scan: on as before)

    // the clouds' fine detail rides along at the storms' mean motion
    const t0 = one.refTime;
    const go = (f: MotionField | null, min: number): [number, number] => {
      const d = ((f?.meanKmh ?? 0) / 60) * min, a = ((f?.dirDeg ?? 0) * Math.PI) / 180;
      return [d * Math.sin(a), d * Math.cos(a)];
    };
    const o = this.odo;
    if (!o) this.odo = { t: t0, x: 0, y: 0, m };
    else if (o.t !== t0) {
      const [x, y] = go(o.m, (t0 - o.t) / 60000);
      this.odo = { t: t0, x: o.x + x, y: o.y + y, m };
    }
    const [dx, dy] = go(m, (T - t0) / 60000);
    const drift: [number, number] = [this.odo!.x + dx, this.odo!.y + dy];

    const dt = (e: Entry) => Math.max(-MAX_DT_MIN, Math.min(MAX_DT_MIN, (T - e.refTime) / 60000));
    const slot = (e: Entry): Slot => ({ src: e.srcs.get(fk)!, cells: e.cells, motion: m, dtMin: m ? dt(e) : 0 });
    if (pair && m) return { slots: [slot(A!), slot(B!)], w: (T - A!.refTime) / (B!.refTime - A!.refTime), drift };
    return { slots: [slot(one)], w: 0, drift };
  }

  /** a scan, loaded and prepared (null: there's none, or it can't be read) */
  private async need(v: VolumeKey | undefined): Promise<Entry | null> {
    if (!v) return null;
    const fk = this.fieldKey();
    let e = this.entries.get(v.key);
    if (!e) {
      e = { key: v.key, listTime: v.time, size: v.size, refTime: v.time + 150000, srcs: new Map(), preparing: new Map(), used: performance.now() };
      this.entries.set(v.key, e);
    }
    for (let k = 0; k < 3 && !e.srcs.has(fk); k++) {
      if (!e.vol) {
        if (!e.loading) this.load(e, false);
        await e.loading;
        if (!e.vol) return null;
      }
      this.prepare(e);
      await e.preparing.get(fk);
    }
    if (!e.srcs.has(fk)) return null;
    // Fine grids run to 150 MB a scan, and the raw scan nearly as much: keep only what's
    // still needed (the motion between scans comes from `base`).
    if (this.fine) {
      e.vol = undefined;
      e.loading = undefined;
      this.loader.forget(e.key);
    }
    return e;
  }

  // ---------------------------------------------------------------------------
  // per animation frame

  private frame() {
    if (!this.active || this.exporting) return;
    const now = performance.now();
    const T = this.displayTime(now);
    const fk = this.fieldKey();
    // volumes far from the display time (e.g. right after jumping to another date) are not shown
    const ready = [...this.entries.values()]
      .filter((e) => e.srcs.has(fk) && (this.live || Math.abs(e.refTime - T) < 30 * 60000))
      .sort((a, b) => a.refTime - b.refTime);
    if (!ready.length) {
      // keep whatever is on screen until something is ready, unless it is from another time
      if (this.layer.hasData && !this.live && !this.playing) {
        const shown = this.entries.get(this.primaryKey);
        if (!shown || Math.abs(shown.refTime - T) >= 30 * 60000) {
          this.layer.setSlots([]);
          this.pushed = { id: 'none', dt0: NaN, dt1: NaN, w: NaN };
          this.lastSingle = null;
          this.morph = null;
        }
      }
      return;
    }

    const single = (e: Entry): SingleCfg => {
      const m = this.motionOf(e, !this.live && T > e.refTime);
      // the id names the motion field: switching fields moves the cloud, so it must morph
      const mk = !m ? '-' : m === this.motions.get(`${e.key}|${this.neighbour(e, 1)}`) ? 'f' : 'b';
      return { e, m, id: `${e.key}|${mk}` };
    };
    const dtOf = (e: Entry) => Math.max(-MAX_DT_MIN, Math.min(MAX_DT_MIN, (T - e.refTime) / 60000));

    let slots: Slot[];
    let w = 0;
    let id: string;
    let primary: Entry;

    if (!this.smooth) {
      // latest ready volume starting at or before the display time
      let e = ready[0];
      for (const r of ready) if (r.listTime <= T + 90000) e = r;
      const want = this.wanted()[0];
      const exact = ready.find((r) => r.key === want);
      if (exact) e = exact;
      slots = [{ src: this.src(e, fk), cells: e.cells, motion: null, dtMin: 0 }];
      id = `s|${e.key}|${fk}`;
      primary = e;
      this.morph = null;
      this.lastSingle = null;
    } else {
      let A: Entry | undefined;
      let B: Entry | undefined;
      if (this.live) {
        // hold a new scan back until its motion is known, so it morphs in once, already moving
        const latest = ready[ready.length - 1];
        const moving = [...ready].reverse().find((e) => this.motionOf(e));
        A = !this.motionOf(latest) && moving && this.motionPending.size ? moving : latest;
      }
      else {
        for (const r of ready) if (r.refTime <= T) A = r;
        B = ready.find((r) => r.refTime > T);
      }
      const pairM = A && B ? this.motions.get(`${A.key}|${B.key}`) : undefined;
      if (A && B && pairM && this.neighbour(A, 1) === B.key) {
        // motion-compensated interpolation between consecutive scans
        const pid = `${A.key}|${B.key}`;
        if (pid !== this.pairId) {
          // Ease the blend in only when arriving from something other than the pair just
          // before (a lone projected scan, a morph, a jump). Handing over from (X, A) to
          // (A, B) is already continuous: both show A unmoved at that instant. Ramping
          // there too restarted the ramp at every scan: in playback an interval passes in
          // a fraction of a second, so the weight never got past ~0.15 and the picture
          // stayed on the stretched earlier scan, then snapped to the next one.
          const handoff = this.pairB === A.key;
          this.pairAt = this.lastSingle && !this.instant && !handoff ? now : 0;
          this.pairId = pid;
          this.pairB = B.key;
        }
        const raw = (T - A.refTime) / (B.refTime - A.refTime);
        const ramp = this.pairAt ? Math.min(1, (now - this.pairAt) / 1000) : 1;
        w = raw * ramp;
        slots = [
          { src: this.src(A, fk), cells: A.cells, motion: pairM, dtMin: dtOf(A) },
          { src: this.src(B, fk), cells: B.cells, motion: pairM, dtMin: dtOf(B) },
        ];
        id = `p|${pid}|${fk}`;
        primary = w < 0.5 ? A : B;
        this.morph = null;
        // as single() names it: the pair's motion is A's forward field and B's backward one
        this.lastSingle = w < 0.5 ? { e: A, m: pairM, id: `${A.key}|f` } : { e: B, m: pairM, id: `${B.key}|b` };
      } else {
        this.pairId = '';
        this.pairB = '';
        const cfg = single((A ?? B)!);
        const trendOn = this.live && this.field === 'mix';
        if (this.instant) this.morph = null;
        else if (this.lastSingle && cfg.id !== this.lastSingle.id && this.lastSingle.e.srcs.has(fk))
          // new scan (or newly available motion): morph from what was shown
          this.morph = {
            from: this.lastSingle,
            start: now,
            dur: this.live ? 2600 : 1200,
            trend: trendOn && this.lastTrend?.a.srcs.has(fk) ? this.lastTrend : null,
          };
        this.lastSingle = cfg;
        primary = cfg.e;
        const slotOf = (e: Entry, m: MotionField | null): Slot => ({ src: this.src(e, fk), cells: e.cells, motion: m, dtMin: m ? dtOf(e) : 0 });
        const to = slotOf(cfg.e, cfg.m);
        const mo = this.morph;
        const relax = mo?.trend ? TREND_RELAX_MS : 0;
        if (mo && now - mo.start < mo.dur + relax) {
          const el = now - mo.start;
          if (mo.trend && el < relax) {
            // the forecast growth eases back to the last real scan…
            const p = el / relax;
            const tr = mo.trend;
            w = 1 + tr.e * (1 - p * p * (3 - 2 * p));
            slots = [slotOf(tr.a, tr.m), slotOf(tr.b, tr.m)];
            id = `r|${tr.a.key}|${tr.b.key}|${fk}`;
          } else {
            // …which then morphs into the new one
            const p = (el - relax) / mo.dur;
            w = p * p * (3 - 2 * p);
            slots = [slotOf(mo.from.e, mo.from.m), to];
            id = `m|${mo.from.id}|${cfg.id}|${fk}`;
          }
          this.lastTrend = null;
          this.trendAt = 0;
        } else {
          this.morph = null;
          // Live clouds keep evolving between scans: besides drifting with the storm
          // motion, the change between the last two scans (growth, decay) is carried
          // forward, so the next scan is approached rather than jumped to.
          const prevKey = trendOn && cfg.m ? this.neighbour(cfg.e, -1) : undefined;
          const prev = prevKey ? this.entries.get(prevKey) : undefined;
          const pm = prev ? this.motions.get(`${prev.key}|${cfg.e.key}`) : undefined;
          if (prev && pm && prev.srcs.has(fk) && cfg.e.refTime > prev.refTime) {
            if (!this.trendAt) this.trendAt = now;
            const r = Math.min(1, (now - this.trendAt) / 4000);
            const span = cfg.e.refTime - prev.refTime;
            const d = Math.max(0, (T - cfg.e.refTime) / span);
            const e = TREND_MAX * (1 - Math.exp(-d)) * r * r * (3 - 2 * r);
            slots = [slotOf(prev, pm), slotOf(cfg.e, pm)];
            w = 1 + e;
            id = `t|${prev.key}|${cfg.e.key}|${fk}`;
            this.lastTrend = { a: prev, b: cfg.e, m: pm, e };
          } else {
            slots = [to];
            id = `1|${cfg.id}|${fk}`;
            this.lastTrend = null;
            this.trendAt = 0;
          }
        }
      }
    }
    this.instant = false;

    // push to the renderer only when the change would be visible. Clouds are
    // animated continuously instead (~30 fps): projection drift plus boiling edges,
    // so they always look alive between scans.
    const clouds = this.field === 'mix';
    const animate = clouds && now - this.lastAnim >= 33;
    if (animate) {
      this.lastAnim = now;
      this.layer.setTime(now / 1000);
    }
    if (clouds) {
      // the fine detail rides at the storms' mean motion, without a jump from scan to scan
      const m = slots[0].motion, c = this.carried;
      const km = m && !Number.isNaN(c.t) ? (m.meanKmh / 3600000) * (T - c.t) : 0;
      const a = ((m?.dirDeg ?? 0) * Math.PI) / 180;
      this.carried = { t: T, x: c.x + km * Math.sin(a), y: c.y + km * Math.cos(a) };
      this.layer.carried = [this.carried.x, this.carried.y];
    }
    const maxSpeed = Math.max(0.05, ...slots.map((s) => (s.motion ? s.motion.meanKmh / 60 : 0))) * 1.6; // km/min
    const dtEps = clouds ? (animate ? 0 : Infinity) : (0.3 * this.kmPerPx) / maxSpeed;
    const P = this.pushed;
    const changed =
      id !== P.id ||
      Math.abs(w - P.w) > 0.004 ||
      Math.abs((slots[0]?.dtMin ?? 0) - P.dt0) > dtEps ||
      Math.abs((slots[1]?.dtMin ?? 0) - P.dt1) > dtEps;
    if (changed) {
      this.layer.setSlots(slots, w);
      this.pushed = { id, w, dt0: slots[0]?.dtMin ?? 0, dt1: slots[1]?.dtMin ?? 0 };
    }
    if (primary.key !== this.primaryKey) {
      this.primaryKey = primary.key;
      if (primary.vol) this.hooks.shown(primary.vol);
    }
    if (changed || now - this.lastStatus > 1000) {
      this.lastStatus = now;
      this.hooks.status(this.describe(primary, T, slots));
      // the warnings didn't come, or they've had time to change
      const since = now - (primary.asked ?? now);
      if (clouds && ((primary.told === false && since > 20000) || (this.live && since > 90000 && primary.key === this.list.at(-1)?.key))) void this.askObserved(primary);
    }
  }

  private describe(primary: Entry, T: number, slots: Slot[]) {
    const v = primary.vol!;
    const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16) + 'Z';
    const parts = [`${v.tilts.length} tilts · scan ${hhmm(primary.refTime)}`];
    if (this.smooth) {
      const dt = (T - primary.refTime) / 60000;
      if (slots.length === 2 && this.pairId) parts.push(`interpolated ${hhmm(T)}`);
      else if (Math.abs(dt) >= 0.1 && slots.some((s) => s.motion)) parts.push(`${dt > 0 ? '+' : ''}${dt.toFixed(1)} min projected${this.lastTrend ? ' · evolving' : ''}`);
      const m = slots.find((s) => s.motion)?.motion;
      if (m && m.meanKmh > 2) {
        const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
        parts.push(`moving ${dirs[Math.round(m.dirDeg / 45) % 8]} ${Math.round(m.meanKmh / 1.852)} kt`);
      } else if (!m) parts.push('estimating motion…');
    }
    return parts.join(' · ');
  }
}
