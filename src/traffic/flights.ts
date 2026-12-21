// Live aircraft from ADS-B (adsb.fi's open data API: community receivers, no key, for
// non-commercial use). The API doesn't allow cross-origin requests, so the dev and
// preview servers proxy it at /adsb (vite.config.ts); a static deployment needs the
// same proxy (see the README).
//
// The feed is polled for a circle around the view (the API's limit is 250 nm). Between
// reports each aircraft flies on from its last fix at its ground speed, track and
// vertical rate; a new fix is eased into over a few seconds instead of jumping. Bank
// comes from the rate of turn, pitch from the climb gradient.

import { modelKey } from './aircraft.ts';

const API = '/adsb/api/v2';
const POLL = 5000;
const STALE = 60000;
const FT = 0.3048, KT = 0.514444, FPM = 0.00508;
const R = 6371008.8, D = Math.PI / 180;

interface RawAc {
  hex: string;
  flight?: string;
  r?: string;
  t?: string;
  category?: string;
  alt_baro?: number | 'ground';
  alt_geom?: number;
  gs?: number;
  track?: number;
  true_heading?: number;
  baro_rate?: number;
  geom_rate?: number;
  lat?: number;
  lon?: number;
  seen_pos?: number;
}

export interface Aircraft {
  hex: string;
  callsign: string;
  reg: string;
  type: string;
  model: string;
  /** fix: position, altitude (m MSL), when (ms) */
  lon: number;
  lat: number;
  alt: number;
  t: number;
  ground: boolean;
  /** ground speed (m/s), track (deg), vertical rate (m/s) */
  gs: number;
  track: number;
  vr: number;
  /** turn rate (deg/s), smoothed */
  turn: number;
  /** easing: offsets still to absorb (m east, m north, m up) and the track (deg) */
  ex: number;
  ey: number;
  ez: number;
  et: number;
  easeAt: number;
  seen: number;
}

export interface AcPose {
  lon: number;
  lat: number;
  alt: number;
  heading: number;
  pitch: number;
  roll: number;
}

export class FlightFeed {
  aircraft = new Map<string, Aircraft>();
  status = '';
  onChange: (() => void) | null = null;
  /** where to look: centre and radius (nm), set by the layer from the view */
  centre: { lon: number; lat: number; nm: number } | null = null;
  private timer = 0;
  private busy = false;
  private on = false;

  setOn(on: boolean) {
    if (on === this.on) return;
    this.on = on;
    if (on) {
      void this.poll();
      this.timer = window.setInterval(() => void this.poll(), POLL);
    } else {
      clearInterval(this.timer);
      this.aircraft.clear();
    }
  }

  private async poll() {
    const c = this.centre;
    if (!this.on || this.busy || !c || document.hidden) return;
    this.busy = true;
    try {
      const nm = Math.max(5, Math.min(250, Math.round(c.nm)));
      const res = await fetch(`${API}/lat/${c.lat.toFixed(4)}/lon/${c.lon.toFixed(4)}/dist/${nm}`);
      if (!res.ok) throw new Error(`adsb ${res.status}`);
      const j = (await res.json()) as { now?: number; aircraft?: RawAc[]; ac?: RawAc[] };
      const now = Date.now();
      for (const a of j.aircraft ?? j.ac ?? []) this.update(a, now);
      for (const [k, a] of this.aircraft) if (now - a.seen > STALE) this.aircraft.delete(k);
      this.status = `${this.aircraft.size} aircraft`;
    } catch (e) {
      console.warn('flights', e);
      this.status = 'unavailable (needs the /adsb proxy)';
    } finally {
      this.busy = false;
      this.onChange?.();
    }
  }

  /**
   * The aircraft within 150 nm of a point, straight from the API (for the map's context
   * menu: the feed itself only covers the view). While the feed is on they're added to
   * it, so one can be followed at once.
   */
  async around(lon: number, lat: number): Promise<Aircraft[]> {
    // the API allows about one request a second (the feed's own polls count too): on a
    // 429, wait and ask again
    let res = await fetch(`${API}/lat/${lat.toFixed(4)}/lon/${lon.toFixed(4)}/dist/150`);
    for (let i = 0; i < 4 && res.status === 429; i++) {
      await new Promise((r) => setTimeout(r, 1200));
      res = await fetch(`${API}/lat/${lat.toFixed(4)}/lon/${lon.toFixed(4)}/dist/150`);
    }
    if (!res.ok) throw new Error(`adsb ${res.status}`);
    const j = (await res.json()) as { aircraft?: RawAc[]; ac?: RawAc[] };
    const now = Date.now();
    const out: Aircraft[] = [];
    for (const r of j.aircraft ?? j.ac ?? []) {
      if (this.on) {
        this.update(r, now);
        const a = this.aircraft.get(r.hex);
        if (a) out.push(a);
      } else {
        const a = this.parse(r, now);
        if (a) out.push(a);
      }
    }
    return out;
  }

  /** a report as an aircraft, without touching the feed */
  private parse(r: RawAc, now: number): Aircraft | null {
    const keep = this.aircraft;
    this.aircraft = new Map();
    this.update(r, now);
    const a = this.aircraft.get(r.hex) ?? null;
    this.aircraft = keep;
    return a;
  }

  private update(r: RawAc, now: number) {
    if (r.lat === undefined || r.lon === undefined) return;
    const ground = r.alt_baro === 'ground';
    // geometric (GNSS) altitude is above the ellipsoid; MSL is ~30 m higher over the
    // US (the geoid sits below it). Barometric altitude as the fallback.
    const altFt = typeof r.alt_geom === 'number' ? r.alt_geom : typeof r.alt_baro === 'number' ? r.alt_baro : 0;
    const alt = typeof r.alt_geom === 'number' ? altFt * FT + 30 : altFt * FT;
    const t = now - (r.seen_pos ?? 0) * 1000;
    const gs = (r.gs ?? 0) * KT;
    const track = r.track ?? r.true_heading ?? 0;
    const vr = ((r.geom_rate ?? r.baro_rate ?? 0) as number) * FPM;
    const prev = this.aircraft.get(r.hex);
    const cs = (r.flight ?? '').trim();
    const a: Aircraft = {
      hex: r.hex,
      callsign: cs,
      reg: r.r ?? '',
      type: r.t ?? '',
      model: prev?.model ?? modelKey(r.t, r.category),
      lon: r.lon,
      lat: r.lat,
      alt,
      t,
      ground,
      gs,
      track,
      vr: ground ? 0 : vr,
      turn: 0,
      ex: 0,
      ey: 0,
      ez: 0,
      et: 0,
      easeAt: now,
      seen: now,
    };
    if (prev) {
      // keep flying smoothly: the difference between where it was drawn and the new
      // fix's prediction, absorbed over a few seconds
      if (prev.t === a.t) {
        prev.seen = now;
        return;
      }
      const was = poseAt(prev, now), is = poseAt(a, now);
      const kx = Math.cos(is.lat * D) * R * D;
      const dx = (was.lon - is.lon) * kx, dy = (was.lat - is.lat) * R * D;
      if (Math.hypot(dx, dy) < 3000) {
        a.ex = dx;
        a.ey = dy;
        a.ez = was.alt - is.alt;
        a.et = ((((was.heading - a.track) % 360) + 540) % 360) - 180;
      }
      const dt = (a.t - prev.t) / 1000;
      if (dt > 0.5 && !ground) {
        const dtr = ((((a.track - prev.track) % 360) + 540) % 360) - 180;
        a.turn = prev.turn * 0.4 + Math.max(-6, Math.min(6, dtr / dt)) * 0.6;
      }
    }
    this.aircraft.set(r.hex, a);
  }
}

const EASE = 4000;

/** where an aircraft is drawn now */
export function poseAt(a: Aircraft, now: number): AcPose {
  // dead reckoning from the fix (at most 30 s: a lost aircraft shouldn't fly off)
  const dt = Math.min(30, Math.max(0, (now - a.t) / 1000));
  const trk = a.track + a.turn * Math.min(dt, 10);
  const h = ((a.track + trk) / 2) * D;
  const dist = a.gs * dt;
  const e = Math.exp(-(now - a.easeAt) / EASE * 3);
  const kx = Math.cos(a.lat * D) * R * D;
  const lon = a.lon + (Math.sin(h) * dist + a.ex * e) / kx;
  const lat = a.lat + (Math.cos(h) * dist + a.ey * e) / (R * D);
  const alt = a.alt + a.vr * dt + a.ez * e;
  const heading = (trk + a.et * e + 360) % 360;
  const pitch = a.ground ? 0 : Math.atan2(a.vr, Math.max(a.gs, 30)) + 0.035;
  const roll = a.ground ? 0 : Math.max(-0.6, Math.min(0.6, Math.atan((a.gs * a.turn * D) / 9.81)));
  return { lon, lat, alt, heading, pitch, roll };
}
