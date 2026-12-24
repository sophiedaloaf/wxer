// Mesoscale discussions: the short-fuse outlooks forecasters write ahead of a watch (the
// Storm Prediction Center, severe storms and winter weather) or of flash flooding (the
// Weather Prediction Center). The text comes from api.weather.gov, with the area in it.
import * as maplibregl from 'maplibre-gl';
import { type Map as MlMap, type GeoJSONSource } from 'maplibre-gl';
import { el, openReader, unwrap } from '../ui/warningText.ts';
import { clearOfPanels } from './alerts.ts';

export interface Discussion {
  /** "MD 2570", or "MPD 1635" for a precipitation one */
  name: string;
  title: string;
  centre: string;
  areas: string;
  concerning: string;
  /** chance of a watch, %, where given */
  watch: number | null;
  from: number;
  to: number;
  issued: number;
  /** most probable peak tornado, wind, hail */
  peaks: [string, string][];
  text: string;
  graphic: string;
  ring: [number, number][];
  color: string;
}

const API = 'https://api.weather.gov/products';
const FEEDS = [
  { type: 'SWO', wmo: 'ACUS11' },
  { type: 'FFG', wmo: 'AWUS01' },
];
const SOURCE = 'mesoscale';
const FILL = 'mesoscale-fill';
const LINE = 'mesoscale-line';
const NAME = 'mesoscale-name';
const IDS = [FILL, LINE, NAME];

/** "230201" (day, hour, minute UTC) as a time near when it was issued */
function dayTime(s: string, near: number): number {
  const d = new Date(near);
  const at = (m: number) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + m, +s.slice(0, 2), +s.slice(2, 4), +s.slice(4, 6));
  return [-1, 0, 1].map(at).reduce((a, b) => (Math.abs(b - near) < Math.abs(a - near) ? b : a));
}
const tidy = (s = '') => s.replace(/\s+/g, ' ').trim().replace(/\.{3}/g, ' · ').replace(/\.$/, '');

export function readDiscussion(raw: string, issuedAt: string): Discussion | null {
  const t = raw.replace(/\r/g, '');
  const head = /Mesoscale (Precipitation )?Discussion\s+#?0*(\d+)/i.exec(t);
  const valid = /Valid\s+(\d{6})Z?\s*-\s*(\d{6})Z/i.exec(t);
  // points as LLLLOOOO, hundredths of a degree north and west; a west of 100° or more
  // leaves its 1 off
  const pts = (/LAT\.\.\.LON\s+((?:\d{8}\s+)+)/.exec(`${t}\n`)?.[1].trim().split(/\s+/) ?? []).map((p): [number, number] => {
    const w = +p.slice(4) / 100;
    return [-(w < 60 ? w + 100 : w), +p.slice(0, 4) / 100];
  });
  if (!head || !valid || pts.length < 3) return null;
  const [a, b] = [pts[0], pts[pts.length - 1]];
  if (a[0] !== b[0] || a[1] !== b[1]) pts.push(a);
  const rain = !!head[1];
  const n = head[2];
  const issued = Date.parse(issuedAt);
  const part = (re: RegExp) => tidy(re.exec(t)?.[1]);
  // from the summary to the forecasters' names
  const body = /(SUMMARY\.\.\.[\s\S]*?)(?=\n\s*\.\.\.Please see|\n\s*ATTN\.\.\.|\n\s*LAT\.\.\.LON|$)/.exec(t)?.[1] ?? t;
  const watch = /Probability of Watch Issuance\.\.\.(\d+)/i.exec(t);
  return {
    name: `${rain ? 'MPD' : 'MD'} ${n}`,
    title: `Mesoscale ${rain ? 'Precipitation ' : ''}Discussion ${n}`,
    centre: rain ? 'Weather Prediction Center' : 'Storm Prediction Center',
    areas: part(/Areas affected\.\.\.([\s\S]*?)\n\s*\n/i),
    concerning: part(/Concerning\.\.\.([\s\S]*?)\n\s*\n/i),
    watch: watch ? +watch[1] : null,
    from: dayTime(valid[1], issued),
    to: dayTime(valid[2], issued),
    issued,
    peaks: [...t.matchAll(/MOST PROBABLE PEAK ([A-Z ]+?)\.\.\.(.+)/g)].map((m): [string, string] => [`Peak ${m[1].split(' ')[0].toLowerCase()}`, m[2].trim().replace(/\bMPH\b/, 'mph').replace(/\bIN\b/, 'in').replace(/^UP TO/, 'Up to')]),
    text: body.trim(),
    graphic: rain ? `https://www.wpc.ncep.noaa.gov/metwatch/images/mcd${n.padStart(4, '0')}.gif` : `https://www.spc.noaa.gov/products/md/mcd${n.padStart(4, '0')}.png`,
    ring: pts,
    color: rain ? '#4fd1a5' : '#6fb1ff',
  };
}

const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const facts = (d: Discussion): [string, string][] => [
  ['Where', d.areas],
  ['About', d.concerning],
  ...(d.watch === null ? [] : [['Watch chance', `${d.watch}%`] as [string, string]]),
  ...d.peaks,
];
const list = (d: Discussion, cls: string) => {
  const dl = el('dl', cls);
  for (const [k, v] of facts(d)) if (v) dl.append(el('dt', '', k), el('dd', '', v));
  return dl;
};

export function showDiscussion(d: Discussion): void {
  const img = new Image();
  img.className = 'md-graphic';
  img.alt = `${d.centre} map for ${d.name}`;
  img.onerror = () => img.remove();
  img.src = d.graphic;
  // its sections as headings ("SUMMARY...", "DISCUSSION...")
  const text = el('div', '', '', list(d, 'warn-tags md-facts'), img);
  for (const s of d.text.split(/^(?=(?:SUMMARY|DISCUSSION)\.\.\.)/m)) {
    const m = /^(SUMMARY|DISCUSSION)\.\.\.\s*/.exec(s);
    if (m) text.append(el('h3', '', m[1] === 'SUMMARY' ? 'Summary' : 'Discussion'));
    text.append(el('p', 'warn-text', unwrap(s.slice(m?.[0].length ?? 0))));
  }
  const { title } = openReader(d.title, [d.centre, `Issued ${clock(d.issued)} · until ${clock(d.to)}`], text);
  title.className = 'popup-title';
  title.style.setProperty('--c', d.color);
}

export class DiscussionLayer {
  visible = false;
  active: Discussion[] = [];
  /** null until the first answer; false when the last try failed */
  ok: boolean | null = null;
  onUpdate?: () => void;
  private map: MlMap;
  private texts = new Map<string, Discussion | null>();
  private busy = false;

  constructor(map: MlMap) {
    this.map = map;
  }

  private data(): GeoJSON.FeatureCollection {
    return { type: 'FeatureCollection', features: this.active.map((d) => ({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [d.ring] }, properties: { name: d.name, color: d.color } })) };
  }

  /** (re)adds the layers: after a style change too */
  attach(beforeId?: string): void {
    const map = this.map;
    if (!map.getSource(SOURCE)) map.addSource(SOURCE, { type: 'geojson', data: this.data() });
    const before = beforeId && map.getLayer(beforeId) ? beforeId : undefined;
    if (!map.getLayer(FILL)) map.addLayer({ id: FILL, type: 'fill', source: SOURCE, paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.07 } }, before);
    if (!map.getLayer(LINE))
      map.addLayer({ id: LINE, type: 'line', source: SOURCE, layout: { 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 2, 'line-dasharray': [4, 2] } }, before);
    // (labels go on top, with the map's own)
    if (!map.getLayer(NAME))
      map.addLayer({
        id: NAME,
        type: 'symbol',
        source: SOURCE,
        minzoom: 4,
        layout: { 'symbol-placement': 'line', 'symbol-spacing': 400, 'text-field': ['get', 'name'], 'text-font': ['Montserrat SemiBold'], 'text-size': 11 },
        paint: { 'text-color': ['get', 'color'], 'text-halo-color': '#121212', 'text-halo-width': 1.6 },
      });
    this.applyVisibility();
  }

  start(): void {
    const map = this.map;
    map.on('click', FILL, (e) => {
      // (a warning on top has the click)
      if (e.defaultPrevented) return;
      const d = this.at(e.point)[0];
      if (!d) return;
      e.preventDefault();
      const btn = el('button', 'traffic-follow', 'Read full discussion') as HTMLButtonElement;
      btn.type = 'button';
      btn.onclick = () => showDiscussion(d);
      const title = el('div', 'popup-title', d.title);
      title.style.setProperty('--c', d.color);
      const box = el('div', 'popup', '', title, el('div', 'popup-sub', d.centre), list(d, 'popup-facts'), el('div', 'popup-meta', `Until ${clock(d.to)}`), btn);
      const pop = new maplibregl.Popup({ closeButton: true, maxWidth: '320px', className: 'wx-popup', anchor: 'bottom' }).setLngLat(e.lngLat).setDOMContent(box).addTo(map);
      clearOfPanels(map, pop.getElement());
    });
    map.on('mouseenter', FILL, () => (map.getCanvas().style.cursor = 'pointer'));
    map.on('mouseleave', FILL, () => (map.getCanvas().style.cursor = ''));
    window.setInterval(() => this.refresh(), 120_000);
  }

  /** the discussions drawn at a point on screen */
  at(point: maplibregl.Point): Discussion[] {
    if (!this.visible || !this.map.getLayer(FILL)) return [];
    const names = new Set(this.map.queryRenderedFeatures(point, { layers: [FILL] }).map((f) => f.properties?.name));
    return this.active.filter((d) => names.has(d.name));
  }

  setVisible(on: boolean): void {
    if (on === this.visible) return;
    this.visible = on;
    this.applyVisibility();
    if (on) this.refresh();
  }

  async refresh(): Promise<void> {
    if (!this.visible || this.busy) return;
    this.busy = true;
    type Item = { '@id': string; wmoCollectiveId: string; issuanceTime: string };
    const get = async <T>(url: string): Promise<T> => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`NWS answered ${r.status}`);
      return r.json() as Promise<T>;
    };
    let failed = false;
    // (each centre's are drawn as they arrive)
    await Promise.all(
      FEEDS.map(async (f) => {
        try {
          const all = (await get<{ '@graph': Item[] }>(`${API}/types/${f.type}`))['@graph'];
          // (none runs for more than about six hours)
          const recent = all.filter((x) => x.wmoCollectiveId === f.wmo && Date.now() - Date.parse(x.issuanceTime) < 8 * 3600_000);
          const got = await Promise.allSettled(
            recent.map(async (x) => {
              if (!this.texts.has(x['@id'])) this.texts.set(x['@id'], readDiscussion((await get<{ productText: string }>(x['@id'])).productText, x.issuanceTime));
              return this.texts.get(x['@id'])!;
            }),
          );
          if (got.some((r) => r.status === 'rejected')) failed = true;
          this.merge(got.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : [])));
        } catch {
          failed = true;
        }
      }),
    );
    this.busy = false;
    this.ok = !failed;
    this.merge([]);
  }

  /** The newest text of each (one can be corrected), while it's valid. */
  private merge(more: Discussion[]): void {
    const now = Date.now();
    const by = new Map<string, Discussion>();
    for (const d of [...this.active, ...more]) {
      const old = by.get(d.name);
      if (!old || d.issued >= old.issued) by.set(d.name, d);
    }
    this.active = [...by.values()].filter((d) => d.to > now).sort((a, b) => b.issued - a.issued);
    (this.map.getSource(SOURCE) as GeoJSONSource | undefined)?.setData(this.data());
    this.onUpdate?.();
  }

  private applyVisibility(): void {
    for (const id of IDS) if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', this.visible ? 'visible' : 'none');
  }
}
