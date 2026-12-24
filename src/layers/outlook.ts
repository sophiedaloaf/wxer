// SPC outlooks as polygons, in SPC's own colours, from the Storm Prediction Center's
// GeoJSON (sent with CORS, so fetched straight from the page): the convective outlooks
// for Days 1–8 and the fire weather outlooks for Days 1–2.
import * as maplibregl from 'maplibre-gl';
import { type Map as MlMap, type GeoJSONSource } from 'maplibre-gl';

export type OutlookSeries = 'severe' | 'fire';
/** categorical risk; a hazard's probability (Day 3 on: all severe weather together);
 *  fire weather from wind and low humidity, or from dry thunderstorms */
export type OutlookKind = 'cat' | 'torn' | 'wind' | 'hail' | 'prob' | 'windrh' | 'dryt';
export interface OutlookSel {
  series: OutlookSeries;
  day: number;
  kind: OutlookKind;
}

const SPC = 'https://www.spc.noaa.gov/products';
const SOURCE = 'spc-outlook';
const FILL = 'spc-outlook-fill';
const HATCH = 'spc-outlook-hatch';
const LINE = 'spc-outlook-line';
const HATCH_IMG = 'spc-hatch';
const IDS = [FILL, HATCH, LINE];

export const SERIES_LABEL: Record<OutlookSeries, string> = { severe: 'Severe storms', fire: 'Fire weather' };
export const KIND_LABEL: Record<OutlookKind, string> = {
  cat: 'Risk',
  torn: 'Tornado',
  wind: 'Wind',
  hail: 'Hail',
  prob: 'Any severe',
  windrh: 'Wind & RH',
  dryt: 'Dry thunder',
};

/** the days SPC issues for a series */
export function daysFor(series: OutlookSeries): number[] {
  return series === 'fire' ? [1, 2] : [1, 2, 3, 4, 5, 6, 7, 8];
}
/** the kinds a day has: Days 1–2 per hazard, Day 3 all severe together, Days 4–8 only that */
export function kindsFor(series: OutlookSeries, day: number): OutlookKind[] {
  if (series === 'fire') return ['windrh', 'dryt'];
  return day <= 2 ? ['cat', 'torn', 'wind', 'hail'] : day === 3 ? ['cat', 'prob'] : ['prob'];
}
/** a valid selection, as close to the one asked for as there is */
export function fixSel(s: Partial<OutlookSel>): OutlookSel {
  const series: OutlookSeries = s.series === 'fire' ? 'fire' : 'severe';
  const days = daysFor(series);
  const day = days.includes(s.day ?? 1) ? s.day! : days[0];
  const kinds = kindsFor(series, day);
  let kind = s.kind && kinds.includes(s.kind) ? s.kind : kinds[0];
  // a hazard asked for on a day that only has "any severe": that
  if (s.kind && !kinds.includes(s.kind) && ['torn', 'wind', 'hail'].includes(s.kind) && kinds.includes('prob')) kind = 'prob';
  return { series, day, kind };
}

/** the outlook's file, and its significant-severe file where it has one */
function urls(s: OutlookSel): string[] {
  if (s.series === 'fire') return [`${SPC}/fire_wx/day${s.day}fw_${s.kind}.lyr.geojson`];
  if (s.day >= 4) return [`${SPC}/exper/day4-8/day${s.day}prob.lyr.geojson`];
  const main = `${SPC}/outlook/day${s.day}otlk_${s.kind}.lyr.geojson`;
  if (s.kind === 'cat') return [main];
  return [main, `${SPC}/outlook/day${s.day}otlk_sig${s.kind}.lyr.geojson`];
}

/** labels, in the words SPC uses on its maps */
const NAMES: Record<string, string> = {
  TSTM: 'General thunder',
  MRGL: 'Marginal',
  SLGT: 'Slight',
  ENH: 'Enhanced',
  MDT: 'Moderate',
  HIGH: 'High',
  ELEV: 'Elevated',
  CRIT: 'Critical',
  EXTM: 'Extremely critical',
  IDRT: 'Isolated dry thunder',
  SDRT: 'Scattered dry thunder',
};

/** an area on the outlook's key */
export interface KeyItem {
  label: string;
  fill: string;
  stroke: string;
  hatch?: boolean;
}

export class OutlookLayer {
  private map: MlMap;
  private timer?: number;
  private data: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
  private loaded = '';
  visible = false;
  sel: OutlookSel = { series: 'severe', day: 1, kind: 'cat' };
  /** what's drawn: the areas from least to most severe (for the key) */
  key: KeyItem[] = [];
  /** the period it covers, as SPC states it */
  validFrom = 0;
  validTo = 0;
  issued = 0;
  /** why nothing is drawn, when nothing is: no areas, out of date, unavailable */
  note = '';
  loading = false;
  onUpdate?: () => void;

  constructor(map: MlMap) {
    this.map = map;
  }

  /** (re)adds the layers: after a style change too */
  attach(beforeId?: string): void {
    const map = this.map;
    if (!map.hasImage(HATCH_IMG)) map.addImage(HATCH_IMG, hatch());
    if (!map.getSource(SOURCE)) map.addSource(SOURCE, { type: 'geojson', data: this.data });
    const before = beforeId && map.getLayer(beforeId) ? beforeId : undefined;
    const sig: maplibregl.FilterSpecification = ['==', ['get', 'LABEL'], 'SIGN'];
    const area: maplibregl.FilterSpecification = ['all', ['!=', ['get', 'LABEL'], 'SIGN'], ['!=', ['get', 'fill'], '']];
    if (!map.getLayer(FILL))
      map.addLayer({ id: FILL, type: 'fill', source: SOURCE, filter: area, paint: { 'fill-color': ['get', 'fill'], 'fill-opacity': 0.32 } }, before);
    // significant-severe areas (10% or more of a strong tornado, 65 kt+ wind, 2"+ hail):
    // hatched, as on SPC's maps
    if (!map.getLayer(HATCH)) map.addLayer({ id: HATCH, type: 'fill', source: SOURCE, filter: sig, paint: { 'fill-pattern': HATCH_IMG } }, before);
    if (!map.getLayer(LINE))
      map.addLayer(
        {
          id: LINE,
          type: 'line',
          source: SOURCE,
          filter: ['any', sig, area],
          layout: { 'line-join': 'round' },
          paint: {
            'line-color': ['case', sig, '#111111', ['get', 'stroke']],
            'line-width': ['case', sig, 1.4, 1.8],
            'line-dasharray': ['case', sig, ['literal', [3, 2]], ['literal', [1, 0]]],
          },
        },
        before,
      );
    this.applyVisibility();
  }

  start(): void {
    const map = this.map;
    map.on('click', FILL, (e) => {
      if (!this.visible || e.defaultPrevented) return;
      // the area drawn on top (the highest risk) under the click, not the broad one
      // beneath it
      const fs = e.features ?? [];
      const f = fs.reduce<(typeof fs)[number] | undefined>((a, b) => (!a || Number(b.properties?._order) > Number(a.properties?._order) ? b : a), undefined);
      if (!f) return;
      const p = f.properties as Record<string, string>;
      const sig = map.queryRenderedFeatures(e.point, { layers: [HATCH] }).length > 0;
      const s = this.sel;
      const html = `<div class="popup"><div class="popup-title" style="--c:${p.fill}">${labelOf(p, s.kind)}</div>
        <div class="popup-sub">SPC Day ${s.day} ${s.series === 'fire' ? 'fire weather' : 'convective'} outlook${s.kind === 'cat' ? '' : ` · ${KIND_LABEL[s.kind].toLowerCase()}`}${sig ? ' · significant severe' : ''}</div>
        <div class="popup-meta">${validText(this)}</div></div>`;
      new maplibregl.Popup({ closeButton: true, maxWidth: '300px', className: 'wx-popup' }).setLngLat(e.lngLat).setHTML(html).addTo(map);
    });
    map.on('mouseenter', FILL, () => this.visible && (map.getCanvas().style.cursor = 'pointer'));
    map.on('mouseleave', FILL, () => (map.getCanvas().style.cursor = ''));
    // SPC issues Day 1 five times a day, the rest once or twice: every 10 minutes is plenty
    this.timer = window.setInterval(() => this.visible && this.refresh(true), 600000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  setVisible(on: boolean): void {
    this.visible = on;
    this.applyVisibility();
    if (on) this.refresh();
  }

  set(s: Partial<OutlookSel>): void {
    this.sel = fixSel({ ...this.sel, ...s });
    if (this.visible) this.refresh();
  }

  async refresh(force = false): Promise<void> {
    const want = urls(this.sel);
    const id = want.join();
    if (!force && id === this.loaded) return;
    this.loaded = id;
    this.loading = true;
    this.onUpdate?.();
    try {
      const got = await Promise.all(want.map((u, i) => fetch(u).then((r) => (r.ok ? (r.json() as Promise<GeoJSON.FeatureCollection>) : i ? null : Promise.reject(new Error(`${r.status}`))))));
      if (id !== this.loaded) return;
      const all = got.flatMap((j) => j?.features ?? []);
      const props = (f: GeoJSON.Feature) => f.properties as Record<string, string>;
      // SPC leaves an outlook's file up until the next is issued, and some (Days 4–8,
      // the Day 3 significant areas) can be days or months old: only what's still valid
      const now = Date.now();
      const current = all.filter((f) => Date.parse(props(f).EXPIRE_ISO) > now);
      const main = (got[0]?.features ?? []).filter((f) => Date.parse(props(f).EXPIRE_ISO) > now);
      // SPC lists areas from the lowest risk up, so the worst is drawn on top
      // each area's place in the drawing order (SPC lists them lowest risk first, so each
      // is drawn over the ones before it): a click picks the one on top
      const drawn = current.filter((f) => hasArea(f.geometry)).map((f, i) => ({ ...f, properties: { ...props(f), _order: i } }));
      this.data = { type: 'FeatureCollection', features: drawn };
      (this.map.getSource(SOURCE) as GeoJSONSource | undefined)?.setData(this.data);
      const ref = main[0] ?? got[0]?.features[0];
      this.validFrom = ref ? Date.parse(props(ref).VALID_ISO) : 0;
      this.validTo = ref ? Date.parse(props(ref).EXPIRE_ISO) : 0;
      this.issued = ref ? Date.parse(props(ref).ISSUE_ISO) : 0;
      this.key = this.data.features
        .filter((f) => props(f).LABEL !== 'SIGN')
        .map((f) => ({ label: labelOf(props(f), this.sel.kind), fill: props(f).fill, stroke: props(f).stroke }));
      if (this.data.features.some((f) => props(f).LABEL === 'SIGN')) this.key.push({ label: 'Significant', fill: '', stroke: '#111', hatch: true });
      if (!main.length && got[0]?.features.length) this.note = `Out of date: the latest was issued ${fmtDay(this.issued)}`;
      else if (!this.key.length) {
        // an outlook with no areas says why ("Predictability Too Low", "No Areas")
        const why = main.map((f) => props(f).LABEL).find((l) => l && !/^\d|^SIGN$/.test(l));
        this.note = why && !/^no areas$/i.test(why) ? why : this.sel.kind === 'cat' ? 'No thunderstorm areas' : 'No risk areas';
      } else this.note = '';
    } catch (e) {
      console.error('spc outlook', e);
      this.loaded = '';
      this.key = [];
      this.note = 'Unavailable right now';
    }
    this.loading = false;
    this.onUpdate?.();
  }

  private applyVisibility(): void {
    for (const id of IDS) if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', this.visible ? 'visible' : 'none');
  }
}

function labelOf(p: Record<string, string>, kind: OutlookKind): string {
  if (NAMES[p.LABEL]) return NAMES[p.LABEL];
  const pct = Math.round(parseFloat(p.LABEL) * 100);
  if (Number.isFinite(pct)) return `${pct}%`;
  return p.LABEL2 || p.LABEL || KIND_LABEL[kind];
}

function fmtDay(t: number): string {
  return new Date(t).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}
/** "Mon 6 AM – Tue 6 AM · issued Mon 1:26 AM" */
export function validText(o: { validFrom: number; validTo: number; issued: number }): string {
  if (!o.validFrom) return '';
  // "Mon 6 AM" (minutes only when there are some)
  const f = (t: number) => {
    const d = new Date(t);
    return d.toLocaleString([], { weekday: 'short', hour: 'numeric', ...(d.getMinutes() ? { minute: '2-digit' } : {}) });
  };
  return `${f(o.validFrom)} – ${f(o.validTo)}${o.issued ? ` · issued ${f(o.issued)}` : ''}`;
}

/**
 * The date a day's outlook covers (its 12Z–12Z period starts on that UTC date). Day 1
 * is the current one until the next day's is issued at 06Z.
 */
export function outlookDate(day: number, now = Date.now()): Date {
  const d = new Date(now - 6 * 3600000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + day - 1, 12));
}

/** an empty "less than 2% all areas" entry has no geometry to draw */
function hasArea(g: GeoJSON.Geometry | null): boolean {
  if (!g) return false;
  if (g.type === 'GeometryCollection') return g.geometries.length > 0;
  return 'coordinates' in g && g.coordinates.length > 0;
}

/** diagonal black hatching for the significant-severe areas */
function hatch(): ImageData {
  const n = 12;
  const c = document.createElement('canvas');
  c.width = c.height = n;
  const x = c.getContext('2d')!;
  x.strokeStyle = 'rgba(10,10,10,0.75)';
  x.lineWidth = 1.5;
  x.beginPath();
  for (const o of [-n, 0, n]) {
    x.moveTo(o, n);
    x.lineTo(o + n, 0);
  }
  x.stroke();
  return x.getImageData(0, 0, n, n);
}
