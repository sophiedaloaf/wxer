// Active NWS warnings with polygons (storm-based warnings) from api.weather.gov.
import * as maplibregl from 'maplibre-gl';
import { type Map as MlMap, type GeoJSONSource } from 'maplibre-gl';

const COLORS: Record<string, string> = {
  'Tornado Warning': '#ff1f3d',
  'Severe Thunderstorm Warning': '#ffb000',
  'Flash Flood Warning': '#19e07a',
  'Flood Warning': '#00b35c',
  'Special Marine Warning': '#ff9f7a',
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
const FILL = 'nws-alerts-fill';
const LINE = 'nws-alerts-line';
const GLOW_OUTER = 'nws-alerts-glow-outer';
const GLOW_INNER = 'nws-alerts-glow-inner';
const ALL = [FILL, GLOW_OUTER, GLOW_INNER, LINE];

/** 2 = most dangerous (fast, strong pulse), 1 = storm-based warnings, 0 = everything else */
function levelFor(event: string): number {
  if (/Tornado Warning|Extreme Wind|Tornado Emergency/.test(event)) return 2;
  if (/Severe Thunderstorm Warning|Flash Flood Warning|Snow Squall|Special Marine|Dust Storm Warning/.test(event)) return 1;
  return 0;
}

export class AlertsLayer {
  private map: MlMap;
  private data: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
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
    if (!map.getLayer(FILL))
      map.addLayer({ id: FILL, type: 'fill', source: ALERT_SOURCE, paint: { 'fill-color': color, 'fill-opacity': 0.05, 'fill-opacity-transition': { duration: 0 } } }, beforeId);
    if (!map.getLayer(GLOW_OUTER))
      map.addLayer(
        {
          id: GLOW_OUTER,
          type: 'line',
          source: ALERT_SOURCE,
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
    if (!map.getLayer(GLOW_INNER))
      map.addLayer(
        {
          id: GLOW_INNER,
          type: 'line',
          source: ALERT_SOURCE,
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
      this.lastTick = t;
      const map = this.map;
      if (!map.getLayer(GLOW_OUTER)) return;
      const fast = 0.5 + 0.5 * Math.sin((t / 1000) * Math.PI * 2 / 1.1);
      const slow = 0.5 + 0.5 * Math.sin((t / 1000) * Math.PI * 2 / 2.8);
      const by = (a: number, b: number, c: number): maplibregl.ExpressionSpecification => ['match', ['get', 'level'], 2, a, 1, b, c];
      map.setPaintProperty(GLOW_OUTER, 'line-opacity', by(0.45 + 0.55 * fast, 0.35 + 0.5 * slow, 0.25 + 0.35 * slow));
      const w = by(14 + 18 * fast, 12 + 12 * slow, 9 + 7 * slow);
      map.setPaintProperty(GLOW_OUTER, 'line-width', w);
      map.setPaintProperty(GLOW_OUTER, 'line-blur', by(12 + 14 * fast, 10 + 9 * slow, 8 + 5 * slow));
      map.setPaintProperty(GLOW_INNER, 'line-opacity', by(0.6 + 0.4 * fast, 0.5 + 0.35 * slow, 0.35 + 0.25 * slow));
      map.setPaintProperty(FILL, 'fill-opacity', by(0.08 + 0.16 * fast, 0.05 + 0.08 * slow, 0.03 + 0.04 * slow));
    };
    this.raf = requestAnimationFrame(step);
  };

  start(): void {
    this.refresh();
    this.timer = window.setInterval(() => this.refresh(), 120000);
    const map = this.map;
    map.on('click', FILL, (e) => {
      const f = e.features?.[0];
      if (!f) return;
      const p = f.properties as Record<string, string>;
      const html = `<div class="popup"><div class="popup-title" style="--c:${p.color}">${p.event}</div>
        <div class="popup-sub">${p.sender ?? ''}</div>
        <div class="popup-body">${(p.headline ?? '').replace(/</g, '&lt;')}</div>
        <div class="popup-meta">Expires ${new Date(p.expires).toLocaleString([], { hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' })}</div></div>`;
      new maplibregl.Popup({ closeButton: true, maxWidth: '320px', className: 'wx-popup' }).setLngLat(e.lngLat).setHTML(html).addTo(map);
    });
    map.on('mouseenter', FILL, () => (map.getCanvas().style.cursor = 'pointer'));
    map.on('mouseleave', FILL, () => (map.getCanvas().style.cursor = ''));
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
      const features = (j.features as GeoJSON.Feature[])
        .filter((f) => f.geometry)
        .map((f) => {
          const p = f.properties as Record<string, string>;
          return {
            type: 'Feature' as const,
            geometry: f.geometry,
            properties: {
              event: p.event,
              headline: p.headline,
              sender: p.senderName,
              expires: p.expires ?? p.ends,
              color: COLORS[p.event] ?? '#9fb3c8',
              major: /Tornado|Severe Thunderstorm|Flash Flood|Extreme Wind|Snow Squall/.test(p.event),
              level: levelFor(p.event),
            },
          };
        })
        // draw the most significant on top
        .sort((a, b) => a.properties.level - b.properties.level);
      this.data = { type: 'FeatureCollection', features };
      (this.map.getSource(ALERT_SOURCE) as GeoJSONSource | undefined)?.setData(this.data);
      this.onUpdate?.(features.length, features.filter((f) => f.properties.level >= 1).length);
    } catch {
      /* network hiccup: keep last data */
    }
  }

  setVisible(v: boolean): void {
    this.visible = v;
    this.applyVisibility();
  }

  private applyVisibility() {
    for (const id of ALL) if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', this.visible ? 'visible' : 'none');
  }
}
