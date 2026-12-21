// Lightning on the map and in the cloud volume.
//
// Data: GOES GLM flashes (total lightning: in-cloud and cloud-to-ground alike,
// ~8 km footprint). A lightning clock decides which flashes are "happening now":
//   live            the present, minus the satellite data delay (~1 min)
//   archive paused  the minute before the timeline position, looping
//   archive playing the timeline position itself
// 2D: strikes of the last 5 minutes as dots that cool from white to red, and a
// burst where a flash is happening. Cloud volume: each active flash lights the
// cloud from inside with a multi-stroke flicker; some reach the ground as a
// branching channel (GLM cannot tell cloud-to-ground apart; about a third of
// flashes under a rain shaft are drawn that way).
import type * as maplibregl from 'maplibre-gl';
import { GlmStore, type Flash } from './glm.ts';
import type { VolumeLayer, CartSource } from '../render/VolumeLayer.ts';
import { mercK, mercX, mercY } from '../level2/prep.ts';

type Bbox = [number, number, number, number];

export interface LightningContext {
  on: boolean;
  live: boolean;
  playing: boolean;
  /** display time (timeline position) */
  T: number;
  bbox: Bbox;
  /** cloud volume shown: light it up */
  clouds: boolean;
  /** cloud base, km above the radar */
  baseKm: number;
}

const WINDOW = 5 * 60000;
const LOOP = 60000;
const FRESH = 1200; // ms a strike stays a "burst" on the 2D map

interface Placed {
  ok: boolean;
  x: number;
  y: number;
  z: number;
  r: number;
  strokes: number[];
  dur: number;
  power: number;
  bolt: Float32Array | null; // segments: x0 y0 z0 x1 y1 z1 brightness
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const empty = (): GeoJSON.FeatureCollection => ({ type: 'FeatureCollection', features: [] });

export class Lightning {
  readonly store = new GlmStore();
  private ctx: LightningContext | null = null;
  private lag = 75000;
  private dirty = true;
  private lastDots = 0;
  private lastFresh = 0;
  private lastEnsure = 0;
  private freshShown = false;
  private placed = new Map<number, Placed>();
  private placedFor: unknown = null;
  private raf = 0;
  /** flashes happening now (brightness by return strokes), e.g. for reflections in the sea */
  onFlashes: (list: { lat: number; lon: number; I: number }[]) => void = () => {};
  /** flashes in the 5-minute window, for the UI */
  onCount: (n: number) => void = () => {};
  private count = -1;

  constructor(
    private map: maplibregl.Map,
    private layer: VolumeLayer,
  ) {
    this.store.onData = () => (this.dirty = true);
  }

  /** (Re)create the map layers; call after every style load. */
  attach() {
    const m = this.map;
    if (!m.getSource('lightning')) m.addSource('lightning', { type: 'geojson', data: empty() });
    if (!m.getSource('lightning-fresh')) m.addSource('lightning-fresh', { type: 'geojson', data: empty() });
    if (!m.getLayer('lightning-dots'))
      m.addLayer({
        id: 'lightning-dots',
        type: 'circle',
        source: 'lightning',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 1.8, 8, 3.2, 12, 4.5],
          'circle-color': ['interpolate', ['linear'], ['get', 'age'], 0, '#ffffff', 1, '#fff1a6', 2.5, '#ffb14a', 5, '#ff5a3c'],
          'circle-opacity': ['interpolate', ['linear'], ['get', 'age'], 0, 1, 5, 0.3],
          'circle-stroke-color': 'rgba(0,0,0,0.55)',
          'circle-stroke-width': 0.6,
        },
      });
    if (!m.getLayer('lightning-fresh'))
      m.addLayer({
        id: 'lightning-fresh',
        type: 'circle',
        source: 'lightning-fresh',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, ['*', ['get', 'i'], 9], 8, ['*', ['get', 'i'], 18], 12, ['*', ['get', 'i'], 30]],
          'circle-color': '#dfe6ff',
          'circle-blur': 0.85,
          'circle-opacity': ['min', 1, ['get', 'i']],
        },
      });
    this.dirty = true;
    this.applyVisibility();
  }

  /** Where the context comes from; read every frame. Starts the loop. */
  start(source: () => LightningContext) {
    this.source = source;
    if (!this.raf) this.loop();
  }
  private source: (() => LightningContext) | null = null;

  private applyVisibility() {
    const v = this.ctx?.on ? 'visible' : 'none';
    for (const id of ['lightning-dots', 'lightning-fresh']) if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', v);
    if (!this.ctx?.on) this.layer.setLightning([], null);
  }

  private loop = () => {
    this.raf = requestAnimationFrame(this.loop);
    if (!this.source) return;
    const ctx = this.source();
    const prev = this.ctx;
    this.ctx = ctx;
    if (!prev || prev.on !== ctx.on) this.applyVisibility();
    if (!ctx.on) return;
    if (!prev || prev.T !== ctx.T || prev.live !== ctx.live || prev.bbox.join() !== ctx.bbox.join()) this.dirty = true;
    this.tick(performance.now());
  };

  /** The lightning clock: which instant's flashes are happening now. */
  private clock(now: number) {
    const c = this.ctx!;
    if (c.live) return Date.now() - this.lag;
    if (c.playing) return c.T;
    return c.T - LOOP + (now % LOOP);
  }

  private tick(now: number) {
    const c = this.ctx!;
    const L = this.clock(now);
    // data for the window (re-checked once a second)
    if (now - this.lastEnsure > 1000 || this.dirty) {
      this.lastEnsure = now;
      const end = c.live ? Date.now() : c.T;
      this.store.ensure(end - WINDOW - LOOP, end, c.bbox, c.live);
      if (c.live) {
        // follow the satellite's actual delay (files land ~20-40 s after they end)
        const latest = this.store.latestEnd(Date.now(), c.bbox[0], c.bbox[2]);
        if (latest) this.lag = Math.min(240000, Math.max(30000, Date.now() - latest + 8000));
      }
    }
    // history dots: once a second (ages tick over) or when data arrives
    if (this.dirty || now - this.lastDots > 1000) {
      this.dirty = false;
      this.lastDots = now;
      const list = this.store.query(L - WINDOW, L, c.bbox);
      const src = this.map.getSource('lightning') as maplibregl.GeoJSONSource | undefined;
      src?.setData({
        type: 'FeatureCollection',
        features: list.map((f) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [f.lon, f.lat] },
          properties: { age: (L - f.t0) / 60000 },
        })),
      });
      if (list.length !== this.count) {
        this.count = list.length;
        this.onCount(list.length);
      }
    }
    // happening now
    // (only those on screen: each update re-tiles the source and repaints the whole map,
    // 30 times a second, and with a storm anywhere in the country that was all the time,
    // zoomed into a city or not)
    const view = this.viewBox();
    const active = this.store.query(L - FRESH, L, c.bbox).filter((f) => !view || (f.lon >= view[0] && f.lon <= view[2] && f.lat >= view[1] && f.lat <= view[3]));
    if (now - this.lastFresh > 33 && (active.length || this.freshShown)) {
      this.lastFresh = now;
      this.freshShown = active.length > 0;
      const src = this.map.getSource('lightning-fresh') as maplibregl.GeoJSONSource | undefined;
      src?.setData({
        type: 'FeatureCollection',
        features: active.map((f) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [f.lon, f.lat] },
          properties: { i: Math.max(0, 1 - (L - f.t0) / FRESH) * (0.55 + 0.45 * this.envelope(f, L, true)) },
        })),
      });
      this.onFlashes(active.map((f) => ({ lat: f.lat, lon: f.lon, I: this.envelope(f, L) })));
    }
    this.volume(L, active);
  }

  /** the view, widened by a quarter each way ([w, s, e, n]); null when it isn't a box (the globe) */
  private viewBox(): [number, number, number, number] | null {
    if (this.map.getZoom() < 4.5) return null;
    try {
      const b = this.map.getBounds();
      const dx = (b.getEast() - b.getWest()) * 0.25, dy = (b.getNorth() - b.getSouth()) * 0.25;
      return [b.getWest() - dx, b.getSouth() - dy, b.getEast() + dx, b.getNorth() + dy];
    } catch {
      return null;
    }
  }

  /** Brightness of a flash at time t: return strokes decaying fast, plus a weak continuing current. */
  private envelope(f: Flash, t: number, smooth = false) {
    const p = this.place(f, null);
    const dt = t - f.t0;
    if (dt < 0) return 0;
    let I = dt < p.dur ? 0.12 : 0;
    for (let k = 0; k < p.strokes.length; k++) {
      const s = dt - p.strokes[k];
      if (s >= 0) I += (k === 0 ? 1 : 0.75) * Math.exp(-s / (smooth ? 140 : 45));
    }
    return Math.min(1.6, I) * p.power;
  }

  /** Timing, and (with a cloud volume) where in the cloud the flash is and whether it reaches the ground. */
  private place(f: Flash, src: CartSource | null, motion?: { vx: number; vy: number; dt: number }, baseKm = 1.2): Placed {
    let p = this.placed.get(f.seed);
    if (p && (p.ok || !src)) return p;
    const r = rng(f.seed);
    if (!p) {
      const dur = Math.max(120, Math.min(900, f.t1 - f.t0));
      const n = 1 + Math.floor(r() * 3.6);
      const strokes = [0];
      for (let k = 1; k < n; k++) strokes.push(dur * (0.2 + 0.8 * r()));
      strokes.sort((a, b) => a - b);
      p = { ok: false, x: 0, y: 0, z: 0, r: 8, strokes, dur, power: 0.55 + 0.45 * Math.min(1, Math.log10(1 + f.energy) / 2.6), bolt: null };
      this.placed.set(f.seed, p);
      if (this.placed.size > 4000) this.placed.delete(this.placed.keys().next().value!);
    }
    if (!src || !motion) return p;
    // flash position in the volume's local frame (km, x east, y north)
    const k = mercK(src.lat);
    const X = (mercX(f.lon) - mercX(src.lon)) / k;
    const Y = (mercY(src.lat) - mercY(f.lat)) / k;
    // the cloud is drawn moved along the storm motion: look it up where it came from
    const qx = X - motion.vx * motion.dt;
    const qy = Y - motion.vy * motion.dt;
    const { n, nz, rKm, dz, rgba } = src;
    const cell = (2 * rKm) / n;
    const base = src.antKm + baseKm;
    const kBase = Math.max(0, Math.min(nz - 1, Math.round(base / dz)));
    const ci = Math.floor((qx + rKm) / cell);
    const cj = Math.floor((qy + rKm) / cell);
    // GLM positions carry a few km of error: snap to the most cloud-filled column nearby
    let best = -1;
    let bi = 0;
    let bj = 0;
    let bTop = 0;
    let bRain = 0;
    const span = Math.ceil(6 / cell);
    for (let dj = -span; dj <= span; dj += 2)
      for (let di = -span; di <= span; di += 2) {
        const i = ci + di;
        const j = cj + dj;
        if (i < 0 || j < 0 || i >= n || j >= n) continue;
        let fill = 0;
        let top = 0;
        let rain = 0;
        for (let kk = 0; kk < nz; kk++) {
          const v = rgba[((kk * n + j) * n + i) * 4];
          if (v < 50) continue;
          if (kk >= kBase) {
            fill++;
            top = kk;
          } else rain++;
        }
        const score = fill + rain * 0.3 - Math.hypot(di, dj) * 0.4;
        if (fill > 2 && score > best) {
          best = score;
          bi = i;
          bj = j;
          bTop = top;
          bRain = rain;
        }
      }
    if (best < 0) return p; // no cloud here (yet)
    const topKm = (bTop + 0.5) * dz;
    const sx = -rKm + (bi + 0.5) * cell + motion.vx * motion.dt;
    const sy = -rKm + (bj + 0.5) * cell + motion.vy * motion.dt;
    p.ok = true;
    p.x = sx;
    p.y = sy;
    // charge region: a bit above the middle of the cloud
    p.z = Math.max(base + 0.8, Math.min(11, base + 0.55 * (topKm - base)));
    p.r = Math.max(7, Math.min(18, 6 + Math.sqrt(f.area) / 12));
    if (bRain > 2 && r() < 0.35) p.bolt = this.channel(r, sx, sy, base + 0.4, this.layer.groundKm(src));
    return p;
  }

  /** A branching, zig-zag channel from the cloud base down to the ground. */
  private channel(r: () => number, x: number, y: number, z0: number, zg: number): Float32Array {
    const segs: number[] = [];
    const walk = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, depth: number, bright: number) => {
      // midpoint displacement
      let pts: number[][] = [[ax, ay, az], [bx, by, bz]];
      for (let d = 0; d < depth; d++) {
        const next: number[][] = [pts[0]];
        for (let i = 1; i < pts.length; i++) {
          const a = pts[i - 1];
          const b = pts[i];
          const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
          const j = len * 0.22;
          next.push([(a[0] + b[0]) / 2 + (r() - 0.5) * 2 * j, (a[1] + b[1]) / 2 + (r() - 0.5) * 2 * j, (a[2] + b[2]) / 2 + (r() - 0.5) * 0.4 * j], b);
        }
        pts = next;
      }
      for (let i = 1; i < pts.length; i++) segs.push(...pts[i - 1], ...pts[i], bright);
      return pts;
    };
    const gx = x + (r() - 0.5) * 3;
    const gy = y + (r() - 0.5) * 3;
    const main = walk(x, y, z0, gx, gy, zg, 6, 1);
    const branches = 2 + Math.floor(r() * 4);
    for (let b = 0; b < branches; b++) {
      const at = main[1 + Math.floor(r() * main.length * 0.6)];
      const h = (at[2] - zg) * (0.2 + 0.35 * r());
      const ang = r() * Math.PI * 2;
      walk(at[0], at[1], at[2], at[0] + Math.cos(ang) * h * 0.8, at[1] + Math.sin(ang) * h * 0.8, at[2] - h, 4, 0.45);
    }
    return new Float32Array(segs);
  }

  private volume(L: number, active: Flash[]) {
    const c = this.ctx!;
    const slot = c.clouds && !c.playing ? this.layer.dominant : null;
    const src = slot?.src.kind === 'cart' ? slot.src : null;
    if (!src) {
      this.layer.setLightning([], null);
      return;
    }
    if (this.placedFor !== src) {
      // a new volume: place flashes again against it
      this.placedFor = src;
      for (const p of this.placed.values()) {
        p.ok = false;
        p.bolt = null;
      }
    }
    const m = slot!.motion;
    const sp = m ? m.meanKmh / 60 : 0;
    const motion = { vx: sp * Math.sin((m?.dirDeg ?? 0) * (Math.PI / 180)), vy: sp * Math.cos((m?.dirDeg ?? 0) * (Math.PI / 180)), dt: m ? slot!.dtMin : 0 };
    const lit: { x: number; y: number; z: number; I: number; r: number }[] = [];
    const verts: number[] = [];
    for (const f of active) {
      if (L - f.t0 > 1500) continue;
      const p = this.place(f, src, motion, c.baseKm);
      if (!p.ok) continue;
      const I = this.envelope(f, L);
      if (I < 0.02) continue;
      lit.push({ x: p.x, y: p.y, z: p.z, I, r: p.r });
      if (p.bolt && I > 0.08) {
        const b = p.bolt;
        for (let s = 0; s < b.length; s += 7) {
          const br = b[s + 6] * Math.min(1.3, I * 1.4);
          const A = [b[s], b[s + 1], b[s + 2]];
          const B = [b[s + 3], b[s + 4], b[s + 5]];
          // two triangles; the far end's side is mirrored (its direction is reversed)
          for (const [P, Q, side] of [[A, B, -1], [A, B, 1], [B, A, -1], [A, B, -1], [B, A, -1], [B, A, 1]] as [number[], number[], number][])
            verts.push(P[0], P[1], P[2], Q[0], Q[1], Q[2], side, br);
        }
      }
    }
    lit.sort((a, b) => b.I - a.I);
    this.layer.setLightning(lit.slice(0, 8), verts.length ? new Float32Array(verts) : null);
  }
}
