// Active NWS warnings with polygons (storm-based warnings) from api.weather.gov.
import * as maplibregl from 'maplibre-gl';
import { type Map as MlMap, type GeoJSONSource } from 'maplibre-gl';
import { readProduct, readWarning, showWarning, type WarningText } from '../ui/warningText.ts';

export const COLORS: Record<string, string> = {
  'Tornado Warning': '#ff1f3d',
  'Severe Thunderstorm Warning': '#ffb000',
  'Flash Flood Warning': '#19e07a',
  'Flood Warning': '#00b35c',
  'Special Marine Warning': '#ff9f7a',
  'Marine Warning': '#ff9f7a', // (as Iowa State's archive calls it)
  'Snow Squall Warning': '#c77dff',
  'Extreme Wind Warning': '#ff6ec7',
  'Dust Storm Warning': '#d4a373',
  'Tornado Watch': '#ffff00',
  'Severe Thunderstorm Watch': '#db7093',
  'Special Weather Statement': '#ffe4b5',
  'Winter Storm Warning': '#ff69b4',
  'Blizzard Warning': '#ff4500',
  'Ice Storm Warning': '#8b008b',
  'Winter Weather Advisory': '#7b68ee',
  'Flood Advisory': '#00ff7f',
  'High Wind Warning': '#daa520',
};

export const ALERT_SOURCE = 'nws-alerts';
const LINE = 'nws-alerts-line';
// The pulsing layers come once per level (0, 1, 2), each filtered to its level, so the
// pulse sets plain numbers. A data-driven value (a `match` on the level) set 30 times a
// second made MapLibre re-tile the whole warnings source every time: costly, and more
// so zoomed in, where a tilted view holds many tiles.
const LEVELS = [0, 1, 2] as const;
const FILL = (l: number) => `nws-alerts-fill-${l}`;
const GLOW_OUTER = (l: number) => `nws-alerts-glow-outer-${l}`;
const GLOW_INNER = (l: number) => `nws-alerts-glow-inner-${l}`;
const FILLS = LEVELS.map(FILL);
const ALL = [...FILLS, ...LEVELS.map(GLOW_OUTER), ...LEVELS.map(GLOW_INNER), LINE];

/** 2 = most dangerous (fast, strong pulse), 1 = storm-based warnings, 0 = everything else */
export function levelFor(event: string): number {
  if (/Tornado Warning|Extreme Wind|Tornado Emergency/.test(event)) return 2;
  if (/Severe Thunderstorm Warning|Flash Flood Warning|Snow Squall|Special Marine|Dust Storm Warning/.test(event)) return 1;
  return 0;
}

/** slide the map so a popup isn't under the bars at the top or the buttons at the sides */
export function clearOfPanels(map: MlMap, popup: HTMLElement): void {
  const p = popup.getBoundingClientRect();
  const box = (sel: string) => {
    const r = document.querySelector(sel)?.getBoundingClientRect();
    return r?.width ? r : null;
  };
  const phone = window.innerWidth <= 640;
  // (on a phone the outlook's card is a full-width bar and the menu rail is at the bottom)
  const top = Math.max(0, ...['.chip-row', ...(phone ? ['#outlook-card'] : [])].map((s) => box(s)?.bottom ?? 0)) + (phone ? 8 : 28);
  const left = phone ? 8 : (box('.rail')?.right ?? 0) + 8;
  const right = (box('.tools')?.left ?? window.innerWidth) - 8;
  const dy = Math.max(0, top - p.top);
  const dx = p.left < left ? left - p.left : Math.min(0, Math.max(right - p.right, left - p.left));
  if (dx || dy) map.panBy([-dx, -dy], { duration: 350 });
}

export class AlertsLayer {
  private map: MlMap;
  private data: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
  private live: GeoJSON.Feature[] = [];
  /** the archive's, shown in place of today's (null: today's) */
  private past: GeoJSON.Feature[] | null = null;
  /** each warning's full text by id, kept out of the map source (it would be tiled) */
  private texts = new Map<string, WarningText>();
  private timer?: number;
  visible = true;
  onUpdate?: (count: number, severe: number) => void;

  constructor(map: MlMap) {
    this.map = map;
  }

  attach(beforeId?: string): void {
    const map = this.map;
    if (!map.getSource(ALERT_SOURCE)) map.addSource(ALERT_SOURCE, { type: 'geojson', data: this.data });
    const color: maplibregl.ExpressionSpecification = ['coalesce', ['get', 'color'], '#cccccc'];
    const only = (l: number): maplibregl.FilterSpecification => ['==', ['get', 'level'], l];
    for (const l of LEVELS)
      if (!map.getLayer(FILL(l)))
        map.addLayer(
          { id: FILL(l), type: 'fill', source: ALERT_SOURCE, filter: only(l), paint: { 'fill-color': color, 'fill-opacity': 0.05, 'fill-opacity-transition': { duration: 0 } } },
          beforeId,
        );
    for (const l of LEVELS)
      if (!map.getLayer(GLOW_OUTER(l)))
        map.addLayer(
          {
            id: GLOW_OUTER(l),
            type: 'line',
            source: ALERT_SOURCE,
            filter: only(l),
            layout: { 'line-join': 'round', 'line-cap': 'round' },
            paint: {
              'line-color': color,
              'line-width': 14,
              'line-blur': 12,
              'line-opacity': 0.3,
              'line-opacity-transition': { duration: 0 },
              'line-width-transition': { duration: 0 },
              'line-blur-transition': { duration: 0 },
            },
          },
          beforeId,
        );
    for (const l of LEVELS)
      if (!map.getLayer(GLOW_INNER(l)))
        map.addLayer(
          {
            id: GLOW_INNER(l),
            type: 'line',
            source: ALERT_SOURCE,
            filter: only(l),
            layout: { 'line-join': 'round', 'line-cap': 'round' },
            paint: { 'line-color': color, 'line-width': 5, 'line-blur': 3, 'line-opacity': 0.6, 'line-opacity-transition': { duration: 0 } },
          },
          beforeId,
        );
    if (!map.getLayer(LINE))
      map.addLayer(
        {
          id: LINE,
          type: 'line',
          source: ALERT_SOURCE,
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: {
            'line-color': ['interpolate', ['linear'], ['get', 'level'], 0, color, 2, ['to-color', '#ffe1e6']],
            'line-width': ['match', ['get', 'level'], 2, 2.2, 1, 1.8, 1.1],
          },
        },
        beforeId,
      );
    this.applyVisibility();
    this.animate();
  }

  // Glow & pulse: paint properties are updated ~30 times a second while visible.
  private raf = 0;
  private lastTick = 0;
  private animate = () => {
    cancelAnimationFrame(this.raf);
    const step = (t: number) => {
      this.raf = requestAnimationFrame(step);
      if (!this.visible || document.hidden || !this.data.features.length || t - this.lastTick < 33) return;
      // every pulse step repaints the whole map (ocean, clouds, night): only
      // pulse while a warning is on screen
      if (!this.inView()) return;
      this.lastTick = t;
      const map = this.map;
      if (!map.getLayer(GLOW_OUTER(2))) return;
      const fast = 0.5 + 0.5 * Math.sin((t / 1000) * Math.PI * 2 / 1.1);
      const slow = 0.5 + 0.5 * Math.sin((t / 1000) * Math.PI * 2 / 2.8);
      // per level: [most dangerous, storm-based, the rest]
      const by = (a: number, b: number, c: number) => [c, b, a];
      const set = (id: (l: number) => string, prop: keyof maplibregl.AllPaintProperties, v: number[]) => {
        for (const l of LEVELS) map.setPaintProperty(id(l), prop, v[l]);
      };
      set(GLOW_OUTER, 'line-opacity', by(0.45 + 0.55 * fast, 0.35 + 0.5 * slow, 0.25 + 0.35 * slow));
      set(GLOW_OUTER, 'line-width', by(14 + 18 * fast, 12 + 12 * slow, 9 + 7 * slow));
      set(GLOW_OUTER, 'line-blur', by(12 + 14 * fast, 10 + 9 * slow, 8 + 5 * slow));
      set(GLOW_INNER, 'line-opacity', by(0.6 + 0.4 * fast, 0.5 + 0.35 * slow, 0.35 + 0.25 * slow));
      set(FILL, 'fill-opacity', by(0.08 + 0.16 * fast, 0.05 + 0.08 * slow, 0.03 + 0.04 * slow));
    };
    this.raf = requestAnimationFrame(step);
  };

  /** bounding boxes of the warnings [w, s, e, n], for the on-screen test */
  private boxes: number[][] = [];
  private inView(): boolean {
    const map = this.map;
    if (map.getZoom() < 4.5) return true; // (the globe: bounds aren't a box)
    let b: maplibregl.LngLatBounds;
    try {
      b = map.getBounds();
    } catch {
      return true;
    }
    const w = b.getWest(), e = b.getEast(), s = b.getSouth(), n = b.getNorth();
    return this.boxes.some((x) => x[0] <= e && x[2] >= w && x[1] <= n && x[3] >= s);
  }

  start(): void {
    this.refresh();
    this.timer = window.setInterval(() => this.refresh(), 120000);
    const map = this.map;
    map.on('click', FILLS, (e) => {
      if (e.defaultPrevented) return;
      const f = e.features?.[0];
      if (!f) return;
      e.preventDefault(); // (so what's drawn under it doesn't open a popup too)
      const p = f.properties as Record<string, string>;
      // (looked up now: a refresh may drop the warning while its popup is open)
      let text = this.texts.get(p.id);
      const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
      const list = () => (text?.facts ?? []).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
      const facts = list();
      const html = `<div class="popup"><div class="popup-title" style="--c:${p.color}">${p.event}</div>
        <div class="popup-sub">${p.sender ?? ''}</div>
        ${facts ? `<dl class="popup-facts">${facts}</dl>` : `<div class="popup-body">${esc(p.headline ?? '')}</div>`}
        <div class="popup-meta">Expires ${new Date(p.expires).toLocaleString([], { hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' })}</div>
        <button type="button" class="traffic-follow">Read full warning</button></div>`;
      const pop = new maplibregl.Popup({ closeButton: true, maxWidth: '320px', className: 'wx-popup', anchor: 'bottom' }).setLngLat(e.lngLat).setHTML(html).addTo(map);
      const btn = pop.getElement().querySelector<HTMLButtonElement>('.traffic-follow')!;
      btn.onclick = () => text && showWarning(text);
      if (!text && p.tag) {
        // from the archive: its text is fetched when it's asked for
        btn.disabled = true;
        readProduct(p)
          .then((w) => {
            text = w;
            btn.disabled = false;
            const body = pop.getElement()?.querySelector('.popup-body');
            if (!body || !w.facts.length) return;
            const dl = document.createElement('dl');
            dl.className = 'popup-facts';
            dl.innerHTML = list();
            body.replaceWith(dl);
            clearOfPanels(map, pop.getElement());
          })
          .catch(() => btn.remove());
      } else if (!text) btn.remove();
      clearOfPanels(map, pop.getElement());
    });
    map.on('mouseenter', FILLS, () => (map.getCanvas().style.cursor = 'pointer'));
    map.on('mouseleave', FILLS, () => (map.getCanvas().style.cursor = ''));
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    cancelAnimationFrame(this.raf);
  }

  async refresh(): Promise<void> {
    try {
      const res = await fetch('https://api.weather.gov/alerts/active?status=actual', {
        headers: { Accept: 'application/geo+json' },
      });
      const j = await res.json();
      const texts = new Map<string, WarningText>();
      const features = (j.features as GeoJSON.Feature[])
        .filter((f) => f.geometry)
        .map((f) => {
          const p = f.properties as Record<string, string>;
          const color = COLORS[p.event] ?? '#9fb3c8';
          texts.set(p.id, readWarning(p, color));
          return {
            type: 'Feature' as const,
            geometry: f.geometry,
            properties: {
              id: p.id,
              event: p.event,
              headline: p.headline,
              sender: p.senderName,
              expires: p.expires ?? p.ends,
              color,
              major: /Tornado|Severe Thunderstorm|Flash Flood|Extreme Wind|Snow Squall/.test(p.event),
              level: levelFor(p.event),
            },
          };
        })
        // draw the most significant on top
        .sort((a, b) => a.properties.level - b.properties.level);
      this.texts = texts;
      this.live = features;
      if (!this.past) this.put(features);
    } catch {
      /* network hiccup: keep last data */
    }
  }

  /** the archive: those in force at the time shown, in place of today's (null: back to today's) */
  setPast(list: GeoJSON.Feature[] | null) {
    const was = this.past;
    this.past = list;
    if (list ? !was || list.length !== was.length || list.some((f, i) => f !== was[i]) : was) this.put(list ?? this.live);
  }

  private put(features: GeoJSON.Feature[]) {
    this.data = { type: 'FeatureCollection', features };
    this.boxes = features.map((f) => bbox(f.geometry));
    (this.map.getSource(ALERT_SOURCE) as GeoJSONSource | undefined)?.setData(this.data);
    this.onUpdate?.(features.length, features.filter((f) => f.properties!.level >= 1).length);
  }

  setVisible(v: boolean): void {
    this.visible = v;
    this.applyVisibility();
  }

  private applyVisibility() {
    for (const id of ALL) if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', this.visible ? 'visible' : 'none');
  }
}

function bbox(g: GeoJSON.Geometry): number[] {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = (c: unknown): void => {
    if (typeof (c as number[])[0] === 'number') {
      const [x, y] = c as number[];
      if (x < b[0]) b[0] = x;
      if (y < b[1]) b[1] = y;
      if (x > b[2]) b[2] = x;
      if (y > b[3]) b[3] = y;
    } else for (const k of c as unknown[]) walk(k);
  };
  if (g.type === 'GeometryCollection') for (const x of g.geometries) {
    const y = bbox(x);
    b[0] = Math.min(b[0], y[0]); b[1] = Math.min(b[1], y[1]); b[2] = Math.max(b[2], y[2]); b[3] = Math.max(b[3], y[3]);
  }
  else walk(g.coordinates);
  return b;
}
