// NWS warnings through time, for a render (src/export) and the archive: every storm-based warning of the
// period with each of its shapes and when it held, from Iowa State's archive (IEM). So a
// warning appears, moves and expires in the picture when it really did, live or years back.

import type { GeoJSONSource, Map as MlMap } from 'maplibre-gl';
import { COLORS, levelFor } from './alerts.ts';

export const WARNING_SOURCE = 'export-warnings';
const LAYERS = ['fill', 'glow', 'line'].map((k) => `${WARNING_SOURCE}-${k}`);

interface Item {
  from: number;
  to: number;
  event: string;
  color: string;
  box: [number, number, number, number];
  feature: GeoJSON.Feature;
}

export class WarningHistory {
  private items: Item[] = [];
  private range = '';
  private shown = '';
  private now: Item[] = [];

  constructor(private map: MlMap) {}

  get on() {
    return !!this.map.getSource(WARNING_SOURCE);
  }

  /** get those of a period (ms) */
  async fetch(from: number, to: number) {
    const iso = (t: number) => new Date(t).toISOString().slice(0, 16) + 'Z';
    const range = `${iso(from)}|${iso(to)}`;
    if (range !== this.range) {
      const r = await fetch(`https://mesonet.agron.iastate.edu/api/1/vtec/sbw_interval.geojson?begints=${iso(from - 2 * 3600e3)}&endts=${iso(to + 60e3)}&only_new=false`);
      if (!r.ok) throw new Error(`The warnings didn’t load (${r.status})`);
      const j = (await r.json()) as GeoJSON.FeatureCollection;
      this.items = j.features.flatMap((f) => {
        const p = f.properties as Record<string, string>;
        const a = Date.parse(p.utc_polygon_begin), b = Date.parse(p.utc_polygon_end);
        if (!f.geometry || !(b > a) || b < from || a > to) return [];
        const color = COLORS[p.event_label] ?? p.nws_color ?? '#9fb3c8';
        return [{ from: a, to: b, event: p.event_label, color, box: boxOf(f.geometry), feature: { type: 'Feature', geometry: f.geometry, properties: { id: p.product_id, tag: `${p.ph_sig}.${String(p.eventid).padStart(4, '0')}`, event: p.event_label, headline: p.locations, sender: `NWS ${p.wfo}`, expires: p.utc_expire, color, level: levelFor(p.event_label) } } }];
      });
      // the most significant on top
      this.items.sort((a, b) => a.feature.properties!.level - b.feature.properties!.level);
      this.range = range;
      this.shown = '';
    }
  }

  /** those in force at a time (fetch first) */
  at(t: number): GeoJSON.Feature[] {
    return this.items.filter((i) => i.from <= t && i.to > t).map((i) => i.feature);
  }

  /** get those of a period (ms) and put them on the map */
  async load(from: number, to: number, before?: string) {
    await this.fetch(from, to);
    const { map } = this;
    if (this.on) return;
    map.addSource(WARNING_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    this.shown = '';
    const [fill, glow, line] = LAYERS;
    const color = ['get', 'color'] as unknown as string;
    map.addLayer({ id: fill, type: 'fill', source: WARNING_SOURCE, paint: { 'fill-color': color, 'fill-opacity': 0.1 } }, before);
    map.addLayer({ id: glow, type: 'line', source: WARNING_SOURCE, layout: { 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': 9, 'line-blur': 7, 'line-opacity': 0.55 } }, before);
    map.addLayer({ id: line, type: 'line', source: WARNING_SOURCE, layout: { 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': 2.2 } }, before);
  }

  /** those in force at a time */
  show(t: number) {
    if (!this.on) return;
    this.now = this.items.filter((i) => i.from <= t && i.to > t);
    const key = this.now.map((i) => this.items.indexOf(i)).join();
    if (key === this.shown) return;
    this.shown = key;
    void this.map.getSource<GeoJSONSource>(WARNING_SOURCE)!.setData({ type: 'FeatureCollection', features: this.now.map((i) => i.feature) });
  }

  /** the kinds in force now within the view, gravest first */
  kinds(): { event: string; color: string }[] {
    if (!this.on) return [];
    const b = this.map.getBounds();
    const [w, s, e, n] = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
    const seen = new Map<string, string>();
    for (const i of [...this.now].reverse()) if (i.box[0] <= e && i.box[2] >= w && i.box[1] <= n && i.box[3] >= s) seen.set(i.event, i.color);
    return [...seen].map(([event, color]) => ({ event, color }));
  }

  remove() {
    for (const id of LAYERS) if (this.map.getLayer(id)) this.map.removeLayer(id);
    if (this.on) this.map.removeSource(WARNING_SOURCE);
    this.now = [];
    this.shown = '';
  }
}

function boxOf(g: GeoJSON.Geometry): [number, number, number, number] {
  const b: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === 'number') {
      b[0] = Math.min(b[0], c[0]);
      b[1] = Math.min(b[1], c[1]);
      b[2] = Math.max(b[2], c[0]);
      b[3] = Math.max(b[3], c[1]);
    } else c.forEach(walk);
  };
  if ('coordinates' in g) walk(g.coordinates);
  return b;
}
