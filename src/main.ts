import { Lightning } from './lightning/engine.ts';
import { OceanLayer } from './ocean/OceanLayer.ts';
import { gpuName, guessTier, profile, type GfxSetting } from './gfx.ts';
import { GLOBE_PROJECTION } from './render/globe.ts';
import { NIGHT_LIGHTS_SOURCE, NightLayer } from './render/NightLayer.ts';
import { sunEcef } from './sun.ts';
import { VolumeLayer, echoTop as echoTopKm, type VolumeStyle } from './render/VolumeLayer.ts';
import { VolumePlayer } from './level2/player.ts';
import { PrepClient } from './level2/prepClient.ts';
import { Level2Loader, listVolumes, type VolumeKey } from './level2/loader.ts';
import { FIELDS, volumeLut, maskLut, shellLevels } from './level2/style.ts';
import { computeSection, drawSection, type SectionResult } from './ui/section.ts';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { type GeoJSONSource, type StyleSpecification } from 'maplibre-gl';
import sitesJson from './data/sites.json';
import { DecoderPool } from './data/decoder.ts';
import { availableProducts, listScans, type Scan } from './data/s3.ts';
import { RadarLayer, sampleFrame, type RenderFrame, type GridFrame } from './render/RadarLayer.ts';
import type { L3Product } from './level3/parse.ts';
import { PRODUCTS, PRODUCT_BY_ID, buildColorLut, buildValueLut, formatValue, type ValueLut } from './level3/products.ts';
import { SCALES, cssGradient, colorAt, legendPos } from './level3/colors.ts';
import { RasterFrames } from './layers/rasterFrames.ts';
import { MOSAICS, mosaicFrame, mosaicLegendUrl, mosaicTimes, iemCompositeFrame, iemCompositeTimes, hrrrRun, hrrrFrame } from './layers/sources.ts';
import { AlertsLayer } from './layers/alerts.ts';
import type { NowcastRequest, NowcastResult } from './nowcast/nowcast.worker.ts';

// ---------------------------------------------------------------------------
// Types & state

interface Site {
  id: string;
  name: string;
  lat: number;
  lon: number;
}
type FrameKind = 'obs' | 'nowcast' | 'hrrr';
interface TFrame {
  time: number;
  kind: FrameKind;
  key: string;
  status: 'pending' | 'ok' | 'err';
  url?: string;
  rasterIndex?: number;
}

const SITES = (sitesJson as Site[]).filter((s) => !s.id.startsWith('T') || s.id === 'TJUA');
const SITE_BY_ID = new Map(SITES.map((s) => [s.id, s]));

const state = {
  mode: 'mosaic' as 'mosaic' | 'site',
  site: null as Site | null,
  product: 'N0B',
  mosaic: 'bref',
  hours: 1,
  archiveEnd: null as number | null,
  obs: [] as TFrame[],
  forecast: [] as TFrame[],
  index: -1,
  playing: false,
  fps: 6,
  available: new Set<string>(),
  model: 'nowcast' as 'nowcast' | 'hrrr',
  forecastKind: null as null | 'nowcast' | 'hrrr',
  opacity: 0.9,
  toggles: { alerts: true, sites: true, sweep: true, underlay: false, rings: true, lightning: true, ocean: true, daynight: true },
  basemap: 'satellite' as 'light' | 'satellite',
  terrain3d: false,
  exag: 1.5,
  radarZ: 'beam' as 'beam' | 'ground',
  generation: 0,
};

const valueLuts = new Map<string, ValueLut>();
const decoder = new DecoderPool();
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------------------------------------------------------------------------
// Map

const BASEMAPS: Record<string, string | StyleSpecification | (() => Promise<StyleSpecification>)> = {
  light: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
  // Keyless: EOX Sentinel-2 cloudless (one mosaic at every zoom) under the labels and
  // boundaries of CARTO's dark vector style (same keyless tiles as the dark basemap).
  // Not USGS National Map imagery: it switches from a brown global mosaic to NAIP
  // aerials at z9, a visible change of imagery while zooming (and in tilted views).
  satellite: async () => {
    const base = (await (await fetch('https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json')).json()) as StyleSpecification;
    const keep = base.layers.filter((l) => l.type === 'symbol' || (l.type === 'line' && /boundary|admin/i.test(l.id)));
    return {
      ...base,
      sources: {
        ...base.sources,
        imagery: {
          type: 'raster',
          tiles: ['https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/{z}/{y}/{x}.jpg'],
          tileSize: 256,
          maxzoom: 14, // 10 m imagery: deeper zooms stretch these rather than switch sources
          attribution:
            '<a href="https://s2maps.eu" target="_blank">Sentinel-2 cloudless</a> by EOX IT Services GmbH (contains modified Copernicus Sentinel data 2020)',
        },
      },
      layers: [
        { id: 'imagery', type: 'raster', source: 'imagery', paint: { 'raster-saturation': -0.2, 'raster-brightness-max': 0.72 } },
        ...keep,
      ],
    };
  },
};

maplibregl.setWorkerUrl(maplibreWorkerUrl);

// Start on the satellite map (with the globe), built before the map so there's no
// flash of another style; the light map if its pieces can't be fetched.
const initialStyle: string | StyleSpecification = await (async () => {
  try {
    const st = await (BASEMAPS.satellite as () => Promise<StyleSpecification>)();
    return { ...st, projection: GLOBE_PROJECTION as unknown as maplibregl.ProjectionSpecification };
  } catch {
    state.basemap = 'light';
    return BASEMAPS.light as string;
  }
})();

const map = new maplibregl.Map({
  container: 'map',
  style: initialStyle,
  center: [-96.5, 38.6],
  zoom: 3.9,
  minZoom: 1.5,
  maxZoom: 15,
  maxPitch: 78,
  attributionControl: false,
  hash: false,
  canvasContextAttributes: { antialias: false },
});
map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
for (const b of document.querySelectorAll<HTMLElement>('#basemap-seg button')) b.classList.toggle('active', b.dataset.v === state.basemap);

// Rotate/tilt are always available (right-drag, ctrl-drag, two-finger drag);
// tilting the map switches to 3D by itself (see set3D below).

const radar = new RadarLayer('radar');
const volumeLayer = new VolumeLayer();
if (import.meta.env.DEV) Object.assign(window, { __map: map, __vol: volumeLayer });
const labelBefore = () => {
  const layers = map.getStyle()?.layers ?? [];
  return layers.find((l) => l.type === 'symbol' || l.id === 'labels')?.id;
};
const belowRadar = () => (map.getLayer('radar') ? 'radar' : labelBefore());
const mosaicFrames = new RasterFrames(map, 'mosaic', belowRadar, { window: 30, maxzoom: 10 });
const hrrrFrames = new RasterFrames(map, 'hrrr', belowRadar, { window: 4, maxzoom: 9, resampling: 'linear' });
const alerts = new AlertsLayer(map);
const lightning = new Lightning(map, volumeLayer);
const ocean = new OceanLayer();
const night = new NightLayer();
let oceanSummary = '';
ocean.onSummary = (t) => {
  if (t === oceanSummary) return;
  oceanSummary = t;
  renderToggles();
};
lightning.onFlashes = (list) => ocean.setFlashes(list);
if (import.meta.env.DEV) Object.assign(window, { __ocean: ocean, __night: night });
let lightningCount = 0;
lightning.onCount = (n) => {
  lightningCount = n;
  renderToggles();
};
let alertCount = 0;
alerts.onUpdate = (n, severe) => {
  alertCount = n;
  renderToggles();
  const badge = $('warn-count');
  badge.textContent = String(severe || n);
  badge.title = `${severe} severe · ${n} total warnings`;
  badge.classList.toggle('hidden', !n || !state.toggles.alerts);
  badge.classList.toggle('severe', severe > 0);
};

/** The animated sea goes right above the basemap's water fill (or satellite imagery). */
function attachOcean() {
  // The ocean finds the water on screen: ocean-pre captures the map so far, ocean-key
  // paints the basemap's water in key colours, and ocean turns the difference into the
  // animated sea. All three go above the water fill, the satellite imagery and the
  // terrain's hillshade (its relief would otherwise show the sea floor through the waves).
  for (const id of [ocean.id, ocean.keyId, ocean.pre.id, night.id, night.roadsId, night.lightsId, night.pre.id]) if (map.getLayer(id)) map.removeLayer(id);
  const layers = map.getStyle().layers;
  let at = -1;
  let source: string | undefined;
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i];
    const sl = 'source-layer' in l ? l['source-layer'] : undefined;
    if (sl === 'water' && 'source' in l && typeof l.source === 'string') source ??= l.source;
    if ((l.type === 'fill' && sl === 'water') || l.id === 'imagery' || l.id === 'hillshade') at = i;
  }
  const before = layers[Math.max(at, 0) + 1]?.id;
  // day and night (satellite only: the light map is a plain cartographic one), under
  // the sea so the ocean shades over the night-lit imagery
  if (state.basemap === 'satellite') {
    try {
      if (!map.getSource(night.lightsSource)) map.addSource(night.lightsSource, NIGHT_LIGHTS_SOURCE);
      map.addLayer(night.pre, before);
      map.addLayer(night.lightsLayer(), before);
      if (source) map.addLayer(night.roadsLayer(source), before);
      map.addLayer(night, before);
    } catch (e) {
      // never take the sea (or the rest of the map) down with it
      console.error('day/night layer failed', e);
      for (const id of [night.id, night.roadsId, night.lightsId, night.pre.id]) if (map.getLayer(id)) map.removeLayer(id);
    }
  }
  if (!source) return;
  ocean.basemap = state.basemap;
  map.addLayer(ocean.pre, before);
  map.addLayer(ocean.keyLayer(source), before);
  map.addLayer(ocean, before);
}

// The sky: the horizon colours for tilted 3D views, and the atmosphere's glow around the
// globe when zoomed out (it fades as the globe flattens into the map)
function applySky() {
  const light = state.basemap === 'light';
  map.setSky({
    'sky-color': light ? '#cfd8e6' : '#0c0e13',
    'horizon-color': light ? '#eef2f7' : '#262a33',
    'fog-color': light ? '#e9edf2' : '#141416',
    'fog-ground-blend': 0.55,
    'horizon-fog-blend': 0.75,
    'sky-horizon-blend': 0.6,
    'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 0.9, 4.5, 0.75, 6.5, 0],
  });
}

// The atmosphere around the globe is lit by the real sun: MapLibre's sky takes it from
// the style's light, anchored to the map (a direction fixed to the Earth). Its frame is
// MapLibre's planet frame: x → (0°, 90°E), y → north pole, z → (0°, 0°); the light's
// position is spherical [radius, azimuthal, polar] of the direction from the sun.
let atmoSunAt = -Infinity;
let atmoSunKey = '';
function updateAtmosphereSun(force = false) {
  const t = night.time;
  if (!force && Math.abs(t - atmoSunAt) < 60000) return;
  atmoSunAt = t;
  const real = state.toggles.daynight && state.basemap === 'satellite';
  let az = 210, polar = 30;
  if (real) {
    const e = sunEcef(t); // x → (0,0), y → (0,90E), z → north
    const v = [-e[1], -e[2], -e[0]]; // minus the sun direction, in the planet frame
    polar = (Math.acos(Math.max(-1, Math.min(1, v[2]))) * 180) / Math.PI;
    az = (Math.atan2(v[1], v[0]) * 180) / Math.PI - 90;
    az = ((az % 360) + 360) % 360;
  }
  const key = `${az.toFixed(2)}|${polar.toFixed(2)}|${real}`;
  if (key === atmoSunKey && !force) return;
  if (!map.isStyleLoaded()) return;
  atmoSunKey = key;
  map.setLight({ anchor: real ? 'map' : 'viewport', position: [1.5, az, polar] });
}

function attachLayers() {
  // a style switch resets the projection and sky: globe when zoomed out, flat close up
  // (setStyle carries it in the style itself; set it here only when it's missing, as on
  // first load: changing projection while a style's sources start loading can leave a
  // raster source, the satellite imagery, never requesting tiles)
  const proj = map.getProjection() as { type?: unknown } | undefined;
  if (JSON.stringify(proj?.type) !== JSON.stringify(GLOBE_PROJECTION.type))
    map.setProjection(GLOBE_PROJECTION as unknown as maplibregl.ProjectionSpecification);
  applySky();
  ocean.realSun = state.toggles.daynight && state.basemap === 'satellite';
  updateAtmosphereSun(true);
  attachOcean();
  const before = labelBefore();
  // A style switch carries custom layers over at the bottom of the new style, under
  // its opaque base (satellite imagery, background): put them back in place.
  if (!map.getLayer('radar')) map.addLayer(radar, before);
  else map.moveLayer('radar', before);
  mosaicFrames.reattach();
  hrrrFrames.reattach();
  alerts.attach();
  lightning.attach();
  if (!map.getLayer(volumeLayer.id)) map.addLayer(volumeLayer);
  else map.moveLayer(volumeLayer.id);
  if (!map.getSource('xs')) map.addSource('xs', { type: 'geojson', data: emptyFC() });
  if (!map.getLayer('xs-glow'))
    map.addLayer({ id: 'xs-glow', type: 'line', source: 'xs', paint: { 'line-color': '#f27fd2', 'line-width': 9, 'line-blur': 7, 'line-opacity': 0.55 } });
  if (!map.getLayer('xs-line'))
    map.addLayer({ id: 'xs-line', type: 'line', source: 'xs', paint: { 'line-color': '#ffd6f4', 'line-width': 2 } });

  if (!map.getSource('rings')) map.addSource('rings', { type: 'geojson', data: emptyFC() });
  if (!map.getLayer('rings'))
    map.addLayer({
      id: 'rings',
      type: 'line',
      source: 'rings',
      paint: { 'line-color': '#ffffff', 'line-opacity': 0.18, 'line-width': 1, 'line-dasharray': [2, 3] },
    });
  if (!map.getSource('vectors')) map.addSource('vectors', { type: 'geojson', data: emptyFC() });
  if (!map.getLayer('vectors'))
    map.addLayer({
      id: 'vectors',
      type: 'line',
      source: 'vectors',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#f2f6ff', 'line-width': 1.6, 'line-opacity': 0.85 },
    });
  if (!map.getSource('sites'))
    map.addSource('sites', {
      type: 'geojson',
      data: {
        type: 'FeatureCollection',
        features: SITES.map((s) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
          properties: { id: s.id, name: s.name },
        })),
      },
    });
  if (!map.getLayer('sites-dot'))
    map.addLayer({
      id: 'sites-dot',
      type: 'circle',
      source: 'sites',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 3, 8, 5.5],
        'circle-color': ['case', ['==', ['get', 'id'], state.site?.id ?? ''], '#ffffff', '#151515'],
        'circle-stroke-color': ['case', ['==', ['get', 'id'], state.site?.id ?? ''], '#151515', '#9a9aa0'],
        'circle-stroke-width': 1.5,
      },
    });
  if (!map.getLayer('sites-label'))
    map.addLayer({
      id: 'sites-label',
      type: 'symbol',
      source: 'sites',
      minzoom: 4.5,
      layout: {
        'text-field': ['get', 'id'],
        'text-font': ['Montserrat SemiBold'],
        'text-size': 11,
        'text-offset': [0, 1.1],
        'text-anchor': 'top',
      },
      paint: { 'text-color': '#d6d6da', 'text-halo-color': '#121212', 'text-halo-width': 1.4 },
    });
  // The volume goes last. With 3D terrain, MapLibre paints flat layers (rings,
  // vectors, cross-section line) onto the terrain in an extra pass; one after the
  // volume would redraw the fogged terrain over the clouds toward the horizon.
  map.moveLayer(volumeLayer.id);
  applyToggles();
  updateRings();
  apply3D(false);
  showIndex(state.index);
}

function emptyFC(): GeoJSON.FeatureCollection {
  return { type: 'FeatureCollection', features: [] };
}

map.on('style.load', attachLayers);
map.on('load', () => {
  alerts.start();
  boot();
});

map.on('click', 'sites-dot', (e) => {
  const id = e.features?.[0]?.properties?.id as string | undefined;
  const s = id ? SITE_BY_ID.get(id) : undefined;
  if (s) selectSite(s, false);
});
map.on('mouseenter', 'sites-dot', () => (map.getCanvas().style.cursor = 'pointer'));
map.on('mouseleave', 'sites-dot', () => (map.getCanvas().style.cursor = ''));

// ---------------------------------------------------------------------------
// Geometry helpers

function destination(lat: number, lon: number, bearingDeg: number, distKm: number): [number, number] {
  const R = 6371;
  const d = distKm / R;
  const b = (bearingDeg * Math.PI) / 180;
  const p1 = (lat * Math.PI) / 180;
  const l1 = (lon * Math.PI) / 180;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [(l2 * 180) / Math.PI, (p2 * 180) / Math.PI];
}

function offsetToLngLat(site: { lat: number; lon: number }, xKm: number, yKm: number): [number, number] {
  const dist = Math.hypot(xKm, yKm);
  const brg = (Math.atan2(xKm, yKm) * 180) / Math.PI;
  return destination(site.lat, site.lon, brg, dist);
}

function updateRings() {
  const src = map.getSource('rings') as GeoJSONSource | undefined;
  if (!src) return;
  if (state.mode !== 'site' || !state.site || !state.toggles.rings) {
    src.setData(emptyFC());
    return;
  }
  const s = state.site;
  const features: GeoJSON.Feature[] = [];
  for (const km of [50, 100, 150, 200, 300, 400]) {
    const coords: [number, number][] = [];
    for (let a = 0; a <= 360; a += 3) coords.push(destination(s.lat, s.lon, a, km));
    features.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { km } });
  }
  src.setData({ type: 'FeatureCollection', features });
}

// ---------------------------------------------------------------------------
// UI: panels

const FAMILIES = (() => {
  const fam = new Map<string, { name: string; group: string; res: string; ids: { id: string; tilt?: string }[]; order: number }>();
  for (const p of [...PRODUCTS].sort((a, b) => a.order - b.order)) {
    const k = p.name;
    if (!fam.has(k)) fam.set(k, { name: p.name, group: p.group, res: p.res, ids: [], order: p.order });
    fam.get(k)!.ids.push({ id: p.id, tilt: p.tilt });
  }
  return [...fam.values()];
})();
const GROUP_ORDER = ['Reflectivity', 'Velocity', 'Dual-Pol', 'Storm', 'Precipitation'];
const GROUP_DOT: Record<string, string> = {
  Reflectivity: 'yellow',
  Velocity: 'green',
  'Dual-Pol': 'blue',
  Storm: 'pink',
  Precipitation: 'violet',
};

function renderSiteProducts() {
  const el = $('site-products');
  if (!state.site) {
    el.innerHTML = `<div class="empty-note">Pick a radar on the map or search above to load its full Level III product suite.</div>`;
    return;
  }
  const html: string[] = [];
  for (const g of GROUP_ORDER) {
    const fams = FAMILIES.filter((f) => f.group === g);
    const anyAvail = fams.some((f) => f.ids.some((i) => state.available.has(i.id)));
    if (!anyAvail && state.available.size) continue;
    html.push(`<div class="group"><span class="dot ${GROUP_DOT[g]}"></span>${g}</div>`);
    for (const f of fams) {
      const avail = f.ids.filter((i) => state.available.has(i.id));
      if (state.available.size && !avail.length) continue;
      const active = f.ids.some((i) => i.id === state.product);
      const first = avail[0]?.id ?? f.ids[0].id;
      const tilts =
        f.ids.length > 1
          ? `<div class="tilts">${f.ids
              .map(
                (i) =>
                  `<span class="tilt ${i.id === state.product ? 'active' : ''} ${state.available.size && !state.available.has(i.id) ? 'na' : ''}" data-id="${i.id}" title="${i.id}">${i.tilt}</span>`,
              )
              .join('')}</div>`
          : '';
      html.push(
        `<button class="prod ${active ? 'active' : ''}" data-id="${active ? state.product : first}">
          <span class="prod-name"><span>${f.name}</span><span class="prod-res">${f.res}</span></span>${tilts}</button>`,
      );
    }
  }
  el.innerHTML = html.join('') || `<div class="empty-note">Loading products…</div>`;
  updateProductsMeta();
}

$('site-products').addEventListener('click', (e) => {
  const t = (e.target as HTMLElement).closest<HTMLElement>('[data-id]');
  if (t) selectProduct(t.dataset.id!);
});

function updateProductsMeta() {
  $('products-meta').textContent =
    state.mode === 'mosaic' ? `${MOSAICS.length} mosaics` : state.available.size ? `${state.available.size} available` : '';
}

function renderMosaicProducts() {
  $('mosaic-products').innerHTML =
    `<div class="group"><span class="dot yellow"></span>NWS national mosaics</div>` +
    MOSAICS.map(
      (m) =>
        `<button class="prod ${m.id === state.mosaic ? 'active' : ''}" data-m="${m.id}" ${state.archiveEnd && m.id !== 'bref' ? 'disabled style="opacity:.35"' : ''}>
          <span class="prod-name"><span>${m.name}</span><span class="prod-res">${state.archiveEnd ? 'IEM archive' : 'CONUS · 1 km'}</span></span></button>`,
    ).join('') +
    `<div class="empty-note">Zoom in and click any radar dot for full-resolution single-site products.</div>`;
}
$('mosaic-products').addEventListener('click', (e) => {
  const t = (e.target as HTMLElement).closest<HTMLElement>('[data-m]');
  if (!t) return;
  state.mosaic = t.dataset.m!;
  renderMosaicProducts();
  writeHash();
  loadTimeline();
});

function setMode(mode: 'mosaic' | 'site') {
  if (mode === 'mosaic' && vol.on) setVolumeOn(false);
  state.mode = mode;
  underlayKey = '';
  for (const b of $('source-seg').querySelectorAll('button')) b.classList.toggle('active', b.dataset.v === mode);
  $('mosaic-products').classList.toggle('hidden', mode !== 'mosaic');
  $('site-products').classList.toggle('hidden', mode !== 'site');
  updateProductsMeta();
  if (mode === 'site' && !state.site) {
    renderSiteProducts();
    toast('Click a radar site on the map, or search for one');
  }
  clearForecast();
  updateRings();
  renderToggles();
  writeHash();
  loadTimeline();
}
$('source-seg').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (b) setMode(b.dataset.v as 'mosaic' | 'site');
});

const TOGGLES: { key: keyof typeof state.toggles; label: string; meta?: () => string; siteOnly?: boolean }[] = [
  { key: 'alerts', label: 'NWS warnings', meta: () => (alertCount ? `${alertCount} active` : '') },
  { key: 'lightning', label: 'Lightning', meta: () => (lightningCount ? `${lightningCount} / 5 min · GOES` : 'GOES') },
  { key: 'daynight', label: 'Day & night', meta: () => (state.basemap === 'satellite' ? 'real sun · NASA night lights' : 'satellite map') },
  { key: 'ocean', label: 'Ocean waves', meta: () => (oceanSummary ? `${oceanSummary} · Open-Meteo` : 'Open-Meteo') },
  { key: 'sites', label: 'Radar sites' },
  { key: 'sweep', label: 'Live radar sweep', siteOnly: true },
  { key: 'underlay', label: 'National mosaic underlay', siteOnly: true },
  { key: 'rings', label: 'Range rings', siteOnly: true },
];
function renderToggles() {
  $('toggles').innerHTML = TOGGLES.filter((t) => !t.siteOnly || state.mode === 'site')
    .map(
      (t) =>
        `<div class="toggle ${state.toggles[t.key] ? 'on' : ''}" data-k="${t.key}"><span>${t.label}<span class="meta">${t.meta?.() ?? ''}</span></span><span class="switch"></span></div>`,
    )
    .join('');
}
$('toggles').addEventListener('click', (e) => {
  const t = (e.target as HTMLElement).closest<HTMLElement>('[data-k]');
  if (!t) return;
  const k = t.dataset.k as keyof typeof state.toggles;
  state.toggles[k] = !state.toggles[k];
  renderToggles();
  applyToggles();
  if (k === 'underlay') ensureUnderlay();
});
function applyToggles() {
  alerts.setVisible(state.toggles.alerts);
  ocean.on = state.toggles.ocean;
  night.on = state.toggles.daynight;
  ocean.realSun = state.toggles.daynight && state.basemap === 'satellite';
  updateAtmosphereSun(true);
  $('warn-count').classList.toggle('hidden', !state.toggles.alerts || !alertCount);
  for (const id of ['sites-dot', 'sites-label'])
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', state.toggles.sites ? 'visible' : 'none');
  updateRings();
  showIndex(state.index);
}

$<HTMLInputElement>('opacity').addEventListener('input', (e) => {
  state.opacity = +(e.target as HTMLInputElement).value;
  applyRadarOpacity();
  mosaicFrames.setOpacity(state.mode === 'mosaic' ? state.opacity : state.opacity * 0.55);
  hrrrFrames.setOpacity(state.opacity);
});

// Graphics quality: Auto picks a tier from the GPU's name (WebGL reports it; the user
// agent doesn't), then the ocean adapts its shading resolution to the frame rate.
let gfxSetting = (localStorage.getItem('wxer.gfx') as GfxSetting | null) ?? 'auto';
const gpu = gpuName(map.getCanvas().getContext('webgl2'));
function applyGfx() {
  const tier = gfxSetting === 'auto' ? guessTier(gpu) : gfxSetting;
  const p = profile(tier);
  if (Math.abs(map.getPixelRatio() - p.pixelRatio) > 0.01) map.setPixelRatio(p.pixelRatio);
  ocean.scale = p.ocean.scale;
  ocean.minScale = p.ocean.min;
  ocean.maxScale = p.ocean.max;
  ocean.fps = p.ocean.fps;
  for (const x of $('gfx-seg').querySelectorAll('button')) x.classList.toggle('active', (x as HTMLElement).dataset.v === gfxSetting);
  $('gfx-label').title = `${gpu || 'GPU unknown'} → ${tier}`;
  map.triggerRepaint();
}
$('gfx-seg').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b?.dataset.v) return;
  gfxSetting = b.dataset.v as GfxSetting;
  localStorage.setItem('wxer.gfx', gfxSetting);
  applyGfx();
});
applyGfx();

$('basemap-seg').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b || b.dataset.v === state.basemap) return;
  state.basemap = b.dataset.v as typeof state.basemap;
  for (const x of $('basemap-seg').querySelectorAll('button')) x.classList.toggle('active', x === b);
  setBasemap(state.basemap);
});

async function setBasemap(name: string) {
  const def = BASEMAPS[name];
  try {
    const style = typeof def === 'function' ? await def() : def;
    if (state.basemap !== name) return; // switched again meanwhile
    map.setStyle(style, { transformStyle: (_prev, next) => ({ ...next, projection: GLOBE_PROJECTION as unknown as maplibregl.ProjectionSpecification }) });
  } catch (e) {
    console.error(e);
    toast('Basemap unavailable');
  }
}

// ---------------------------------------------------------------------------
// Search

const searchInput = $<HTMLInputElement>('site-search');
const searchResults = $('search-results');
let searchSel = 0;
function runSearch() {
  const q = searchInput.value.trim().toLowerCase();
  if (!q) {
    searchResults.classList.remove('open');
    return;
  }
  const hits = SITES.filter((s) => s.id.toLowerCase().includes(q) || s.name.toLowerCase().includes(q)).slice(0, 12);
  searchSel = Math.min(searchSel, Math.max(0, hits.length - 1));
  searchResults.innerHTML = hits.length
    ? hits.map((s, i) => `<button data-id="${s.id}" class="${i === searchSel ? 'sel' : ''}"><b>${s.id}</b><span>${s.name}</span></button>`).join('')
    : `<div class="empty-note">No radar matches “${q}”</div>`;
  searchResults.classList.add('open');
}
searchInput.addEventListener('input', () => {
  searchSel = 0;
  runSearch();
});
searchInput.addEventListener('keydown', (e) => {
  const items = searchResults.querySelectorAll<HTMLElement>('button');
  if (e.key === 'ArrowDown') searchSel = Math.min(items.length - 1, searchSel + 1);
  else if (e.key === 'ArrowUp') searchSel = Math.max(0, searchSel - 1);
  else if (e.key === 'Enter' && items[searchSel]) {
    pickSearch(items[searchSel].dataset.id!);
    return;
  } else if (e.key === 'Escape') {
    searchInput.blur();
    searchResults.classList.remove('open');
    return;
  } else return;
  e.preventDefault();
  runSearch();
});
searchResults.addEventListener('mousedown', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-id]');
  if (b) pickSearch(b.dataset.id!);
});
searchInput.addEventListener('blur', () => setTimeout(() => searchResults.classList.remove('open'), 150));
function pickSearch(id: string) {
  const s = SITE_BY_ID.get(id);
  searchInput.value = '';
  searchResults.classList.remove('open');
  searchInput.blur();
  if (s) selectSite(s, true);
}

// ---------------------------------------------------------------------------
// Site / product selection

async function selectSite(site: Site, fly: boolean) {
  const changed = state.site?.id !== site.id;
  state.site = site;
  if (map.getLayer('sites-dot')) {
    map.setPaintProperty('sites-dot', 'circle-color', ['case', ['==', ['get', 'id'], site.id], '#ffffff', '#151515']);
    map.setPaintProperty('sites-dot', 'circle-stroke-color', ['case', ['==', ['get', 'id'], site.id], '#151515', '#9a9aa0']);
  }
  if (fly || map.getZoom() < 6)
    map.flyTo({
      center: [site.lon, site.lat],
      zoom: Math.max(map.getZoom(), 7),
      duration: 1200,
      ...(state.terrain3d ? { pitch: Math.max(map.getPitch(), 58), bearing: map.getBearing() || -15 } : {}),
    });
  if (state.mode !== 'site') {
    state.mode = 'site';
    for (const b of $('source-seg').querySelectorAll('button')) b.classList.toggle('active', b.dataset.v === 'site');
    $('mosaic-products').classList.add('hidden');
    $('site-products').classList.remove('hidden');
    renderToggles();
  }
  if (changed) {
    clearForecast();
    state.available = new Set();
    renderSiteProducts();
  }
  updateRings();
  writeHash();
  loadTimeline();
  if (changed) {
    const at = state.archiveEnd ?? Date.now();
    const avail = await availableProducts(site.id, at);
    if (state.site?.id !== site.id) return;
    state.available = avail;
    if (avail.size && !avail.has(state.product)) {
      const fallback = ['N0B', 'N0Q', 'N0R', 'DHR', 'NCR'].find((p) => avail.has(p)) ?? [...avail][0];
      selectProduct(fallback);
    } else renderSiteProducts();
  }
}

function selectProduct(id: string) {
  if (!PRODUCT_BY_ID.has(id)) return;
  const prevNowcastable = PRODUCT_BY_ID.get(state.product)?.nowcast;
  state.product = id;
  renderSiteProducts();
  if (state.forecastKind === 'nowcast' || !PRODUCT_BY_ID.get(id)?.nowcast || prevNowcastable !== PRODUCT_BY_ID.get(id)?.nowcast) {
    if (state.forecastKind === 'nowcast') clearForecast();
  }
  writeHash();
  loadTimeline();
}

// ---------------------------------------------------------------------------
// Timeline loading

function allFrames(): TFrame[] {
  return [...state.obs, ...state.forecast];
}

let loadAbort: AbortController | null = null;

async function loadTimeline(opts: { keepPosition?: boolean } = {}) {
  const gen = ++state.generation;
  loadAbort?.abort();
  loadAbort = new AbortController();
  const signal = loadAbort.signal;
  const end = state.archiveEnd ?? Date.now();
  const start = end - state.hours * 3600000;
  const wasAtEnd = state.index >= state.obs.length - 1 && state.index < state.obs.length;
  const prevTime = allFrames()[state.index]?.time;
  updateTitle();
  setStatus('Loading…');

  try {
    if (state.mode === 'mosaic') {
      radar.clear();
      let frames;
      if (state.archiveEnd) {
        const times = await iemCompositeTimes(start, end, signal);
        frames = thin(times, 60).map(iemCompositeFrame);
      } else {
        const m = MOSAICS.find((x) => x.id === state.mosaic)!;
        const times = (await mosaicTimes(m.layer, signal)).filter((t) => t >= start - 60000);
        frames = thin(times, 40).map((t) => mosaicFrame(m.layer, t));
      }
      if (gen !== state.generation) return;
      mosaicFrames.setFrames(frames);
      mosaicFrames.setOpacity(state.opacity);
      mosaicFrames.preloadAll();
      state.obs = frames.map((f, i) => ({ time: f.time, kind: 'obs', key: f.key, status: 'ok', rasterIndex: i }));
    } else {
      if (!state.site) {
        state.obs = [];
        radar.clear();
        mosaicFrames.clear();
        renderTimeline();
        setStatus('');
        showIndex(-1);
        return;
      }
      ensureUnderlay();
      let scans: Scan[] = await listScans(state.site.id, state.product, start, end, signal);
      if (gen !== state.generation) return;
      scans = thin(scans.map((s) => s.time), 90).map((t) => scans.find((s) => s.time === t)!);
      const prev = new Map(state.obs.map((f) => [f.key, f]));
      state.obs = scans.map((s) => ({
        time: s.time,
        kind: 'obs',
        key: s.url,
        url: s.url,
        status: prev.get(s.url)?.status === 'ok' && radar.has(s.url) ? 'ok' : 'pending',
      }));
      radar.retain(new Set([...state.obs.map((f) => f.key), ...state.forecast.map((f) => f.key)]));
      if (!scans.length) {
        setStatus('No scans in this window');
        toast(`No ${state.product} data for ${state.site.id} in this period`);
      }
      decodeAll(gen);
    }
  } catch (e) {
    if ((e as Error).name === 'AbortError') return;
    setStatus('Failed to load');
    toast(`Couldn’t load radar data: ${(e as Error).message}`);
    console.error(e);
  }
  if (gen !== state.generation) return;
  // choose position
  const frames = allFrames();
  let idx = state.obs.length - 1;
  if (opts.keepPosition && prevTime !== undefined && !wasAtEnd) {
    let best = idx;
    for (let i = 0; i < frames.length; i++) if (Math.abs(frames[i].time - prevTime) < Math.abs(frames[best].time - prevTime)) best = i;
    idx = best;
  }
  renderTimeline();
  showIndex(idx);
  if (state.mode === 'mosaic') setStatus(`${state.obs.length} frames`);
}

/** Evenly subsample to at most n items (keeps the newest). */
function thin<T>(xs: T[], n: number): T[] {
  if (xs.length <= n) return xs;
  const out: T[] = [];
  const step = (xs.length - 1) / (n - 1);
  for (let i = 0; i < n; i++) out.push(xs[Math.round(i * step)]);
  return out;
}

function toRenderFrame(p: L3Product): RenderFrame {
  if (p.kind === 'radial') return p;
  const g: GridFrame = {
    kind: 'grid',
    lat: p.lat,
    lon: p.lon,
    nRows: p.nRows,
    nCols: p.nCols,
    cellKm: p.cellKm,
    x0Km: (-p.nCols * p.cellKm) / 2,
    yTopKm: (p.nRows * p.cellKm) / 2,
    heightFt: p.heightFt,
    data: p.data,
  };
  return g;
}

const products = new Map<string, L3Product>();

async function decodeAll(gen: number) {
  const frames = [...state.obs].reverse(); // newest first
  let done = 0;
  const total = frames.length;
  const scale = SCALES[PRODUCT_BY_ID.get(state.product)!.scale];
  await Promise.all(
    frames.map(async (f) => {
      if (f.status === 'ok') {
        done++;
        return;
      }
      try {
        const p = await decoder.get(f.url!);
        if (gen !== state.generation) return;
        products.set(f.key, p);
        const vl = buildValueLut(p);
        valueLuts.set(f.key, vl);
        radar.upload(f.key, toRenderFrame(p), buildColorLut(vl, scale));
        f.status = 'ok';
      } catch (e) {
        f.status = 'err';
        console.warn('decode failed', f.url, e);
      }
      done++;
      if (gen !== state.generation) return;
      setStatus(done < total ? `Loading ${done}/${total}` : `${total} scans`);
      updateTicks();
      updateStats();
      if (allFrames()[state.index] === f) showIndex(state.index);
    }),
  );
  if (gen === state.generation) setStatus(`${total} scans`);
  // trim decoded product cache to the current window
  const keep = new Set(state.obs.map((f) => f.key));
  for (const k of [...products.keys()]) if (!keep.has(k)) products.delete(k);
}

// Mosaic underlay beyond the single-site range
let underlayKey = '';
async function ensureUnderlay() {
  if (state.mode !== 'site' || !state.toggles.underlay) {
    if (state.mode === 'site') mosaicFrames.clear();
    underlayKey = '';
    return;
  }
  const key = `${state.archiveEnd ?? 'live'}-${state.hours}`;
  if (key === underlayKey && mosaicFrames.getFrames().length) return;
  underlayKey = key;
  try {
    const end = state.archiveEnd ?? Date.now();
    const start = end - state.hours * 3600000;
    const frames = state.archiveEnd
      ? thin(await iemCompositeTimes(start, end), 40).map(iemCompositeFrame)
      : (await mosaicTimes('conus_bref_qcd')).filter((t) => t >= start - 600000).map((t) => mosaicFrame('conus_bref_qcd', t));
    if (state.mode !== 'site') return;
    mosaicFrames.setFrames(frames);
    mosaicFrames.setOpacity(state.opacity * 0.55);
    showIndex(state.index);
  } catch {
    underlayKey = '';
  }
}

// ---------------------------------------------------------------------------
// Frame display

function showIndex(i: number) {
  const frames = allFrames();
  if (!frames.length) {
    state.index = -1;
    radar.show(null);
    mosaicFrames.show(-1);
    hrrrFrames.show(-1);
    updateTimeUI();
    renderLegend();
    return;
  }
  i = Math.max(0, Math.min(frames.length - 1, i));
  state.index = i;
  const f = frames[i];
  if (state.mode === 'mosaic') {
    radar.show(f.kind === 'nowcast' ? f.key : null);
    mosaicFrames.show(f.kind === 'obs' ? f.rasterIndex! : -1);
  } else {
    let key = f.kind === 'obs' || f.kind === 'nowcast' ? f.key : null;
    // Keep the last decoded scan on screen while a newer one is still loading.
    if (f.kind === 'obs' && f.status !== 'ok') {
      for (let k = i - 1; k >= 0; k--)
        if (state.obs[k].status === 'ok') {
          key = state.obs[k].key;
          break;
        }
    }
    radar.show(key);
    if (state.toggles.underlay && f.kind !== 'hrrr') {
      const mf = mosaicFrames.getFrames();
      let best = -1;
      const t = f.kind === 'nowcast' ? state.obs[state.obs.length - 1]?.time ?? f.time : f.time;
      for (let k = 0; k < mf.length; k++) if (best < 0 || Math.abs(mf[k].time - t) < Math.abs(mf[best].time - t)) best = k;
      mosaicFrames.show(best);
    } else mosaicFrames.show(-1);
  }
  hrrrFrames.show(f.kind === 'hrrr' ? f.rasterIndex! : -1);
  updateSweep();
  scheduleVolume();
  updateTimeUI();
  renderLegend();
  refreshInspector();
}

// ---------------------------------------------------------------------------
// Live sweep: a rotating beam over the latest scan; when a new volume arrives
// it is painted in behind the beam over one revolution.

let sweepShownKey: string | null = null;
function updateSweep() {
  const i = state.index;
  const f = allFrames()[i];
  const latest = state.obs.length - 1;
  const shown = radar.currentKey ? radar.getFrame(radar.currentKey) : undefined;
  const on =
    !!f &&
    state.mode === 'site' &&
    state.archiveEnd === null &&
    state.toggles.sweep &&
    !volumeLayer.visible &&
    !state.playing &&
    !dragging &&
    f.kind === 'obs' &&
    i === latest &&
    shown?.kind === 'radial';
  radar.setSweep(on);
  if (!on || f.status !== 'ok' || sweepShownKey === f.key) return;
  const prevKey =
    sweepShownKey && radar.has(sweepShownKey)
      ? sweepShownKey
      : [...state.obs.slice(0, latest)].reverse().find((o) => o.status === 'ok')?.key;
  if (prevKey) radar.startReveal(prevKey);
  sweepShownKey = f.key;
}

// ---------------------------------------------------------------------------
// Timeline UI

const ticksEl = $('tl-ticks');
const trackEl = $('tl-track');

function renderTimeline() {
  const frames = allFrames();
  ticksEl.innerHTML = frames.map(() => '<i></i>').join('');
  updateTicks();
  updateTimeUI();
}

function updateTicks() {
  const frames = allFrames();
  const els = ticksEl.children;
  for (let k = 0; k < frames.length && k < els.length; k++) {
    const f = frames[k];
    els[k].className = `${f.kind !== 'obs' ? 'fc' : ''} ${f.status === 'ok' ? 'ok' : f.status === 'err' ? 'err' : ''} ${k === state.index ? 'cur' : ''}`;
  }
}

function fmtTime(t: number) {
  return new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function updateTimeUI() {
  updateStats();
  updateLiveChip();
  const frames = allFrames();
  const f = frames[state.index];
  const n = frames.length;
  const thumb = $('tl-thumb');
  const nowEl = $('tl-now');
  if (!f) {
    $('tl-clock').textContent = '--:--';
    $('tl-date').textContent = '';
    $('tl-age').textContent = '';
    thumb.style.display = 'none';
    nowEl.style.display = 'none';
    return;
  }
  thumb.style.display = '';
  thumb.style.left = `${((state.index + 0.5) / n) * 100}%`;
  if (state.forecast.length && state.obs.length) {
    nowEl.style.display = 'block';
    nowEl.style.left = `${(state.obs.length / n) * 100}%`;
  } else nowEl.style.display = 'none';
  const d = new Date(f.time);
  $('tl-clock').textContent = fmtTime(f.time);
  $('tl-date').textContent =
    d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) + ' · ' + d.toISOString().slice(11, 16) + 'Z';
  const badge = $('tl-badge');
  badge.textContent = f.kind === 'obs' ? 'OBSERVED' : f.kind === 'nowcast' ? 'NOWCAST' : 'HRRR';
  badge.className = `badge ${f.kind === 'obs' ? '' : 'fc'}`;
  const lastObs = state.obs[state.obs.length - 1]?.time ?? f.time;
  const ref = f.kind === 'obs' ? state.archiveEnd ?? Date.now() : lastObs;
  const mins = Math.round((f.kind === 'obs' ? ref - f.time : f.time - ref) / 60000);
  $('tl-age').textContent =
    f.kind === 'obs'
      ? state.archiveEnd
        ? ''
        : mins <= 0
          ? 'just now'
          : mins < 90
            ? `${mins} min ago`
            : `${(mins / 60).toFixed(1)} h ago`
      : `+${mins < 90 ? mins + ' min' : (mins / 60).toFixed(1) + ' h'}`;
  updateTicks();
}

let dragging = false;
function scrubTo(clientX: number) {
  const r = trackEl.getBoundingClientRect();
  const n = allFrames().length;
  if (!n) return;
  const i = Math.floor(((clientX - r.left) / r.width) * n);
  if (i !== state.index) showIndex(i);
}
trackEl.addEventListener('pointerdown', (e) => {
  dragging = true;
  trackEl.setPointerCapture(e.pointerId);
  pause();
  scrubTo(e.clientX);
});
trackEl.addEventListener('pointermove', (e) => {
  if (dragging) scrubTo(e.clientX);
});
trackEl.addEventListener('pointerup', () => (dragging = false));
trackEl.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    pause();
    showIndex(state.index + (e.deltaY > 0 || e.deltaX > 0 ? 1 : -1));
  },
  { passive: false },
);

// Playback
let playTimer = 0;
const PLAY_ICON = '<svg viewBox="0 0 24 24"><path class="fill" d="M8 5.5v13l10.5-6.5z"/></svg>';
const PAUSE_ICON = '<svg viewBox="0 0 24 24"><path class="fill" d="M7 5.5h3.5v13H7zm6.5 0H17v13h-3.5z"/></svg>';
function play() {
  if (allFrames().length < 2) return;
  state.playing = true;
  $('btn-play').innerHTML = PAUSE_ICON;
  tick();
}
function pause() {
  state.playing = false;
  clearTimeout(playTimer);
  $('btn-play').innerHTML = PLAY_ICON;
  updateSweep();
  scheduleVolume();
}
function tick() {
  if (!state.playing) return;
  const frames = allFrames();
  let next = state.index + 1;
  if (next >= frames.length) next = 0;
  // skip frames still loading
  for (let k = 0; k < frames.length && frames[next].status !== 'ok'; k++) next = (next + 1) % frames.length;
  showIndex(next);
  const atEnd = next === frames.length - 1 || next === state.obs.length - 1;
  playTimer = window.setTimeout(tick, atEnd ? 1400 : 1000 / state.fps);
}
$('btn-play').addEventListener('click', () => (state.playing ? pause() : play()));
$('btn-prev').addEventListener('click', () => {
  pause();
  showIndex(state.index - 1);
});
$('btn-next').addEventListener('click', () => {
  pause();
  showIndex(state.index + 1);
});
$<HTMLSelectElement>('tl-speed').addEventListener('change', (e) => (state.fps = +(e.target as HTMLSelectElement).value));
$<HTMLSelectElement>('tl-range').addEventListener('change', (e) => {
  state.hours = +(e.target as HTMLSelectElement).value;
  underlayKey = '';
  writeHash();
  loadTimeline({ keepPosition: true });
});

// Live vs archive
const archiveInput = $<HTMLInputElement>('tl-archive');
function toLocalInput(t: number) {
  const d = new Date(t - new Date(t).getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16);
}
archiveInput.max = toLocalInput(Date.now());
archiveInput.addEventListener('change', () => {
  if (!archiveInput.value) return;
  const t = new Date(archiveInput.value).getTime();
  if (Number.isNaN(t)) return;
  state.archiveEnd = Math.min(t, Date.now());
  $('btn-live').classList.remove('active');
  clearForecast();
  underlayKey = '';
  if (state.mode === 'mosaic') {
    state.mosaic = 'bref';
    renderMosaicProducts();
  }
  if (state.site) availableProducts(state.site.id, state.archiveEnd).then((a) => {
    state.available = a;
    renderSiteProducts();
  });
  loadTimeline();
});
$('btn-live').addEventListener('click', () => {
  if (state.archiveEnd === null) {
    showIndex(state.obs.length - 1);
    return;
  }
  state.archiveEnd = null;
  archiveInput.value = '';
  $('btn-live').classList.add('active');
  clearForecast();
  underlayKey = '';
  renderMosaicProducts();
  loadTimeline();
});

// Auto-refresh while live
let refreshTick = 0;
setInterval(() => {
  refreshTick++;
  if (state.archiveEnd !== null || dragging) return;
  // single-site scans arrive every few minutes: poll faster so the sweep shows them promptly
  if (state.mode !== 'site' && refreshTick % 3 !== 0) return;
  const before = state.obs[state.obs.length - 1]?.time;
  loadTimeline({ keepPosition: true }).then(() => {
    if (vol.on) refreshVolumeList();
    const after = state.obs[state.obs.length - 1]?.time;
    if (after && before && after > before && state.forecastKind === 'nowcast') runNowcast(true);
  });
  archiveInput.max = toLocalInput(Date.now());
}, 30000);

// Keyboard
window.addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'SELECT') return;
  if (e.key === ' ') {
    e.preventDefault();
    state.playing ? pause() : play();
  } else if (e.key === 'ArrowLeft') {
    pause();
    showIndex(state.index - 1);
  } else if (e.key === 'ArrowRight') {
    pause();
    showIndex(state.index + 1);
  } else if (e.key === '/') {
    e.preventDefault();
    searchInput.focus();
  } else if (e.key === 'Home') showIndex(0);
  else if (e.key === 'End') showIndex(state.obs.length - 1);
  else if (e.key === '[') stepProduct(-1);
  else if (e.key === ']') stepProduct(1);
  else if (e.key === 'h' || e.key === 'H') toggleClean();
  else if (e.key === '3') set3D(!state.terrain3d);
  else if (e.key === 'v' || e.key === 'V') setVolumeOn(!vol.on);
  else if (e.key === 'x' || e.key === 'X') startSectionDraw();
  else if (e.key === 'i' || e.key === 'I') setProbe(!probeOn);
  else if (e.key === 'Escape' && xs.drawing) cancelSectionDraw();
});

function setStatus(s: string) {
  $('tl-status').textContent = s;
}

let toastTimer = 0;
function toast(msg: string) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.add('hidden'), 3500);
}

function updateTitle() {
  if (state.mode === 'mosaic') {
    $('title-main').textContent = state.archiveEnd ? 'National Mosaic · Archive' : 'National Mosaic';
    $('title-sub').textContent = state.archiveEnd
      ? 'iem n0q composite reflectivity'
      : `${MOSAICS.find((m) => m.id === state.mosaic)!.name.toLowerCase()} · nws conus`;
  } else if (state.site) {
    const p = PRODUCT_BY_ID.get(state.product)!;
    $('title-main').textContent = `${state.site.id} · ${state.site.name}`;
    $('title-sub').textContent = `${p.name.toLowerCase()}${p.tilt ? ' · ' + p.tilt.toLowerCase() : ''} · ${p.res} · ${p.id}`;
  } else {
    $('title-main').textContent = 'Single Site';
    $('title-sub').textContent = 'Choose a radar';
  }
}

// ---------------------------------------------------------------------------
// Legend

function renderLegend() {
  const el = $('legend');
  const f = allFrames()[state.index];
  if (f?.kind === 'hrrr') {
    el.innerHTML = `<div class="legend-title"><span>HRRR simulated reflectivity · run ${fmtTime(hrrrInit)} (${new Date(hrrrInit).toISOString().slice(11, 13)}Z)</span><span>dBZ</span></div>
      <img src="${mosaicLegendUrl('conus_bref_qcd')}" alt="" style="filter:saturate(.95)" />`;
    return;
  }
  if (state.mode === 'mosaic' && f?.kind !== 'nowcast') {
    if (state.archiveEnd) {
      el.innerHTML = `<div class="legend-title"><span>IEM N0Q composite reflectivity</span><span>dBZ</span></div>${gradientLegend('reflectivity')}`;
      return;
    }
    const m = MOSAICS.find((x) => x.id === state.mosaic)!;
    el.innerHTML = `<div class="legend-title"><span>${m.name} · NWS</span><span>${m.id === 'neet' ? 'kft' : m.id === 'ptype' ? '' : 'dBZ'}</span></div><img src="${mosaicLegendUrl(m.layer)}" alt="" />`;
    return;
  }
  const p = PRODUCT_BY_ID.get(state.product);
  if (!p) {
    el.innerHTML = '';
    return;
  }
  const scale = SCALES[p.scale];
  if (scale.categories) {
    el.innerHTML = `<div class="legend-title"><span>${p.name}</span></div><div class="legend-cats">${scale.categories
      .map((c) => `<span title="${c.label}"><i style="background:${c.color}"></i>${c.short}</span>`)
      .join('')}</div>`;
  } else el.innerHTML = `<div class="legend-title"><span>${p.name} · ${p.res}</span><span>${scale.units}</span></div>${gradientLegend(p.scale)}`;
}

function gradientLegend(key: string) {
  const scale = SCALES[key];
  const ticks = scale.ticks.map((t) => `<span style="left:${legendPos(scale, t) * 100}%">${t}</span>`).join('');
  return `<div class="legend-bar" style="background:${cssGradient(scale)}"></div><div class="legend-ticks">${ticks}</div>`;
}

// ---------------------------------------------------------------------------
// Inspector

const inspector = $('inspector');
let lastMouse: { x: number; y: number; lngLat: maplibregl.LngLat } | null = null;
map.on('mousemove', (e) => {
  lastMouse = { x: e.point.x, y: e.point.y, lngLat: e.lngLat };
  refreshInspector();
  updateStats();
});
map.getCanvasContainer().addEventListener('mouseleave', () => {
  lastMouse = null;
  inspector.classList.add('hidden');
});

// Off by default; the crosshair tool on the right turns it on (remembered).
let probeOn = localStorage.getItem('wxer.probe') === '1';
function setProbe(on: boolean) {
  probeOn = on;
  localStorage.setItem('wxer.probe', on ? '1' : '0');
  $('tool-probe').classList.toggle('on', on);
  refreshInspector();
}
$('tool-probe').addEventListener('click', () => setProbe(!probeOn));
$('tool-probe').classList.toggle('on', probeOn);

function refreshInspector() {
  const f = allFrames()[state.index];
  if (!probeOn || !lastMouse || !f || (f.kind !== 'obs' && f.kind !== 'nowcast') || (state.mode === 'mosaic' && f.kind === 'obs')) {
    inspector.classList.add('hidden');
    return;
  }
  const fr = radar.getFrame(f.key);
  const vl = valueLuts.get(f.key);
  const p = PRODUCT_BY_ID.get(state.product);
  if (!fr || !vl || !p) {
    inspector.classList.add('hidden');
    return;
  }
  const s = sampleFrame(fr, lastMouse.lngLat.lng, lastMouse.lngLat.lat);
  if (!s) {
    inspector.classList.add('hidden');
    return;
  }
  const scale = SCALES[p.scale];
  const v = vl.values[s.level];
  let val: string;
  let sw = '';
  if (vl.rf[s.level]) {
    val = 'Range folded';
    sw = scale.rangeFoldColor ?? '#6b3fa0';
  } else if (Number.isNaN(v)) val = 'No echo';
  else {
    val = formatValue(v, scale);
    const [r, g, b] = colorAt(scale, v);
    sw = `rgb(${r},${g},${b})`;
  }
  const mi = s.rangeKm * 0.621371;
  const beam = Number.isNaN(s.beamKm) ? '' : ` · beam ${Math.round((s.beamKm * 3280.84) / 100) * 100} ft`;
  inspector.innerHTML = `<div class="v">${sw ? `<span class="sw" style="background:${sw}"></span>` : ''}${val}</div>
    <div class="m">${mi.toFixed(1)} mi · ${Math.round(s.azDeg)}°${beam}</div>`;
  inspector.style.left = `${lastMouse.x}px`;
  inspector.style.top = `${lastMouse.y}px`;
  inspector.classList.remove('hidden');
}

// ---------------------------------------------------------------------------
// Forecast models

let hrrrInit = 0;
const nowcastWorker = new Worker(new URL('./nowcast/nowcast.worker.ts', import.meta.url), { type: 'module' });
let nowcastBusy = false;

$('model-seg').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  state.model = b.dataset.v as 'nowcast' | 'hrrr';
  for (const x of $('model-seg').querySelectorAll('button')) x.classList.toggle('active', x === b);
  $('fc-nowcast').classList.toggle('hidden', state.model !== 'nowcast');
  $('fc-hrrr').classList.toggle('hidden', state.model !== 'hrrr');
});
const ncLead = $<HTMLInputElement>('nc-lead');
ncLead.addEventListener('input', () => ($('nc-lead-out').textContent = `${ncLead.value} min`));
const hrrrHours = $<HTMLInputElement>('hrrr-hours');
hrrrHours.addEventListener('input', () => ($('hrrr-hours-out').textContent = `${hrrrHours.value} h`));
$<HTMLInputElement>('nc-vectors').addEventListener('change', () => drawVectors());

$('fc-run').addEventListener('click', () => (state.model === 'nowcast' ? runNowcast(false) : runHrrr()));
$('fc-clear').addEventListener('click', () => {
  clearForecast();
  showIndex(Math.min(state.index, state.obs.length - 1));
});

function setForecastState(label: string, on: boolean) {
  const el = $('fc-state');
  el.textContent = label;
  el.classList.toggle('on', on);
}

function setProgress(p: number | null) {
  const el = $('fc-progress');
  if (p === null) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  (el.firstElementChild as HTMLElement).style.width = `${Math.round(p * 100)}%`;
}

function clearForecast() {
  for (const f of state.forecast) if (f.kind === 'nowcast') radar.drop(f.key);
  state.forecast = [];
  state.forecastKind = null;
  hrrrFrames.clear();
  lastVectors = null;
  drawVectors();
  $('fc-summary').innerHTML = '';
  setForecastState('Off', false);
  renderTimeline();
}

let lastVectors: { site: { lat: number; lon: number }; vectors: NowcastResult['vectors'] } | null = null;

function drawVectors() {
  const src = map.getSource('vectors') as GeoJSONSource | undefined;
  if (!src) return;
  const show = $<HTMLInputElement>('nc-vectors').checked;
  if (!lastVectors || !show) {
    src.setData(emptyFC());
    return;
  }
  const { site, vectors } = lastVectors;
  const features: GeoJSON.Feature[] = [];
  for (const v of vectors) {
    const hours = 0.4; // arrow length = 24-minute displacement
    const x1 = v.x + v.u * hours;
    const y1 = v.y + v.v * hours;
    const len = Math.hypot(x1 - v.x, y1 - v.y);
    if (len < 2) continue;
    const ang = Math.atan2(y1 - v.y, x1 - v.x);
    const head = Math.min(6, len * 0.35);
    const h1: [number, number] = [x1 - head * Math.cos(ang - 0.5), y1 - head * Math.sin(ang - 0.5)];
    const h2: [number, number] = [x1 - head * Math.cos(ang + 0.5), y1 - head * Math.sin(ang + 0.5)];
    features.push({
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'MultiLineString',
        coordinates: [
          [offsetToLngLat(site, v.x, v.y), offsetToLngLat(site, x1, y1)],
          [offsetToLngLat(site, ...h1), offsetToLngLat(site, x1, y1), offsetToLngLat(site, ...h2)],
        ],
      },
    });
  }
  src.setData({ type: 'FeatureCollection', features });
}

async function runNowcast(silent: boolean) {
  if (nowcastBusy) return;
  if (state.mode !== 'site' || !state.site) {
    if (!silent) toast('Nowcast runs on single-site reflectivity — pick a radar first');
    return;
  }
  const p = PRODUCT_BY_ID.get(state.product)!;
  let productId = state.product;
  if (!p.nowcast) {
    // Switch to the site's best reflectivity product automatically
    productId = ['N0B', 'N0Q', 'DHR'].find((x) => state.available.has(x)) ?? 'N0B';
    if (!silent) toast(`Nowcast uses reflectivity — switched to ${productId}`);
    state.product = productId;
    renderSiteProducts();
    writeHash();
    await loadTimeline();
  }
  const okObs = state.obs.filter((f) => f.status === 'ok');
  if (okObs.length < 3) {
    // wait for frames to finish decoding
    await new Promise((r) => setTimeout(r, 800));
  }
  const usable = state.obs.filter((f) => f.status === 'ok' && products.get(f.key)?.kind === 'radial').slice(-4);
  if (usable.length < 2) {
    if (!silent) toast('Need at least two recent scans — try again in a moment');
    return;
  }
  const prods = usable.map((f) => products.get(f.key)!) as Extract<L3Product, { kind: 'radial' }>[];
  const last = prods[prods.length - 1];
  const minDbz = (last.thr[0] > 32767 ? last.thr[0] - 65536 : last.thr[0]) / 10;
  const incDbz = last.thr[1] / 10;
  if (last.code !== 153 && last.code !== 94 && last.code !== 32) {
    toast('Nowcast needs a digital reflectivity product (N0B, N0Q or DHR)');
    return;
  }
  nowcastBusy = true;
  $<HTMLButtonElement>('fc-run').disabled = true;
  setForecastState('Running', true);
  setProgress(0);
  const req: NowcastRequest = {
    frames: prods.map((p) => ({
      time: p.volumeTime,
      lat: p.lat,
      lon: p.lon,
      nRadials: p.nRadials,
      nBins: p.nBins,
      firstBin: p.firstBin,
      gateKm: p.gateKm,
      elevAngle: p.elevAngle,
      data: p.data,
    })),
    minDbz,
    incDbz,
    leadMinutes: +ncLead.value,
    stepMinutes: 5,
    trend: $<HTMLInputElement>('nc-trend').checked,
  };
  const site = { lat: last.lat, lon: last.lon };
  const lastKey = usable[usable.length - 1].key;
  const t0 = performance.now();
  const result = await new Promise<NowcastResult | null>((resolve) => {
    nowcastWorker.onmessage = (ev) => {
      const m = ev.data;
      if (m.progress !== undefined) setProgress(m.progress);
      else if (m.error) {
        toast(`Nowcast failed: ${m.error}`);
        resolve(null);
      } else if (m.result) resolve(m.result);
    };
    nowcastWorker.postMessage(req);
  });
  const elapsed = performance.now() - t0;
  nowcastBusy = false;
  $<HTMLButtonElement>('fc-run').disabled = false;
  setProgress(null);
  if (!result) {
    setForecastState('Error', false);
    return;
  }
  // Replace any existing forecast
  for (const f of state.forecast) if (f.kind === 'nowcast') radar.drop(f.key);
  hrrrFrames.clear();
  const lut = radar.getLut(lastKey)!;
  const vl = valueLuts.get(lastKey)!;
  state.forecast = result.frames.map((fr) => {
    const key = `nc-${fr.time}`;
    const g: GridFrame = {
      kind: 'grid',
      lat: site.lat,
      lon: site.lon,
      nRows: result.nRows,
      nCols: result.nCols,
      cellKm: result.cellKm,
      x0Km: result.x0Km,
      yTopKm: result.yTopKm,
      data: fr.data,
    };
    radar.upload(key, g, lut);
    valueLuts.set(key, vl);
    return { time: fr.time, kind: 'nowcast' as const, key, status: 'ok' as const };
  });
  state.forecastKind = 'nowcast';
  lastVectors = { site, vectors: result.vectors };
  drawVectors();
  setForecastState(`+${ncLead.value} min`, true);
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const mph = result.meanSpeedKmh * 0.621371;
  $('fc-summary').innerHTML = `
    <div class="kv"><span>Storm motion</span><b>${mph < 2 ? 'Nearly stationary' : `${dirs[Math.round(result.meanDirDeg / 22.5) % 16]} at ${Math.round(mph)} mph`}</b></div>
    <div class="kv"><span>Motion vectors</span><b>${result.vectors.length}</b></div>
    <div class="kv"><span>Initialized</span><b>${fmtTime(prods[prods.length - 1].volumeTime)}</b></div>
    <div class="kv"><span>Compute time</span><b>${(elapsed / 1000).toFixed(1)} s</b></div>
    ${result.vectors.length < 3 ? '<div class="warn" style="margin-top:6px">Few echoes to track; motion is uncertain.</div>' : ''}`;
  renderTimeline();
  if (!silent) {
    showIndex(state.obs.length);
    play();
  } else showIndex(state.index);
}

async function runHrrr() {
  if (state.archiveEnd) {
    toast('HRRR shows the latest model run — switch to LIVE first');
    return;
  }
  setForecastState('Loading', true);
  try {
    const run = await hrrrRun();
    hrrrInit = run.init;
    for (const f of state.forecast) if (f.kind === 'nowcast') radar.drop(f.key);
    lastVectors = null;
    drawVectors();
    const lastObs = state.obs[state.obs.length - 1]?.time ?? Date.now();
    const maxMin = +hrrrHours.value * 60;
    const frames = [];
    for (let m = 0; m <= 1080; m += 15) {
      const fr = hrrrFrame(run.init, m);
      if (fr.time <= lastObs) continue;
      if (fr.time - lastObs > maxMin * 60000) break;
      frames.push(fr);
    }
    hrrrFrames.setFrames(frames);
    hrrrFrames.setOpacity(state.opacity);
    state.forecast = frames.map((fr, i) => ({ time: fr.time, kind: 'hrrr' as const, key: fr.key, status: 'ok' as const, rasterIndex: i }));
    state.forecastKind = 'hrrr';
    setForecastState(`+${hrrrHours.value} h`, true);
    const ageH = (Date.now() - run.init) / 3600000;
    $('fc-summary').innerHTML = `
      <div class="kv"><span>Model run</span><b>${new Date(run.init).toISOString().slice(11, 13)}Z · ${fmtTime(run.init)}</b></div>
      <div class="kv"><span>Frames</span><b>${frames.length} × 15 min</b></div>
      <div class="kv"><span>Resolution</span><b>3 km</b></div>
      ${ageH > 3 ? `<div class="warn" style="margin-top:6px">Latest run is ${ageH.toFixed(1)} h old.</div>` : ''}`;
    renderTimeline();
    showIndex(state.obs.length);
    play();
  } catch (e) {
    setForecastState('Error', false);
    toast(`Couldn’t load HRRR: ${(e as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// URL state

function writeHash() {
  const parts = state.mode === 'site' && state.site ? [state.site.id, state.product] : ['mosaic', state.mosaic];
  if (state.hours !== 1) parts.push(`${state.hours}h`);
  if (state.terrain3d) parts.push('3d');
  if (vol.on) parts.push(`vol-${vol.field}`);
  history.replaceState(null, '', `#/${parts.join('/')}`);
}

function boot() {
  renderMosaicProducts();
  renderSiteProducts();
  renderToggles();
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const h = parts.find((p) => /^\d+(\.\d+)?h$/.test(p));
  const vp = parts.find((p) => p.startsWith('vol-'));
  if (vp && FIELDS[vp.slice(4)]) {
    setVolField(vp.slice(4), false);
    queueMicrotask(() => setVolumeOn(true));
  }
  if (parts.includes('3d')) {
    state.terrain3d = true;
    apply3D(true);
  }
  if (h) {
    state.hours = parseFloat(h);
    $<HTMLSelectElement>('tl-range').value = String(state.hours);
  }
  if (parts[0] && parts[0] !== 'mosaic' && SITE_BY_ID.has(parts[0].toUpperCase())) {
    if (parts[1] && PRODUCT_BY_ID.has(parts[1].toUpperCase())) state.product = parts[1].toUpperCase();
    selectSite(SITE_BY_ID.get(parts[0].toUpperCase())!, true);
    return;
  }
  if (parts[0] === 'mosaic' && parts[1] && MOSAICS.some((m) => m.id === parts[1])) state.mosaic = parts[1];
  renderMosaicProducts();
  loadTimeline();
}

// ---------------------------------------------------------------------------
// Chrome: chip navigation, share, tools, help, steppers, stats

/** Step through tilts of the current product family (or through products / mosaics). */
function stepProduct(dir: number) {
  if (state.mode === 'mosaic') {
    if (state.archiveEnd) return;
    const i = MOSAICS.findIndex((m) => m.id === state.mosaic);
    state.mosaic = MOSAICS[(i + dir + MOSAICS.length) % MOSAICS.length].id;
    renderMosaicProducts();
    writeHash();
    loadTimeline();
    return;
  }
  if (!state.site) return;
  const avail = (id: string) => !state.available.size || state.available.has(id);
  const fam = FAMILIES.find((f) => f.ids.some((x) => x.id === state.product));
  let ids = fam ? fam.ids.map((x) => x.id).filter(avail) : [];
  if (ids.length < 2) ids = FAMILIES.map((f) => f.ids.find((x) => avail(x.id))?.id).filter((x): x is string => !!x);
  const i = Math.max(0, ids.indexOf(state.product));
  const next = ids[(i + dir + ids.length) % ids.length];
  if (next && next !== state.product) selectProduct(next);
}
$('chip-prev').addEventListener('click', () => stepProduct(-1));
$('chip-next').addEventListener('click', () => stepProduct(1));
$('chip-x').addEventListener('click', () => {
  if (state.mode === 'site') setMode('mosaic');
  else map.flyTo({ center: [-96.5, 38.6], zoom: 3.9 });
});

$('btn-share').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    toast('Link copied to clipboard');
  } catch {
    toast(location.href);
  }
});

function geolocate(): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('Geolocation unavailable'));
    navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: false, timeout: 10000, maximumAge: 600000 });
  });
}
let youMarker: maplibregl.Marker | null = null;
function markYou(lon: number, lat: number) {
  const el = document.createElement('div');
  el.className = 'you';
  youMarker?.remove();
  youMarker = new maplibregl.Marker({ element: el }).setLngLat([lon, lat]).addTo(map);
}
$('btn-nearest').addEventListener('click', async () => {
  try {
    const pos = await geolocate();
    const { latitude: lat, longitude: lon } = pos.coords;
    markYou(lon, lat);
    let best = SITES[0];
    let bd = Infinity;
    for (const st of SITES) {
      const d = (st.lat - lat) ** 2 + ((st.lon - lon) * Math.cos((lat * Math.PI) / 180)) ** 2;
      if (d < bd) {
        bd = d;
        best = st;
      }
    }
    selectSite(best, true);
    toast(`Nearest radar: ${best.id} · ${best.name}`);
  } catch (e) {
    toast(`Couldn’t get your location: ${(e as Error).message}`);
  }
});
$('tool-zoom-in').addEventListener('click', () => map.zoomIn());
$('tool-zoom-out').addEventListener('click', () => map.zoomOut());
$('tool-fit').addEventListener('click', () => {
  const view = state.terrain3d ? { pitch: 60, bearing: -15 } : { pitch: 0, bearing: 0 };
  if (state.mode === 'site' && state.site) map.flyTo({ center: [state.site.lon, state.site.lat], zoom: state.terrain3d ? 7.2 : 6.6, ...view });
  else map.flyTo({ center: [-96.5, 38.6], zoom: 3.9, ...view });
});
function toggleClean() {
  const on = document.body.classList.toggle('clean');
  $('tool-clean').classList.toggle('on', on);
}
$('tool-clean').addEventListener('click', toggleClean);

// Left rail: one flyout pane at a time; clicking the active icon collapses it.
// all panels start collapsed; the rail opens them
let openPane: string | null = null;
function setPane(name: string | null) {
  openPane = name;
  for (const b of $('rail').querySelectorAll<HTMLElement>('[data-pane]')) b.classList.toggle('active', b.dataset.pane === name);
  for (const pane of $('flyout').querySelectorAll<HTMLElement>('.pane')) pane.classList.toggle('hidden', pane.id !== `pane-${name}`);
  $('flyout').classList.toggle('closed', !name);
}
$('rail').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-pane]');
  if (b) setPane(openPane === b.dataset.pane ? null : b.dataset.pane!);
});
setPane(openPane);

for (const st of document.querySelectorAll<HTMLElement>('.stepper')) {
  const input = $<HTMLInputElement>(st.dataset.for!);
  st.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-d]');
    if (!b) return;
    const v = Math.min(+st.dataset.max!, Math.max(+st.dataset.min!, +input.value + +b.dataset.d! * +st.dataset.step!));
    input.value = String(v);
    input.dispatchEvent(new Event('input'));
  });
}

function updateLiveChip() {
  $('dock-label').textContent =
    (state.archiveEnd !== null ? 'Archive' : radar.sweeping ? 'Live · sweeping' : state.mode === 'site' ? 'Live' : 'Live · national') +
    (volumeLayer.visible ? ' · 3D volume' : '');
  $('fc-dot').classList.toggle('hidden', !state.forecastKind);
  $('timeline').classList.toggle('archive', state.archiveEnd !== null);
}

function updateStats() {
  const f = allFrames()[state.index];
  const p = f ? products.get(f.key) : undefined;
  const ok = state.obs.filter((o) => o.status === 'ok').length;
  const left: string[] = [];
  if (f) {
    left.push(`T: ${new Date(f.time).toISOString().slice(11, 19)}Z`);
    left.push(`F: ${state.index + 1} / ${allFrames().length}`);
    left.push(`N: ${ok} (${state.obs.length})`);
    if (p) {
      left.push(`VCP: ${p.vcp}`);
      if (p.kind === 'radial' && p.elevAngle > 0) left.push(`EL: ${p.elevAngle.toFixed(1)}°`);
    } else left.push(`SRC: ${f.kind === 'hrrr' ? 'HRRR' : f.kind === 'nowcast' ? 'NOWCAST' : 'NWS'}`);
  }
  $('stats-left').textContent = left.join('\n');

}
map.on('moveend', updateStats);

// ---------------------------------------------------------------------------
// 3D terrain
//
// Terrain comes from the public Mapzen/Tilezen terrarium tiles on AWS. Raster
// overlays (mosaic, HRRR), warnings and rings drape onto it automatically. The
// radar layer is drawn on its own mesh: polar scans float at their real beam
// height (so ridges visibly block the beam), everything else is draped.

const DEM_TILES = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const demSource = (): maplibregl.RasterDEMSourceSpecification => ({
  type: 'raster-dem',
  tiles: [DEM_TILES],
  encoding: 'terrarium',
  tileSize: 256,
  maxzoom: 14,
  attribution: 'Terrain: Mapzen / AWS Open Data',
});

function apply3D(animate: boolean) {
  const on = state.terrain3d;
  if (on) {
    if (!map.getSource('dem')) map.addSource('dem', demSource());
    if (!map.getSource('dem-shade')) map.addSource('dem-shade', demSource());
    if (!map.getLayer('hillshade')) {
      const firstLine = map.getStyle().layers.find((l) => l.type === 'line' || l.type === 'symbol' || l.id === 'labels')?.id;
      const light = state.basemap === 'light';
      map.addLayer(
        {
          id: 'hillshade',
          type: 'hillshade',
          source: 'dem-shade',
          paint: {
            'hillshade-exaggeration': light ? 0.3 : 0.45,
            'hillshade-shadow-color': light ? '#8a8f99' : '#000000',
            'hillshade-highlight-color': light ? '#ffffff' : '#4a4a50',
            'hillshade-accent-color': light ? '#b0b4bc' : '#0c0c0e',
          },
        },
        firstLine,
      );
      attachOcean();
    }
    map.setTerrain({ source: 'dem', exaggeration: state.exag });
    applySky();
    if (animate && map.getPitch() < 20) map.easeTo({ pitch: 60, bearing: map.getBearing() || -15, duration: 1400 });
  } else {
    if (map.getTerrain()) map.setTerrain(null);
    if (map.getLayer('hillshade')) map.removeLayer('hillshade');
    if (animate) map.easeTo({ pitch: 0, bearing: 0, duration: 900 });
  }
  // under the volume, the 2D scan lies flat on the ground as a floor
  radar.zmode = on ? (volumeLayer.visible || state.radarZ === 'ground' ? 2 : 1) : 0;
  radar.exaggeration = on ? state.exag : 1;
  radar.terrainChanged();
  $('tool-3d').classList.toggle('on', on);
  $<HTMLInputElement>('t3d').checked = on;
  for (const el of document.querySelectorAll('.t3d-only')) el.classList.toggle('hidden', !on);
}

function set3D(on: boolean, animate = true) {
  state.terrain3d = on;
  apply3D(animate);
  writeHash();
}

// Tilting the map by hand enters 3D (no camera move, the user is steering);
// laying it back flat leaves it. Only user gestures count, not camera animations.
let userPitching = false;
map.on('pitch', (e) => {
  if (!(e as { originalEvent?: Event }).originalEvent) return;
  userPitching = true;
  if (!state.terrain3d && map.getPitch() > 6) set3D(true, false);
});
map.on('pitchend', () => {
  if (!userPitching) return;
  userPitching = false;
  if (state.terrain3d && !vol.on && map.getPitch() < 2) set3D(false, false);
});

$('tool-3d').addEventListener('click', () => set3D(!state.terrain3d));
$<HTMLInputElement>('t3d').addEventListener('change', (e) => set3D((e.target as HTMLInputElement).checked));
const exagInput = $<HTMLInputElement>('t3d-exag');
exagInput.addEventListener('input', () => {
  state.exag = +exagInput.value;
  $('t3d-exag-out').textContent = `${state.exag}×`;
  if (state.terrain3d) apply3D(false);
});
$('t3d-z').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('button');
  if (!b) return;
  state.radarZ = b.dataset.v as 'beam' | 'ground';
  for (const x of $('t3d-z').querySelectorAll('button')) x.classList.toggle('active', x === b);
  apply3D(false);
});

// Resample terrain under draped radar meshes as elevation tiles arrive.
let demTimer = 0;
map.on('sourcedata', (e) => {
  if (!state.terrain3d || e.sourceId !== 'dem' || !e.tile) return;
  clearTimeout(demTimer);
  demTimer = window.setTimeout(() => radar.terrainChanged(), 350);
});

// ---------------------------------------------------------------------------
// 3D volume (Level II)
//
// Follows the timeline: the volume shown is the latest Level II scan that
// started at or before the current frame. Downloads are ~5–20 MB and decode in
// parallel workers in about a second.

const xs = {
  drawing: false,
  a: null as [number, number] | null,
  b: null as [number, number] | null,
  markers: [] as maplibregl.Marker[],
  result: null as SectionResult | null,
  geom: null as null | { padL: number; padT: number; pw: number; ph: number },
};

const level2 = new Level2Loader();
const prepClient = new PrepClient(2);
const vol = {
  on: false,
  field: 'ref',
  th: Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => [k, f.th.def])) as Record<string, number>,
  density: 1,
  smooth: true,
  floor: true,
  list: [] as VolumeKey[],
  listFor: '',
  listAt: 0,
  /** 2D state to restore when the volume is switched off */
  saved: null as null | { terrain3d: boolean },
};

function setVolStatus(text: string) {
  $('vol-status').textContent = text;
}

const player = new VolumePlayer(volumeLayer, level2, prepClient, {
  progress(frac, label) {
    const bar = $('vol-progress');
    const fill = bar.firstElementChild as HTMLElement;
    if (frac === null) {
      bar.classList.add('hidden');
      fill.style.width = '0';
      return;
    }
    bar.classList.remove('hidden');
    fill.style.width = `${frac * 100}%`;
    if (label) setVolStatus(label);
  },
  status: setVolStatus,
  shown(v) {
    $('vol-meta').textContent = `VCP ${v.vcp} · ${v.tilts[0].toFixed(1)}–${v.tilts[v.tilts.length - 1].toFixed(1)}°`;
    updateSection();
  },
});
if (import.meta.env.DEV) Object.assign(window, { __player: player });

function volStyle(): VolumeStyle {
  const f = FIELDS[vol.field];
  const th = f.mix ? FIELDS.ref.th.def : vol.th[vol.field];
  return {
    lut: volumeLut(f, th),
    maskLut: f.maskDbz !== null ? maskLut(f.maskDbz) : null,
    density: vol.density,
    iso: shellLevels(f, th),
    baseKm: vol.th.mix,
    nearest: f.moment === 'VEL',
  };
}

function volTargetTime(): number {
  const f = allFrames()[state.index];
  if (f?.kind === 'obs') return f.time;
  return state.obs[state.obs.length - 1]?.time ?? state.archiveEnd ?? Date.now();
}

/** Watching the present: live mode at the newest scan (or the forecast past it). */
function isLiveView() {
  return state.archiveEnd === null && !state.playing && state.index >= state.obs.length - 1;
}

function updateKmPerPx() {
  const c = map.getCenter();
  player.kmPerPx = (40075 * Math.cos((c.lat * Math.PI) / 180)) / (512 * 2 ** map.getZoom());
}
map.on('zoomend', updateKmPerPx);

async function refreshVolumeList(force = false) {
  if (!state.site) return;
  const end = state.archiveEnd ?? Date.now();
  const key = `${state.site.id}|${state.archiveEnd}|${state.hours}`;
  // live: poll often so new scans morph in soon after they land
  const maxAge = state.archiveEnd === null ? 25000 : 600000;
  if (force || key !== vol.listFor || Date.now() - vol.listAt > maxAge) {
    const start = end - Math.max(state.hours, 1) * 3600000 - 15 * 60000;
    try {
      const list = await listVolumes(state.site.id, start, end + 10 * 60000);
      if (key !== `${state.site.id}|${state.archiveEnd}|${state.hours}`) return;
      vol.list = list;
      vol.listFor = key;
      vol.listAt = Date.now();
    } catch {
      /* keep the old list */
    }
  }
  if (vol.on && state.site) player.setList(state.site.id, vol.list);
  if (vol.on && !vol.list.length) setVolStatus('No Level II data');
}

function scheduleVolume() {
  if (!vol.on) return;
  if (state.mode !== 'site' || !state.site) {
    setVolStatus('Pick a radar');
    return;
  }
  updateKmPerPx();
  try {
    player.setClock(volTargetTime(), { live: isLiveView(), playing: state.playing, tweenMs: 1000 / state.fps });
  } catch (e) {
    // never let the volume break the timeline
    console.error(e);
  }
  refreshVolumeList();
}

/** The 2D scan under the volume: a faint floor, or hidden for pure volumes. */
function applyRadarOpacity() {
  radar.setOpacity(vol.on ? (vol.floor ? state.opacity * 0.32 : 0) : state.opacity);
}

function setVolumeOn(on: boolean) {
  if (on && (state.mode !== 'site' || !state.site)) {
    toast('Pick a radar site to see its 3D volume');
    $<HTMLInputElement>('vol-on').checked = false;
    return;
  }
  vol.on = on;
  $<HTMLInputElement>('vol-on').checked = on;
  $('vol-dot').classList.toggle('hidden', !on);
  volumeLayer.visible = on;
  if (on) {
    vol.saved = { terrain3d: state.terrain3d };
    if (!state.terrain3d) set3D(true);
    radar.zmode = 2;
    applyRadarOpacity();
    volumeLayer.exaggeration = +$<HTMLInputElement>('vol-exag').value;
    setPane('volume');
    player.setField(vol.field);
    player.setBase(vol.th.mix);
    player.setSmooth(vol.smooth);
    player.style(volStyle());
    player.start();
    scheduleVolume();
  } else {
    player.stop();
    applyRadarOpacity();
    if (vol.saved && !vol.saved.terrain3d && state.terrain3d) set3D(false);
    else apply3D(false);
    vol.saved = null;
    setVolStatus('Off');
    closeSection();
  }
  updateSweep();
  updateLiveChip();
  map.triggerRepaint();
  writeHash();
}

function setVolField(field: string, write = true) {
  vol.field = field;
  const f = FIELDS[field];
  for (const b of $('vol-field').querySelectorAll<HTMLElement>('button')) b.classList.toggle('active', b.dataset.v === field);
  const st = document.querySelector<HTMLElement>('.stepper[data-for=vol-th]')!;
  const input = $<HTMLInputElement>('vol-th');
  st.dataset.min = String(f.th.min);
  st.dataset.max = String(f.th.max);
  st.dataset.step = String(f.th.step);
  input.min = String(f.th.min);
  input.max = String(f.th.max);
  input.step = String(f.th.step);
  input.value = String(vol.th[field]);
  $('vol-th-label').textContent = f.th.label;
  $('vol-th-out').textContent = (f.thFmt ?? f.fmt)(vol.th[field]);
  // the mix has its own look: surface/cloud styles don't apply
  $('vol-mode-row').classList.toggle('hidden', !!f.mix);
  $('vol-shadows-row').classList.toggle('hidden', !f.mix);
  player.setField(field);
  player.style(volStyle());
  updateSection();
  if (write) writeHash();
}

$<HTMLInputElement>('vol-on').addEventListener('change', (e) => setVolumeOn((e.target as HTMLInputElement).checked));
$('vol-field').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('button');
  if (b) setVolField(b.dataset.v!);
});
let baseTimer = 0;
$<HTMLInputElement>('vol-th').addEventListener('input', (e) => {
  vol.th[vol.field] = +(e.target as HTMLInputElement).value;
  $('vol-th-out').textContent = (FIELDS[vol.field].thFmt ?? FIELDS[vol.field].fmt)(vol.th[vol.field]);
  player.style(volStyle());
  if (FIELDS[vol.field].mix) {
    // the cloud base changes the lighting too: rebuild once the control settles
    clearTimeout(baseTimer);
    baseTimer = window.setTimeout(() => player.setBase(vol.th.mix), 450);
  }
});
$<HTMLInputElement>('vol-density').addEventListener('input', (e) => {
  vol.density = +(e.target as HTMLInputElement).value;
  player.style(volStyle());
});
$<HTMLInputElement>('vol-exag').addEventListener('input', (e) => {
  const v = +(e.target as HTMLInputElement).value;
  $('vol-exag-out').textContent = `${v}×`;
  volumeLayer.exaggeration = v;
  volumeLayer.invalidate();
});
$('vol-quality').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('button');
  if (!b) return;
  for (const x of $('vol-quality').querySelectorAll('button')) x.classList.toggle('active', x === b);
  volumeLayer.quality = +b.dataset.v!;
  volumeLayer.invalidate();
});
$<HTMLInputElement>('vol-smooth').addEventListener('change', (e) => {
  vol.smooth = (e.target as HTMLInputElement).checked;
  player.setSmooth(vol.smooth);
  scheduleVolume();
});
{
  const box = $<HTMLInputElement>('vol-shadows');
  box.checked = volumeLayer.shadows = localStorage.getItem('wxer.shadows') !== '0';
  box.addEventListener('change', () => {
    volumeLayer.shadows = box.checked;
    localStorage.setItem('wxer.shadows', box.checked ? '1' : '0');
    volumeLayer.invalidate();
  });
}
$<HTMLInputElement>('vol-floor').addEventListener('change', (e) => {
  vol.floor = (e.target as HTMLInputElement).checked;
  applyRadarOpacity();
});
setVolField(vol.field, false);

// --- cross-section tool ------------------------------------------------------


function startSectionDraw() {
  if (!vol.on) setVolumeOn(true);
  if (!vol.on) return;
  clearSectionLine();
  xs.drawing = true;
  document.body.classList.add('drawing-xs');
  $('vol-xs').classList.add('on');
  toast('Click two points on the map to slice the volume');
}

function cancelSectionDraw() {
  xs.drawing = false;
  document.body.classList.remove('drawing-xs');
  $('vol-xs').classList.remove('on');
  if (!xs.b) clearSectionLine();
}

function clearSectionLine() {
  for (const m of xs.markers) m.remove();
  xs.markers = [];
  xs.a = xs.b = null;
  xs.result = null;
  (map.getSource('xs') as maplibregl.GeoJSONSource | undefined)?.setData(emptyFC());
  volumeLayer.setClip(null);
}

function closeSection() {
  cancelSectionDraw();
  clearSectionLine();
  $('xsec').classList.add('hidden');
}

function drawSectionLine() {
  const coords = [xs.a, xs.b ?? xs.a].filter(Boolean) as [number, number][];
  (map.getSource('xs') as maplibregl.GeoJSONSource | undefined)?.setData({
    type: 'FeatureCollection',
    features: coords.length === 2 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } }] : [],
  });
}

function addHandle(which: 'a' | 'b', at: [number, number]) {
  const el = document.createElement('div');
  el.className = 'xs-handle';
  const m = new maplibregl.Marker({ element: el, draggable: true }).setLngLat(at).addTo(map);
  m.on('drag', () => {
    const p = m.getLngLat();
    xs[which] = [p.lng, p.lat];
    drawSectionLine();
    if (xs.a && xs.b) volumeLayer.setClip([xs.a, xs.b]);
  });
  m.on('dragend', updateSection);
  xs.markers.push(m);
}

map.on('click', (e) => {
  if (!xs.drawing) return;
  const p: [number, number] = [e.lngLat.lng, e.lngLat.lat];
  if (!xs.a) {
    xs.a = p;
    addHandle('a', p);
    drawSectionLine();
    return;
  }
  xs.b = p;
  addHandle('b', p);
  cancelSectionDraw();
  drawSectionLine();
  volumeLayer.setClip([xs.a, xs.b]);
  $('xsec').classList.remove('hidden');
  updateSection();
});
map.on('mousemove', (e) => {
  if (!xs.drawing || !xs.a || xs.b) return;
  (map.getSource('xs') as maplibregl.GeoJSONSource | undefined)?.setData({
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [xs.a, [e.lngLat.lng, e.lngLat.lat]] } }],
  });
});

function updateSection() {
  const cur = player.primary;
  if (!xs.a || !xs.b || !cur) return;
  const f = FIELDS[vol.field];
  const top = Math.min(20, Math.max(8, Math.ceil(echoTopKm(cur) + 1)));
  xs.result = computeSection(cur, f, xs.a, xs.b, 640, 200, top);
  xs.geom = drawSection($<HTMLCanvasElement>('xsec-canvas'), xs.result, f);
  $('xsec-title').textContent = `${f.label} cross-section`;
  $('xsec-meta').textContent = `${xs.result.lengthKm.toFixed(0)} km · ${new Date(cur.time).toISOString().slice(11, 16)}Z`;
  $('xsec-read').textContent = '';
}

$('xsec-canvas').addEventListener('mousemove', (e) => {
  const r = xs.result;
  const g = xs.geom;
  if (!r || !g) return;
  const rect = (e.target as HTMLElement).getBoundingClientRect();
  const x = (e.clientX - rect.left - g.padL) / g.pw;
  const y = (e.clientY - rect.top - g.padT) / g.ph;
  if (x < 0 || x > 1 || y < 0 || y > 1) {
    $('xsec-read').textContent = '';
    return;
  }
  const i = Math.min(r.cols - 1, Math.floor(x * r.cols));
  const j = Math.min(r.rows - 1, Math.floor(y * r.rows));
  const code = r.codes[j * r.cols + i];
  const f = FIELDS[vol.field];
  const val = code > 1 ? f.fmt(f.value(code)) : code === 1 ? 'range folded' : '—';
  $('xsec-read').textContent = `${(x * r.lengthKm).toFixed(0)} km · ${((1 - y) * r.topKm).toFixed(1)} km up · ${val}`;
});
$('xsec-close').addEventListener('click', closeSection);
$('vol-xs').addEventListener('click', () => (xs.drawing ? cancelSectionDraw() : startSectionDraw()));
window.addEventListener('resize', () => {
  if (xs.result) xs.geom = drawSection($<HTMLCanvasElement>('xsec-canvas'), xs.result, FIELDS[vol.field]);
});
$('vol-mode').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('button');
  if (!b) return;
  for (const x of $('vol-mode').querySelectorAll('button')) x.classList.toggle('active', x === b);
  volumeLayer.mode = b.dataset.v as 'surface' | 'cloud';
  volumeLayer.invalidate();
});

// ---------------------------------------------------------------------------
// Lightning (GOES GLM): the engine reads this every frame. Started only after the
// map's 'load': its 30 fps GeoJSON updates keep the map from ever counting as
// loaded, and 'load' (which boots the app) would then never fire.
const startLightning = () => lightning.start(() => {
  const f = allFrames()[state.index];
  const site = state.mode === 'site' ? state.site : null;
  // a fixed area per view, so panning doesn't refetch: ~260 km around a radar, or CONUS
  const dLon = site ? 2.4 / Math.cos((site.lat * Math.PI) / 180) : 0;
  const bbox: [number, number, number, number] = site
    ? [site.lon - dLon, site.lat - 2.4, site.lon + dLon, site.lat + 2.4]
    : [-130, 20, -60, 55];
  return {
    on: state.toggles.lightning,
    live: isLiveView(),
    playing: state.playing,
    T: f?.kind === 'obs' ? f.time : volTargetTime(),
    bbox,
    clouds: vol.on && vol.field === 'mix' && volumeLayer.visible,
    baseKm: vol.th.mix,
  };
});
if (map.loaded()) startLightning();
else map.once('load', startLightning);
// the sea's sun and sea state follow the displayed time
setInterval(() => {
  const f = allFrames()[state.index];
  const t = isLiveView() || !f ? Date.now() : f.kind === 'obs' ? f.time : volTargetTime();
  if (t !== night.time) map.triggerRepaint();
  ocean.time = night.time = t;
  updateAtmosphereSun();
}, 250);
