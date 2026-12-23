import './desktop.ts';
import { Lightning } from './lightning/engine.ts';
import { OceanLayer } from './ocean/OceanLayer.ts';
import { CloudLayer, skyColors } from './render/CloudLayer.ts';
import { BuildingLayer } from './render/BuildingLayer.ts';
import { gpuName, guessTier, profile, type GfxSetting } from './gfx.ts';
import { GLOBE_PROJECTION } from './render/globe.ts';
import { NIGHT_LIGHTS_SOURCE, NightLayer } from './render/NightLayer.ts';
import { sunEcef, sunLocal } from './sun.ts';
import { VolumeLayer, echoTop as echoTopKm, type VolumeStyle } from './render/VolumeLayer.ts';
import { VolumePlayer } from './level2/player.ts';
import { PrepClient } from './level2/prepClient.ts';
import { Level2Loader, listVolumes, type VolumeKey } from './level2/loader.ts';
import { FIELDS, volumeLut, maskLut, shellLevels } from './level2/style.ts';
import { computeSection, drawSection, type SectionResult } from './ui/section.ts';
import { splashDismissed, splashDone, splashStage } from './ui/splash.ts';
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
import { OutlookLayer, daysFor, kindsFor, fixSel, outlookDate, validText, KIND_LABEL, SERIES_LABEL, type OutlookSel, type OutlookSeries, type OutlookKind } from './layers/outlook.ts';
import { TrafficLayer } from './traffic/TrafficLayer.ts';
import { poseAt } from './traffic/flights.ts';
import { dist as trafficDist } from './traffic/amtrak.ts';
import { showMenu, closeMenu, type MenuEntry } from './ui/contextMenu.ts';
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
  /** no product on the map (the chip's ×): nothing loads until one is picked */
  none: false,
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
  toggles: { alerts: true, outlook: false, sites: true, sweep: true, underlay: false, rings: true, lightning: true, ocean: true, daynight: true, clouds: true, buildings: true, flights: false, trains: false },
  basemap: 'satellite' as 'light' | 'satellite',
  terrain3d: false,
  exag: 1.5,
  radarZ: 'beam' as 'beam' | 'ground',
  outlook: { series: 'severe', day: 1, kind: 'cat' } as OutlookSel,
  generation: 0,
};

// ---------------------------------------------------------------------------
// Saved settings: layer toggles, map and radar options, and the last view and
// product (the URL hash), restored on the next visit. A link with a hash wins over
// the saved product, so shared links still open what was shared.

const SETTINGS_KEY = 'wxer.settings';
type View = { center: [number, number]; zoom: number; bearing: number; pitch: number };
type Saved = {
  toggles?: Partial<typeof state.toggles>;
  opacity?: number;
  basemap?: typeof state.basemap;
  exag?: number;
  radarZ?: typeof state.radarZ;
  fps?: number;
  outlook?: Partial<OutlookSel>;
  hash?: string;
  view?: View;
};
const saved: Saved = (() => {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
    return s && typeof s === 'object' ? s : {};
  } catch {
    return {};
  }
})();
{
  const num = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  for (const k of Object.keys(state.toggles) as (keyof typeof state.toggles)[])
    if (typeof saved.toggles?.[k] === 'boolean') state.toggles[k] = saved.toggles[k]!;
  if (num(saved.opacity, 0.2, 1)) state.opacity = saved.opacity!;
  if (saved.basemap === 'light' || saved.basemap === 'satellite') state.basemap = saved.basemap;
  if (num(saved.exag, 1, 4)) state.exag = saved.exag!;
  if (saved.radarZ === 'beam' || saved.radarZ === 'ground') state.radarZ = saved.radarZ;
  if (num(saved.fps, 1, 30)) state.fps = saved.fps!;
  if (saved.outlook && typeof saved.outlook === 'object' && !Array.isArray(saved.outlook)) state.outlook = fixSel(saved.outlook);
  const v = saved.view;
  if (!(v && Array.isArray(v.center) && num(v.center[0], -540, 540) && num(v.center[1], -90, 90) && num(v.zoom, 0, 22) && num(v.bearing, -360, 360) && num(v.pitch, 0, 85)))
    delete saved.view;
}
let saveTimer = 0;
/** write the settings (debounced: sliders and camera moves call this often) */
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    const { toggles, opacity, basemap, exag, radarZ, fps } = state;
    const out: Saved = { toggles, opacity, basemap, exag, radarZ, fps, outlook: state.outlook, hash: location.hash, view: saved.view };
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(out));
    } catch {
      // storage full or blocked (private mode): settings just aren't kept
    }
  }, 400);
}

const valueLuts = new Map<string, ValueLut>();
const decoder = new DecoderPool();
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
/**
 * Set markup only when it changed. Several panels are re-rendered on every timeline
 * step; rebuilding identical DOM (the legend's <img> included) on each animation frame
 * costs a parse, a layout and an image decode for nothing.
 */
const lastHTML = new WeakMap<Element, string>();
function setHTML(el: Element, html: string): boolean {
  if (lastHTML.get(el) === html) return false;
  lastHTML.set(el, html);
  el.innerHTML = html;
  return true;
}
/** (re)start a one-shot CSS animation class (see "motion" in style.css) */
function replay(el: Element, cls: string, ms = 700) {
  el.classList.remove(cls);
  void (el as HTMLElement).offsetWidth; // restart it if it's still running
  el.classList.add(cls);
  const t = +((el as HTMLElement).dataset.replayTimer ?? 0);
  clearTimeout(t);
  (el as HTMLElement).dataset.replayTimer = String(window.setTimeout(() => el.classList.remove(cls), ms));
}
function setText(el: Element, text: string) {
  if (el.textContent !== text) el.textContent = text;
}

// ---------------------------------------------------------------------------
// Map

// Satellite imagery. With a MapTiler key (VITE_MAPTILER_KEY in .env.local) it's
// MapTiler Satellite: aerial photography down to ~0.5 m or better over the US, one
// product designed to blend across zooms. Without one, or if the key is rejected,
// it's the keyless EOX Sentinel-2 cloudless mosaic (10 m, so stretched past z14).
const MAPTILER_KEY = (import.meta.env.VITE_MAPTILER_KEY as string | undefined)?.trim() || '';
const EOX_IMAGERY: maplibregl.RasterSourceSpecification = {
  type: 'raster',
  tiles: ['https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/{z}/{y}/{x}.jpg'],
  tileSize: 256,
  maxzoom: 14, // 10 m imagery: deeper zooms stretch these rather than switch sources
  attribution:
    '<a href="https://s2maps.eu" target="_blank">Sentinel-2 cloudless</a> by EOX IT Services GmbH (contains modified Copernicus Sentinel data 2020)',
};
let satelliteSourceP: Promise<maplibregl.RasterSourceSpecification> | null = null;
function satelliteSource() {
  return (satelliteSourceP ??= (async () => {
    if (!MAPTILER_KEY) return EOX_IMAGERY;
    const url = `https://api.maptiler.com/tiles/satellite-v2/tiles.json?key=${encodeURIComponent(MAPTILER_KEY)}`;
    try {
      // check the key once up front: a rejected key would otherwise be a blank globe
      const r = await fetch(url);
      if (!r.ok) throw new Error(`MapTiler satellite: HTTP ${r.status}`);
      const tj = (await r.json()) as { tiles?: string[]; maxzoom?: number; minzoom?: number; attribution?: string; tileSize?: number };
      if (!tj.tiles?.length) throw new Error('MapTiler satellite: no tiles in TileJSON');
      return {
        type: 'raster',
        tiles: tj.tiles,
        tileSize: tj.tileSize ?? 512,
        minzoom: tj.minzoom ?? 0,
        maxzoom: tj.maxzoom ?? 20,
        attribution: tj.attribution,
      } as maplibregl.RasterSourceSpecification;
    } catch (e) {
      console.warn('MapTiler satellite unavailable, using Sentinel-2 cloudless', e);
      return EOX_IMAGERY;
    }
  })());
}

// How close the map can get: real-scale aircraft and trains need it (a 40 m airliner
// is ~20 px at 15), and so does MapTiler's sub-metre imagery; 10 m Sentinel-2 is
// just blur past 15.
function maxZoomFor() {
  return state.toggles.flights || state.toggles.trains ? 19 : MAPTILER_KEY ? 18 : 15;
}

const BASEMAPS: Record<string, string | StyleSpecification | (() => Promise<StyleSpecification>)> = {
  light: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
  // Satellite imagery (see satelliteSource) under the labels and boundaries of CARTO's
  // dark vector style (same keyless tiles as the dark basemap).
  // Not USGS National Map imagery: it switches from a brown global mosaic to NAIP
  // aerials at z9, a visible change of imagery while zooming (and in tilted views).
  satellite: async () => {
    const [base, imagery] = await Promise.all([
      fetch('https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json').then((r) => r.json() as Promise<StyleSpecification>),
      satelliteSource(),
    ]);
    const keep = base.layers.filter((l) => l.type === 'symbol' || (l.type === 'line' && /boundary|admin/i.test(l.id)));
    return {
      ...base,
      sources: { ...base.sources, imagery },
      layers: [
        { id: 'imagery', type: 'raster', source: 'imagery', paint: { 'raster-saturation': -0.2, 'raster-brightness-max': 0.72 } },
        ...keep,
      ],
    };
  },
};

maplibregl.setWorkerUrl(maplibreWorkerUrl);
splashStage('Loading the basemap…', 0.12);

// Start on the satellite map (with the globe), built before the map so there's no
// flash of another style; the light map if its pieces can't be fetched.
const initialStyle: string | StyleSpecification = await (async () => {
  if (state.basemap === 'light') return BASEMAPS.light as string;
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
  center: saved.view?.center ?? [-96.5, 38.6],
  zoom: saved.view?.zoom ?? 3.9,
  bearing: saved.view?.bearing ?? 0,
  pitch: saved.view?.pitch ?? 0,
  minZoom: 1.5,
  maxZoom: maxZoomFor(),
  maxPitch: 85, // (to the horizon at ground level: the sky and the sun low in it)
  attributionControl: false,
  hash: false,
  canvasContextAttributes: { antialias: false },
});
map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
// on a phone the credits start folded to their (i): opened, they cover a strip of map
if (matchMedia('(max-width: 640px), (pointer: coarse) and (max-height: 500px)').matches) {
  map.once('load', () => {
    const a = document.querySelector('.maplibregl-ctrl-attrib');
    a?.classList.remove('maplibregl-compact-show');
    a?.removeAttribute('open');
  });
}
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
// SPC convective outlooks, under the warnings
const outlook = new OutlookLayer(map);
outlook.set(state.outlook);
outlook.onUpdate = () => {
  renderToggles();
  renderOutlook();
};
const lightning = new Lightning(map, volumeLayer);
const ocean = new OceanLayer();
const night = new NightLayer();
const clouds = new CloudLayer();
// live aircraft (ADS-B) and Amtrak trains as 3D models, and Amtrak's network
const traffic = new TrafficLayer();
if (import.meta.env.DEV) Object.assign(window, { __traffic: traffic });
traffic.onStatus = () => renderToggles();
map.on('click', 'traffic-pts', (e) => {
  const p = e.features?.[0]?.properties as { k?: string; id?: string } | undefined;
  const html = p?.k && p.id ? traffic.describe(p.k, p.id) : null;
  if (!html || !p?.k || !p.id) return;
  const { k, id } = p as { k: string; id: string };
  const pop = new maplibregl.Popup({ closeButton: false, maxWidth: '300px', className: 'wx-popup' })
    .setLngLat(e.lngLat)
    .setHTML(`${html}<br><button class="traffic-follow">Follow in 3D</button>`)
    .addTo(map);
  pop.getElement().querySelector('button')?.addEventListener('click', () => {
    pop.remove();
    traffic.follow(k, id);
  });
});
map.on('mouseenter', 'traffic-pts', () => (map.getCanvas().style.cursor = 'pointer'));
map.on('mouseleave', 'traffic-pts', () => (map.getCanvas().style.cursor = ''));
let oceanSummary = '';
ocean.onSummary = (t) => {
  if (t === oceanSummary) return;
  oceanSummary = t;
  renderToggles();
};
lightning.onFlashes = (list) => ocean.setFlashes(list);
if (import.meta.env.DEV) Object.assign(window, { __ocean: ocean, __night: night, __traffic: traffic });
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

// ---------------------------------------------------------------------------
// 3D buildings: OpenStreetMap footprints and heights (OpenMapTiles schema), drawn by our
// own layer (src/render/BuildingLayer.ts): textured facades shaded with the map's own
// colours, sun shadows, lit windows at night, LOD and an upscaler. Tiles from MapTiler
// with the key, else OpenFreeMap (no key).
const buildings = new BuildingLayer(
  MAPTILER_KEY ? `https://api.maptiler.com/tiles/v3/tiles.json?key=${MAPTILER_KEY}` : 'https://tiles.openfreemap.org/planet',
);
function updateBuildings() {
  buildings.visible = state.toggles.buildings;
  buildings.realSun = state.toggles.daynight && state.basemap === 'satellite';
  buildings.time = night.time;
}

/** The animated sea goes right above the basemap's water fill (or satellite imagery). */
function attachOcean() {
  // The ocean finds the water on screen: ocean-pre captures the map so far, ocean-key
  // paints the basemap's water in key colours, and ocean turns the difference into the
  // animated sea. All three go above the water fill, the satellite imagery and the
  // terrain's hillshade (its relief would otherwise show the sea floor through the waves).
  for (const id of [clouds.id, buildings.id, buildings.pre.id, ocean.id, ocean.keyId, ocean.pre.id, night.id, night.roadsId, night.lightsId, night.pre.id]) if (map.getLayer(id)) map.removeLayer(id);
  const layers = map.getStyle().layers;
  let at = -1;
  let source: string | undefined;
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i];
    const sl = 'source-layer' in l ? l['source-layer'] : undefined;
    if (sl === 'water' && 'source' in l && typeof l.source === 'string') source ??= l.source;
    if ((l.type === 'fill' && sl === 'water') || l.id === 'imagery' || l.id === 'hillshade') at = i;
  }
  // straight after that layer in the full order: getStyle() leaves custom layers out, so
  // its next layer could lie past the radar, and the night and the sea, put over the
  // radar, shaded it as ground (turning 3D on, which adds the hillshade, did exactly that)
  const order = map.getLayersOrder();
  const atId = layers[Math.max(at, 0)]?.id;
  const before = atId ? order[order.indexOf(atId) + 1] : order[0];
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
  if (source) {
    // tilted, far tiles come from lower zooms, whose water is simplified enough to spill
    // over shores (the sea then covers land): keep the water's
    // source within a few zoom levels of the near ground
    try {
      map.setSourceTileLodParams(4, 6, source);
    } catch (e) {
      console.error('water detail', e);
    }
    ocean.basemap = state.basemap;
    map.addLayer(ocean.pre, before);
    map.addLayer(ocean.keyLayer(source), before);
    map.addLayer(ocean, before);
  }
  // 3D buildings on the ground, over the night and the sea, under the clouds, labels and
  // the traffic (which goes on top of everything)
  try {
    // (their own materials everywhere: tinting them from a capture of the imagery on
    // screen gave blotchy roofs, and a different look at the screen's edges, where the
    // capture ran out)
    map.addLayer(buildings, before);
    // street names and house numbers lie flat on the ground: under the buildings, which
    // would otherwise wear them like stickers
    for (const l of map.getStyle().layers) {
      const sl = 'source-layer' in l ? l['source-layer'] : undefined;
      if (l.type === 'symbol' && (sl === 'roads' || sl === 'buildings' || sl === 'transportation_name' || sl === 'housenumber')) map.moveLayer(l.id, buildings.id);
    }
  } catch (e) {
    console.error('building layer failed', e);
    for (const id of [buildings.id, buildings.pre.id]) if (map.getLayer(id)) map.removeLayer(id);
  }
  // real clouds over the ground, the night and the sea, under borders, labels and radar
  try {
    map.addLayer(clouds, before);
  } catch (e) {
    console.error('cloud layer failed', e);
    if (map.getLayer(clouds.id)) map.removeLayer(clouds.id);
  }
}

// The sky: the horizon colours for tilted 3D views, and the atmosphere's glow around the
// globe when zoomed out (it fades as the globe flattens into the map)
// On the satellite map, close in, the sky and the fog over the ground take the colours of
// the real sky for the sun over the view (the cloud layer paints the sky itself, with the
// sun; these match its zenith and horizon), and go back to the dark of space zoomed out.
let skyKey = '';
function applySky(force = true) {
  const light = state.basemap === 'light';
  let skyC: maplibregl.ExpressionSpecification | string = light ? '#cfd8e6' : '#0c0e13';
  let horC: maplibregl.ExpressionSpecification | string = light ? '#eef2f7' : '#262a33';
  let fogC: maplibregl.ExpressionSpecification | string = light ? '#e9edf2' : '#141416';
  if (!light) {
    const c = map.getCenter();
    const sun = state.toggles.daynight ? sunLocal(sunEcef(night.time), c.lat, c.lng) : ([0.35, 0.3, 0.88] as [number, number, number]);
    const k = skyColors(sun);
    const key = `${k.zenith}|${k.horizon}`;
    if (!force && key === skyKey) return;
    skyKey = key;
    const z = (far: string, near: string): maplibregl.ExpressionSpecification => ['interpolate', ['linear'], ['zoom'], 5.5, far, 7, near];
    skyC = z('#0c0e13', k.zenith);
    horC = z('#262a33', k.horizon);
    fogC = z('#141416', k.horizon);
  } else if (!force) return;
  map.setSky({
    'sky-color': skyC,
    'horizon-color': horC,
    'fog-color': fogC,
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
  if (!force && Math.abs(t - atmoSunAt) < 60000 && atmoSunKey.endsWith(`|${map.getZoom() >= 11}`)) return;
  const real = state.toggles.daynight && state.basemap === 'satellite';
  // close in, the light shades the terrain: the sun over the view, in the
  // local frame (azimuth from north, angle from the zenith). Zoomed out it places the
  // globe's atmosphere glow, in the planet frame.
  const local = map.getZoom() >= 11;
  let az = 210, polar = 30;
  if (local) {
    const c = map.getCenter();
    const s = real ? sunLocal(sunEcef(t), c.lat, c.lng) : ([0.35, 0.3, 0.88] as [number, number, number]);
    az = (((Math.atan2(s[0], s[1]) * 180) / Math.PI) + 360) % 360;
    // (a sun under the horizon would light the terrain from below: keep it just above)
    polar = Math.min(84, (Math.acos(Math.max(-1, Math.min(1, s[2]))) * 180) / Math.PI);
  } else if (real) {
    const e = sunEcef(t); // x → (0,0), y → (0,90E), z → north
    const v = [-e[1], -e[2], -e[0]]; // minus the sun direction, in the planet frame
    polar = (Math.acos(Math.max(-1, Math.min(1, v[2]))) * 180) / Math.PI;
    az = (Math.atan2(v[1], v[0]) * 180) / Math.PI - 90;
    az = ((az % 360) + 360) % 360;
  }
  // (in half-degree steps: setLight restyles every layer, and while panning close in the
  // sun over the view moves a hair on every tick)
  az = Math.round(az * 2) / 2;
  polar = Math.round(polar * 2) / 2;
  const key = `${az}|${polar}|${real}|${local}`;
  if (key === atmoSunKey && !force) {
    atmoSunAt = t;
    return;
  }
  // Not gated on isStyleLoaded(): that stays false while any tile is still loading,
  // which with live radar and traffic is most of the time, so the real sun was
  // often never applied. setLight only needs the style document, which is there
  // from style.load on. If it isn't yet, nothing is recorded and the next tick retries.
  try {
    map.setLight({ anchor: real || local ? 'map' : 'viewport', position: [1.5, az, polar] });
  } catch {
    return;
  }
  atmoSunAt = t;
  atmoSunKey = key;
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
  outlook.attach('nws-alerts-fill-0');
  lightning.attach();
  if (!map.getLayer(volumeLayer.id)) map.addLayer(volumeLayer);
  else map.moveLayer(volumeLayer.id);
  if (!map.getLayer(traffic.id)) map.addLayer(traffic);
  else map.moveLayer(traffic.id);
  traffic.ensureMapLayers();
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
let mapLoaded = false;
map.on('load', () => {
  mapLoaded = true;
  alerts.start();
  outlook.start();
  boot();
});

// ---------------------------------------------------------------------------
// Loading screen: up until the map, the first timeline and the frame on screen
// (with the basemap under it) have all loaded.

/** set once the first timeline load has finished, however it ended */
let firstTimelineDone = false;

function sourceLoaded(id: string): boolean {
  // a missing source fires a map 'error' event (logged even when the throw is caught)
  return !!map.getSource(id) && map.isSourceLoaded(id);
}

/** The basemap's own tiles (not the radar frames, terrain or live GeoJSON overlays). */
function basemapLoaded(): boolean {
  const sources = map.getStyle()?.sources ?? {};
  for (const [id, src] of Object.entries(sources)) {
    if (src.type !== 'raster' && src.type !== 'vector') continue;
    if (id.startsWith('mosaic-') || id.startsWith('hrrr-') || id === 'dem' || id === 'dem-shade' || id === night.lightsSource) continue;
    if (!sourceLoaded(id)) return false;
  }
  return true;
}

function currentFrameLoaded(): boolean {
  const f = allFrames()[state.index];
  if (!f) return true; // nothing to show (no site picked, no scans, or the load failed)
  if (f.kind !== 'obs') return true;
  if (state.mode === 'mosaic') return sourceLoaded(`mosaic-${f.key}`);
  return f.status !== 'pending';
}

{
  const t0 = performance.now();
  let readyPolls = 0;
  const iv = window.setInterval(() => {
    if (splashDismissed()) return clearInterval(iv);
    // never hold the app hostage to one slow tile server
    const timedOut = performance.now() - t0 > 25000;
    let ready = false;
    if (!mapLoaded) splashStage('Loading the map…', 0.3, 0.5);
    else if (!firstTimelineDone)
      splashStage(state.mode === 'site' && state.site ? `Finding ${state.site.id} scans…` : 'Fetching national radar…', 0.5, 0.65);
    else if (!currentFrameLoaded())
      splashStage(state.mode === 'site' ? 'Decoding the latest scan…' : 'Drawing the latest radar…', 0.65, 0.88);
    else if (!basemapLoaded()) splashStage('Finishing the basemap…', 0.88, 0.97);
    else ready = true;
    // tiles can report loaded for a moment between requests: wait for a second look
    readyPolls = ready ? readyPolls + 1 : 0;
    if (readyPolls >= 2 || timedOut) {
      clearInterval(iv);
      warmShaders();
      splashDone();
    }
  }, 120);
}

// MapLibre compiles a layer's shaders the first time it draws it in a projection: the
// first zoom from the globe down to the flat map compiled a dozen programs in one frame
// (a ~200 ms freeze, mid-zoom). Under the loading screen, draw one frame in the morph
// and one on the tilted flat map (from the tiles already loaded, overzoomed), then put
// the camera back: those programs are ready before anyone zooms.
function warmShaders() {
  try {
    const cam = { center: map.getCenter(), zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing() };
    for (const v of [{ zoom: 5.75, pitch: 20 }, { zoom: 7.5, pitch: 50 }]) {
      map.jumpTo({ center: cam.center, ...v });
      map.redraw();
    }
    map.jumpTo(cam);
    map.redraw();
  } catch (e) {
    console.warn('shader warm-up skipped', e);
  }
}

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

// Product shortcuts: Shift + a letter jumps to a product family, keeping the tilt where the
// family has it (Shift+1…4 picks the tilt). Each lists its candidates best first; the
// first one the site has issued wins. In the national view the letters that have a
// mosaic pick it.
const PRODUCT_KEYS: { key: string; label: string; site: (t: string) => string[]; mosaic?: string }[] = [
  { key: 'R', label: 'Reflectivity', site: (t) => [`N${t}B`, `N${t}Q`, `N${t}R`, 'N0B', 'N0Q', 'N0R'], mosaic: 'bref' },
  { key: 'V', label: 'Velocity', site: (t) => [`N${t}G`, `N${t}U`, `N${t}V`, 'N0G', 'N0U', 'N0V'] },
  { key: 'S', label: 'Storm-relative velocity', site: (t) => [`N${t}S`, 'N0S'] },
  { key: 'Z', label: 'Differential reflectivity', site: (t) => [`N${t}X`, 'N0X'] },
  { key: 'C', label: 'Correlation coefficient', site: (t) => [`N${t}C`, 'N0C'] },
  { key: 'K', label: 'Specific differential phase', site: (t) => [`N${t}K`, 'N0K'] },
  { key: 'H', label: 'Hydrometeor classification', site: (t) => [`N${t}H`, 'N0H', 'HHC'] },
  { key: 'M', label: 'Composite reflectivity', site: () => ['NCR'], mosaic: 'cref' },
  { key: 'L', label: 'Long-range reflectivity', site: () => ['N0Z'] },
  { key: 'E', label: 'Echo tops', site: () => ['EET', 'NET'], mosaic: 'neet' },
  { key: 'I', label: 'Vertically integrated liquid', site: () => ['DVL', 'NVL'] },
  { key: 'P', label: 'Precipitation rate', site: () => ['DPR'], mosaic: 'ptype' },
  { key: 'A', label: 'One-hour accumulation', site: () => ['DAA', 'OHA'] },
  { key: 'T', label: 'Storm-total accumulation', site: () => ['DTA', 'PTA', 'DSP'] },
];
const TILT_CHARS = ['0', '1', '2', '3'];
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
        `<button class="prod ${active ? 'active' : ''}" style="--i:${html.length}" data-id="${active ? state.product : first}">
          <span class="prod-name"><span>${f.name}</span><span class="prod-res">${keyFor(f.ids) ? `<kbd title="Shift+${keyFor(f.ids)}">⇧${keyFor(f.ids)}</kbd>` : ''}${f.res}</span></span>${tilts}</button>`,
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

const mosaicKey = (id: string) => PRODUCT_KEYS.find((k) => k.mosaic === id)?.key;
function renderMosaicProducts() {
  $('mosaic-products').innerHTML =
    `<div class="group"><span class="dot yellow"></span>NWS national mosaics</div>` +
    MOSAICS.map(
      (m, i) =>
        `<button class="prod ${m.id === state.mosaic ? 'active' : ''}" style="--i:${i + 1}" data-m="${m.id}" ${state.archiveEnd && m.id !== 'bref' ? 'disabled style="opacity:.35"' : ''}>
          <span class="prod-name"><span>${m.name}</span><span class="prod-res">${mosaicKey(m.id) ? `<kbd title="Shift+${mosaicKey(m.id)}">⇧${mosaicKey(m.id)}</kbd>` : ''}${state.archiveEnd ? 'IEM archive' : 'CONUS · 1 km'}</span></span></button>`,
    ).join('') +
    `<div class="empty-note">Zoom in and click any radar dot for full-resolution single-site products.</div>`;
}
$('mosaic-products').addEventListener('click', (e) => {
  const t = (e.target as HTMLElement).closest<HTMLElement>('[data-m]');
  if (!t) return;
  state.mosaic = t.dataset.m!;
  state.none = false;
  renderMosaicProducts();
  writeHash();
  loadTimeline();
});

function setMode(mode: 'mosaic' | 'site') {
  state.none = false;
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
  { key: 'outlook', label: 'SPC outlooks', meta: () => (state.toggles.outlook ? outlookHeadline() : 'severe storms · fire weather') },
  { key: 'clouds', label: 'Satellite clouds (3D)', meta: () => (clouds.radar ? 'hidden under radar · ' : '') + (clouds.data.status ? `${clouds.data.status} · ${clouds.data.source || 'GOES'}` : 'GOES + GFS') },
  { key: 'buildings', label: '3D buildings', meta: () => `zoom 14+ · OpenStreetMap · ${MAPTILER_KEY ? 'MapTiler' : 'OpenFreeMap'}` },
  { key: 'ocean', label: 'Ocean waves', meta: () => (oceanSummary ? `${oceanSummary} · Open-Meteo` : 'Open-Meteo') },
  { key: 'sweep', label: 'Live radar sweep', siteOnly: true },
  { key: 'underlay', label: 'National mosaic underlay', siteOnly: true },
  { key: 'rings', label: 'Range rings', siteOnly: true },
];
// the layers with a button of their own in the right-hand column, not a row in the
// layers panel; the tooltip carries what the row's note did
const QUICK: { key: keyof typeof state.toggles; label: string; meta?: () => string }[] = [
  { key: 'sites', label: 'Radar sites' },
  { key: 'lightning', label: 'Lightning', meta: () => (lightningCount ? `${lightningCount} / 5 min · GOES` : 'GOES') },
  { key: 'daynight', label: 'Day & night', meta: () => (state.basemap === 'satellite' ? 'real sun · NASA night lights' : 'satellite map') },
  { key: 'flights', label: 'Live flights (3D)', meta: () => (state.toggles.flights && traffic.flights.status ? `${traffic.flights.status} · ADS-B` : 'ADS-B · adsb.fi') },
  { key: 'trains', label: 'Amtrak trains (3D)', meta: () => (state.toggles.trains && traffic.amtrak.status ? `${traffic.amtrak.status} · Amtraker` : 'Amtraker · NTAD routes') },
];
function renderQuick() {
  for (const t of QUICK) {
    const b = document.querySelector<HTMLElement>(`#layer-tools [data-k="${t.key}"]`);
    if (!b) continue;
    const on = state.toggles[t.key];
    b.classList.toggle('lit', on);
    b.setAttribute('aria-pressed', String(on));
    const meta = t.meta?.();
    b.title = `${t.label}: ${on ? 'on' : 'off'}${meta ? ` · ${meta}` : ''}`;
  }
}
$('layer-tools').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-k]');
  if (!b) return;
  const k = b.dataset.k as keyof typeof state.toggles;
  state.toggles[k] = !state.toggles[k];
  renderToggles();
  applyToggles();
  saveSettings();
  const t = QUICK.find((q) => q.key === k);
  if (t) toast(`${t.label.replace(' (3D)', '')} ${state.toggles[k] ? 'on' : 'off'}`);
});
function renderToggles() {
  renderQuick();
  const list = TOGGLES.filter((t) => !t.siteOnly || state.mode === 'site');
  const el = $('toggles');
  // the same rows: update them in place (so a switch slides over, rather than the row
  // being rebuilt already switched)
  const keys = list.map((t) => t.key).join();
  if (el.dataset.keys === keys) {
    for (const t of list) {
      const row = el.querySelector<HTMLElement>(`[data-k="${t.key}"]`);
      if (!row) continue;
      row.classList.toggle('on', state.toggles[t.key]);
      const meta = row.querySelector('.meta');
      if (meta) setText(meta, t.meta?.() ?? '');
    }
    return;
  }
  el.dataset.keys = keys;
  el.innerHTML = list
    .map(
      (t, i) =>
        `<div class="toggle ${state.toggles[t.key] ? 'on' : ''}" style="--i:${i}" data-k="${t.key}"><span>${t.label}<span class="meta">${t.meta?.() ?? ''}</span></span><span class="switch"></span></div>`,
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
  saveSettings();
  if (k === 'underlay') ensureUnderlay();
});
function applyToggles() {
  alerts.setVisible(state.toggles.alerts);
  outlook.setVisible(state.toggles.outlook);
  renderOutlook();
  ocean.on = state.toggles.ocean;
  night.on = state.toggles.daynight;
  clouds.visible = state.toggles.clouds;
  updateBuildings();
  map.triggerRepaint();
  traffic.setFlights(state.toggles.flights);
  traffic.setTrains(state.toggles.trains);
  map.setMaxZoom(maxZoomFor());
  ocean.realSun = state.toggles.daynight && state.basemap === 'satellite';
  updateAtmosphereSun(true);
  $('warn-count').classList.toggle('hidden', !state.toggles.alerts || !alertCount);
  for (const id of ['sites-dot', 'sites-label'])
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', state.toggles.sites ? 'visible' : 'none');
  updateRings();
  showIndex(state.index);
}

// ---------------------------------------------------------------------------
// SPC outlooks: the "SPC outlooks" card in the layers panel picks the series, day and
// type; while they're on, a card on the map (under the legend) names what's shown,
// steps the day with its arrows and keys the colours.

const weekday = (day: number) => outlookDate(day).toLocaleDateString([], { weekday: 'short', timeZone: 'UTC' });
const monthDay = (day: number) => outlookDate(day).toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
/** "Day 1 Mon · risk · up to slight" for the toggle's line */
function outlookHeadline(): string {
  const o = state.outlook;
  const top = outlook.key.filter((k) => !k.hatch).pop();
  const what = o.series === 'fire' ? 'fire' : o.kind === 'cat' ? 'risk' : KIND_LABEL[o.kind].toLowerCase();
  return `Day ${o.day} ${weekday(o.day)} · ${what}${outlook.loading ? '' : top ? ` · up to ${top.label.toLowerCase()}` : ''}`;
}
function renderOutlook() {
  const o = state.outlook;
  const seg = (id: string, items: [string, string][], active: string) =>
    setHTML($(id), items.map(([v, label]) => `<button data-v="${v}" class="${v === active ? 'active' : ''}">${label}</button>`).join(''));
  // the panel
  seg('ol-series', (['severe', 'fire'] as OutlookSeries[]).map((x) => [x, SERIES_LABEL[x]]), o.series);
  setHTML(
    $('ol-days'),
    daysFor(o.series)
      .map((d) => `<button data-v="${d}" class="${d === o.day ? 'active' : ''}"><b>Day ${d}</b><span>${weekday(d)} ${monthDay(d)}</span></button>`)
      .join(''),
  );
  const kinds = kindsFor(o.series, o.day);
  $('ol-kind-row').classList.toggle('hidden', kinds.length < 2);
  seg('ol-kind', kinds.map((k) => [k, KIND_LABEL[k]]), o.kind);
  setText($('ol-off'), state.toggles.outlook ? 'Hide outlooks' : 'Show on map');
  $('ol-off').classList.toggle('on', state.toggles.outlook);
  // the map card
  $('outlook-card').classList.toggle('hidden', !state.toggles.outlook);
  if (!state.toggles.outlook) return;
  const days = daysFor(o.series);
  $<HTMLButtonElement>('olc-prev').disabled = o.day <= days[0];
  $<HTMLButtonElement>('olc-next').disabled = o.day >= days[days.length - 1];
  setText($('olc-title'), `Day ${o.day} · ${weekday(o.day)}, ${monthDay(o.day)}`);
  setText($('olc-sub'), `SPC ${SERIES_LABEL[o.series].toLowerCase()} · ${o.kind === 'cat' ? 'categorical' : KIND_LABEL[o.kind].toLowerCase()}`);
  setHTML(
    $('olc-key'),
    outlook.loading
      ? '<span class="olc-note">Loading…</span>'
      : outlook.note
        ? `<span class="olc-note">${outlook.note}</span>`
        : outlook.key
            .map((k) => `<span class="olc-chip${k.hatch ? ' hatch' : ''}" style="--f:${k.fill || 'transparent'};--s:${k.stroke}"><i></i>${k.label}</span>`)
            .join(''),
  );
  setText($('olc-valid'), outlook.loading ? '' : validText(outlook));
}
function setOutlook(s: Partial<OutlookSel>) {
  state.outlook = fixSel({ ...state.outlook, ...s });
  outlook.set(state.outlook);
  // picking a day or type puts the outlook on the map
  if (!state.toggles.outlook) {
    state.toggles.outlook = true;
    applyToggles();
  }
  renderOutlook();
  renderToggles();
  saveSettings();
}
function showOutlook(on: boolean) {
  state.toggles.outlook = on;
  applyToggles();
  renderToggles();
  saveSettings();
}
const segPick = (id: string, f: (v: string) => void) =>
  $(id).addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-v]');
    if (b) f(b.dataset.v!);
  });
segPick('ol-series', (v) => setOutlook({ series: v as OutlookSeries }));
segPick('ol-days', (v) => setOutlook({ day: +v }));
segPick('ol-kind', (v) => setOutlook({ kind: v as OutlookKind }));
$('ol-off').addEventListener('click', () => showOutlook(!state.toggles.outlook));
$('olc-prev').addEventListener('click', () => setOutlook({ day: state.outlook.day - 1 }));
$('olc-next').addEventListener('click', () => setOutlook({ day: state.outlook.day + 1 }));
$('olc-x').addEventListener('click', () => showOutlook(false));

$<HTMLInputElement>('opacity').addEventListener('input', (e) => {
  state.opacity = +(e.target as HTMLInputElement).value;
  saveSettings();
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
  ocean.stillScale = p.ocean.still;
  const by = <T,>(high: T, balanced: T, low: T, ultra: T) => ({ high, balanced, low, ultra })[tier];
  // (ultra: the march runs at 0.5 of a 1× canvas, the same pixels as Low's 0.35 of 1.25×
  // would be ~0.44; with the 2D sheet zoomed out it only marches close in)
  clouds.scale = by(0.6, 0.5, 0.35, 0.5);
  clouds.steps = by(56, 40, 28, 20);
  clouds.lite = tier === 'ultra';
  // buildings: the upscaler's range (it adapts within it to frame times), the tile budget
  // and the shadow map
  buildings.maxScale = by(1, 0.85, 0.6, 0.75);
  buildings.minScale = by(0.6, 0.5, 0.4, 0.4);
  buildings.maxTiles = by(64, 44, 28, 24);
  buildings.shadowSize = by(2048, 2048, 1024, 1024);
  document.documentElement.classList.toggle('gfx-ultra', tier === 'ultra');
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
  saveSettings();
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
// (on a phone the box is folded to its icon: a tap anywhere on it opens it)
searchInput.parentElement!.addEventListener('click', () => searchInput.focus());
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
  state.none = false;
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
  state.none = false;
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
  if (state.none) {
    state.obs = [];
    radar.clear();
    mosaicFrames.clear();
    renderTimeline();
    setStatus('');
    showIndex(-1);
    firstTimelineDone = true;
    return;
  }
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
        firstTimelineDone = true;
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
    firstTimelineDone = true;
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
  firstTimelineDone = true;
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
    const cls = `${f.kind !== 'obs' ? 'fc' : ''} ${f.status === 'ok' ? 'ok' : f.status === 'err' ? 'err' : ''} ${k === state.index ? 'cur' : ''}`;
    if (els[k].className !== cls) els[k].className = cls;
  }
}

// toLocale*String(…, options) builds a new formatter on every call; these run per frame
const TIME_FMT = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });
const DATE_FMT = new Intl.DateTimeFormat([], { weekday: 'short', month: 'short', day: 'numeric' });
function fmtTime(t: number) {
  return TIME_FMT.format(t);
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
    setText($('tl-clock'), '--:--');
    setText($('tl-date'), '');
    setText($('tl-age'), '');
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
  setText($('tl-clock'), fmtTime(f.time));
  setText($('tl-date'), DATE_FMT.format(d) + ' · ' + d.toISOString().slice(11, 16) + 'Z');
  const badge = $('tl-badge');
  badge.textContent = f.kind === 'obs' ? 'OBSERVED' : f.kind === 'nowcast' ? 'NOWCAST' : 'HRRR';
  badge.className = `badge ${f.kind === 'obs' ? '' : 'fc'}`;
  const lastObs = state.obs[state.obs.length - 1]?.time ?? f.time;
  const ref = f.kind === 'obs' ? state.archiveEnd ?? Date.now() : lastObs;
  const mins = Math.round((f.kind === 'obs' ? ref - f.time : f.time - ref) / 60000);
  setText(
    $('tl-age'),
    f.kind === 'obs'
      ? state.archiveEnd
        ? ''
        : mins <= 0
          ? 'just now'
          : mins < 90
            ? `${mins} min ago`
            : `${(mins / 60).toFixed(1)} h ago`
      : `+${mins < 90 ? mins + ' min' : (mins / 60).toFixed(1) + ' h'}`,
  );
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
$<HTMLSelectElement>('tl-speed').value = String(state.fps);
$<HTMLSelectElement>('tl-speed').addEventListener('change', (e) => {
  state.fps = +(e.target as HTMLSelectElement).value;
  saveSettings();
});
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
// phones: the player's options (history, speed, archive) behind a button
$('btn-opts').addEventListener('click', (e) => {
  e.stopPropagation();
  const zone = $('timeline');
  const open = zone.classList.toggle('opts-open');
  $('btn-opts').setAttribute('aria-expanded', String(open));
});
document.addEventListener('pointerdown', (e) => {
  const zone = $('timeline');
  if (zone.classList.contains('opts-open') && !zone.contains(e.target as Node)) {
    zone.classList.remove('opts-open');
    $('btn-opts').setAttribute('aria-expanded', 'false');
  }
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
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  // Shift + letter: a product; Shift + 1…4: a tilt (by e.code: Shift+1 types "!")
  if (e.shiftKey) {
    const digit = /^Digit([1-4])$/.exec(e.code);
    if (digit) {
      e.preventDefault();
      tiltKey(+digit[1] - 1);
      return;
    }
    const letter = /^Key([A-Z])$/.exec(e.code);
    if (letter && productKey(letter[1])) {
      e.preventDefault();
      return;
    }
  }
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
  else if (e.key.toLowerCase() === 'h') toggleClean();
  else if (e.key === '3') set3D(!state.terrain3d);
  else if (e.key.toLowerCase() === 'v') setVolumeOn(!vol.on);
  else if (e.key.toLowerCase() === 'x') startSectionDraw();
  else if (e.key.toLowerCase() === 'i') setProbe(!probeOn);
  else if (e.key === 'Escape' && xs.drawing) cancelSectionDraw();
});

function setStatus(s: string) {
  $('tl-status').textContent = s;
}

let toastTimer = 0;
function toast(msg: string) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden', 'leaving');
  replay(t, 'pop', 400);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    t.classList.add('leaving');
    toastTimer = window.setTimeout(() => t.classList.add('hidden'), 220);
  }, 3500);
}

function updateTitle() {
  const main = $('title-main').textContent, sub = $('title-sub').textContent;
  updateTitleText();
  if ($('title-main').textContent !== main) {
    replay($('chip'), 'swap', 450);
    replay($('title-sub'), 'swap', 450);
  } else if ($('title-sub').textContent !== sub) replay($('title-sub'), 'swap', 450);
}
function updateTitleText() {
  updateChipControls();
  if (state.none) {
    $('title-main').textContent = 'No Product';
    $('title-sub').textContent = 'choose National or Single Site, or a product key';
  } else if (state.mode === 'mosaic') {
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
  const before = el.innerHTML;
  renderLegendInner(el);
  if (el.innerHTML !== before && el.innerHTML) replay(el, 'swap', 500);
}
function renderLegendInner(el: HTMLElement) {
  if (state.none) {
    setHTML(el, '');
    return;
  }
  const f = allFrames()[state.index];
  if (f?.kind === 'hrrr') {
    setHTML(el, `<div class="legend-title"><span>HRRR simulated reflectivity · run ${fmtTime(hrrrInit)} (${new Date(hrrrInit).toISOString().slice(11, 13)}Z)</span><span>dBZ</span></div>
      <img src="${mosaicLegendUrl('conus_bref_qcd')}" alt="" style="filter:saturate(.95)" />`);
    return;
  }
  if (state.mode === 'mosaic' && f?.kind !== 'nowcast') {
    if (state.archiveEnd) {
      setHTML(el, `<div class="legend-title"><span>IEM N0Q composite reflectivity</span><span>dBZ</span></div>${gradientLegend('reflectivity')}`);
      return;
    }
    const m = MOSAICS.find((x) => x.id === state.mosaic)!;
    setHTML(el, `<div class="legend-title"><span>${m.name} · NWS</span><span>${m.id === 'neet' ? 'kft' : m.id === 'ptype' ? '' : 'dBZ'}</span></div><img src="${mosaicLegendUrl(m.layer)}" alt="" />`);
    return;
  }
  const p = PRODUCT_BY_ID.get(state.product);
  if (!p) {
    setHTML(el, '');
    return;
  }
  const scale = SCALES[p.scale];
  if (scale.categories) {
    setHTML(el, `<div class="legend-title"><span>${p.name}</span></div><div class="legend-cats">${scale.categories
      .map((c) => `<span title="${c.label}"><i style="background:${c.color}"></i>${c.short}</span>`)
      .join('')}</div>`);
  } else setHTML(el, `<div class="legend-title"><span>${p.name} · ${p.res}</span><span>${scale.units}</span></div>${gradientLegend(p.scale)}`);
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
// Mice can report far faster than the display refreshes: sample once per frame.
let inspectorRaf = 0;
map.on('mousemove', (e) => {
  lastMouse = { x: e.point.x, y: e.point.y, lngLat: e.lngLat };
  if (!probeOn || inspectorRaf) return;
  inspectorRaf = requestAnimationFrame(() => {
    inspectorRaf = 0;
    refreshInspector();
  });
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
// Right-click menu: what's at the spot (warnings, the outlook, the radar value), the
// nearest radar, train and aircraft to jump to, and a few map actions. A right-drag
// (tilting the map) doesn't open it.

const ICON = {
  radar: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="2" /><path d="M7.8 16.2a6 6 0 0 1 0-8.4M16.2 7.8a6 6 0 0 1 0 8.4M5 19a10 10 0 0 1 0-14M19 5a10 10 0 0 1 0 14" /></svg>',
  train: '<svg viewBox="0 0 24 24"><rect x="6" y="3.5" width="12" height="13" rx="3" /><path d="M6 10.5h12M9.5 13.8h.01M14.5 13.8h.01M9 16.5 7 20.5M15 16.5l2 4" /></svg>',
  plane: '<svg viewBox="0 0 24 24"><path d="M12 3.5c.9 0 1.4 1 1.4 2.2v4.6l6.6 3.9v1.9l-6.6-2v4l2 1.6v1.6L12 20.5l-3.4.8v-1.6l2-1.6v-4l-6.6 2v-1.9l6.6-3.9V5.7c0-1.2.5-2.2 1.4-2.2z" /></svg>',
  centre: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="6.5" /><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4" /></svg>',
  zoom: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4M11 8v6M8 11h6" /></svg>',
  forecast: '<svg viewBox="0 0 24 24"><path d="M7 18h10a4 4 0 0 0 .6-8A5.5 5.5 0 0 0 7 11a3.5 3.5 0 0 0 0 7z" /></svg>',
  copy: '<svg viewBox="0 0 24 24"><rect x="8.5" y="8.5" width="11" height="11" rx="2.5" /><path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" /></svg>',
  link: '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></svg>',
};

const MI = 1609.344;
/** "23 mi NE" from a point to another */
function distDir(lon: number, lat: number, toLon: number, toLat: number): string {
  const m = trafficDist(lon, lat, toLon, toLat);
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const b = (Math.atan2((toLon - lon) * Math.cos((lat * Math.PI) / 180), toLat - lat) * 180) / Math.PI;
  const d = dirs[Math.round((((b % 360) + 360) % 360) / 22.5) % 16];
  const mi = m / MI;
  return mi < 0.2 ? 'here' : `${mi < 10 ? mi.toFixed(1) : Math.round(mi)} mi ${d}`;
}
function fmtCoord(lon: number, lat: number): string {
  return `${Math.abs(lat).toFixed(4)}° ${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(4)}° ${lon >= 0 ? 'E' : 'W'}`;
}

/** the shown single-site scan's value at a point ("42 dBZ"), when there is one */
function radarValueAt(lng: number, lat: number): string | null {
  const f = allFrames()[state.index];
  if (state.none || !f || (f.kind !== 'obs' && f.kind !== 'nowcast') || (state.mode === 'mosaic' && f.kind === 'obs')) return null;
  const fr = radar.getFrame(f.key);
  const vl = valueLuts.get(f.key);
  const p = PRODUCT_BY_ID.get(state.product);
  if (!fr || !vl || !p) return null;
  const s = sampleFrame(fr, lng, lat);
  if (!s) return null;
  const v = vl.values[s.level];
  if (vl.rf[s.level]) return `${p.name}: range folded`;
  return Number.isNaN(v) ? null : `${p.name}: ${formatValue(v, SCALES[p.scale])}`;
}

/** wait (up to ms) for something to become true, checking twice a second */
function waitFor(ok: () => boolean, ms: number): Promise<boolean> {
  return new Promise((done) => {
    const t0 = performance.now();
    const tick = () => (ok() ? done(true) : performance.now() - t0 > ms ? done(false) : window.setTimeout(tick, 500));
    tick();
  });
}
function turnOn(key: 'flights' | 'trains') {
  if (state.toggles[key]) return;
  state.toggles[key] = true;
  applyToggles();
  renderToggles();
  saveSettings();
}
async function jumpToTrain(lon: number, lat: number) {
  if (!state.toggles.trains) {
    turnOn('trains');
    toast('Amtrak trains on: finding the nearest…');
  }
  // (the feed loads its routes and positions first)
  await waitFor(() => !!traffic.nearestTrain(lon, lat), 20000);
  const t = traffic.nearestTrain(lon, lat);
  if (!t) return toast('No Amtrak trains are reporting right now');
  traffic.follow('t', t.id);
  toast(`Following ${t.label} · drag the map to let go`);
}
async function jumpToPlane(lon: number, lat: number, hex?: string) {
  turnOn('flights');
  try {
    // the feed covers the view: ask about this spot (which also adds them to the feed)
    const list = await traffic.flights.around(lon, lat);
    const n = hex ? list.find((a) => a.hex === hex) : TrafficLayer.nearestAircraft(list, lon, lat)?.a;
    const a = n ?? TrafficLayer.nearestAircraft(list, lon, lat)?.a;
    if (!a) return toast('No aircraft reporting within 150 nm');
    traffic.follow('a', a.hex);
    toast(`Following ${a.callsign || a.hex.toUpperCase()} · drag the map to let go`);
  } catch {
    toast('The flight feed didn’t answer: try again in a moment');
  }
}

function nearestSite(lon: number, lat: number): Site {
  let best = SITES[0], bm = Infinity;
  for (const s of SITES) {
    const m = trafficDist(lon, lat, s.lon, s.lat);
    if (m < bm) (bm = m), (best = s);
  }
  return best;
}

function openMapMenu(x: number, y: number, lngLat: maplibregl.LngLat, point: maplibregl.Point) {
  const { lng, lat } = lngLat;
  // what's at the spot
  const lines: string[] = [];
  const layers = (ids: string[]) => ids.filter((id) => map.getLayer(id));
  if (state.toggles.alerts) {
    const ws = map.queryRenderedFeatures(point, { layers: layers([0, 1, 2].map((l) => `nws-alerts-fill-${l}`)) });
    const names = [...new Set(ws.map((f) => (f.properties as { event?: string }).event).filter(Boolean))];
    if (names.length) lines.push(names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : ''));
  }
  if (state.toggles.outlook) {
    const os = map.queryRenderedFeatures(point, { layers: layers(['spc-outlook-fill']) });
    const top = os[os.length - 1]?.properties as { LABEL?: string; LABEL2?: string } | undefined;
    if (top) lines.push(`Day ${state.outlook.day} outlook: ${top.LABEL2 || top.LABEL}`);
  }
  const rv = radarValueAt(lng, lat);
  if (rv) lines.push(rv);

  const site = nearestSite(lng, lat);
  const viewing = state.mode === 'site' && state.site?.id === site.id && !state.none;
  const entries: MenuEntry[] = [{ header: fmtCoord(lng, lat), lines }];
  entries.push({
    icon: ICON.radar,
    label: viewing ? `Viewing ${site.id} radar` : `View ${site.id} radar`,
    detail: distDir(lng, lat, site.lon, site.lat),
    disabled: viewing,
    action: () => {
      if (state.none) state.none = false;
      selectSite(site, true);
    },
  });
  // trains: the national feed, when it's on
  const tr = state.toggles.trains ? traffic.nearestTrain(lng, lat) : null;
  entries.push(
    tr
      ? { icon: ICON.train, label: `Jump to ${tr.label}`, detail: distDir(lng, lat, tr.lon, tr.lat), action: () => jumpToTrain(lng, lat) }
      : { icon: ICON.train, label: 'Jump to nearest train', detail: state.toggles.trains ? '…' : '', action: () => jumpToTrain(lng, lat) },
  );
  // aircraft: looked up around the spot (filled in when the answer comes)
  const planeAt = entries.length;
  entries.push({ icon: ICON.plane, label: 'Jump to nearest aircraft', detail: '…', action: () => jumpToPlane(lng, lat) });
  entries.push(
    'sep',
    { icon: ICON.centre, label: 'Centre map here', action: () => map.easeTo({ center: lngLat, duration: 600 }) },
    { icon: ICON.zoom, label: 'Zoom in here', action: () => map.easeTo({ center: lngLat, zoom: Math.min(map.getMaxZoom(), map.getZoom() + 2), duration: 700 }) },
    {
      icon: ICON.forecast,
      label: 'NWS point forecast',
      external: true,
      action: () => window.open(`https://forecast.weather.gov/MapClick.php?lat=${lat.toFixed(4)}&lon=${lng.toFixed(4)}`, '_blank', 'noopener'),
    },
    'sep',
    {
      icon: ICON.copy,
      label: 'Copy coordinates',
      action: () => copyText(`${lat.toFixed(5)}, ${lng.toFixed(5)}`, 'Coordinates copied'),
    },
    { icon: ICON.link, label: 'Copy link to this view', action: () => copyText(location.href, 'Link copied') },
  );
  const menu = showMenu(x, y, entries);
  traffic.flights
    .around(lng, lat)
    .then((list) => {
      const n = TrafficLayer.nearestAircraft(list, lng, lat);
      if (!n) return menu.update(planeAt, { icon: ICON.plane, label: 'No aircraft nearby', detail: '150 nm', disabled: true });
      const p = poseAt(n.a, Date.now());
      menu.update(planeAt, {
        icon: ICON.plane,
        label: `Jump to ${n.label}`,
        detail: distDir(lng, lat, p.lon, p.lat),
        action: () => jumpToPlane(lng, lat, n.a.hex),
      });
    })
    .catch(() => menu.update(planeAt, { icon: ICON.plane, label: 'Aircraft feed unavailable', detail: 'try again', disabled: true }));
}

async function copyText(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast(text);
  }
}

// a right-click that didn't drag (a right-drag tilts and turns the map)
let rightDown: { x: number; y: number } | null = null;
map.getCanvasContainer().addEventListener('mousedown', (e) => {
  if (e.button === 2) rightDown = { x: e.clientX, y: e.clientY };
});
// (a long press on a phone opens it too: some fire contextmenu for one, some don't, so
// whichever comes first opens it and the other is ignored)
let menuAt = 0;
map.on('contextmenu', (e) => {
  const o = e.originalEvent as MouseEvent;
  o.preventDefault();
  if (rightDown && Math.hypot(o.clientX - rightDown.x, o.clientY - rightDown.y) > 5) return;
  rightDown = null;
  if (performance.now() - menuAt < 800) return;
  menuAt = performance.now();
  openMapMenu(o.clientX, o.clientY, e.lngLat, e.point);
});
{
  const el = map.getCanvasContainer();
  let press: { x: number; y: number; timer: number } | null = null;
  let touchAt = 0;
  const cancel = () => {
    if (press) clearTimeout(press.timer);
    press = null;
  };
  el.addEventListener(
    'touchstart',
    (e) => {
      cancel();
      touchAt = performance.now();
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      press = {
        x: t.clientX,
        y: t.clientY,
        timer: window.setTimeout(() => {
          if (!press || performance.now() - menuAt < 800) return;
          const r = el.getBoundingClientRect();
          const pt = new maplibregl.Point(press.x - r.left, press.y - r.top);
          menuAt = performance.now();
          openMapMenu(press.x, press.y, map.unproject(pt), pt);
          press = null;
        }, 550),
      };
    },
    { passive: true },
  );
  el.addEventListener(
    'touchmove',
    (e) => {
      const t = e.touches[0];
      if (press && (e.touches.length !== 1 || Math.hypot(t.clientX - press.x, t.clientY - press.y) > 10)) cancel();
    },
    { passive: true },
  );
  // the menu opens under the finger: lifting it must not tap the item now there
  el.addEventListener('touchend', (e) => {
    cancel();
    if (menuAt > touchAt && e.cancelable) e.preventDefault();
  });
  document.addEventListener(
    'click',
    (e) => {
      // (a fresh touch moves touchAt past menuAt, so real taps on the menu go through)
      if (menuAt > touchAt && performance.now() - menuAt < 1200 && (e.target as HTMLElement).closest?.('.ctx-menu')) {
        e.stopPropagation();
        e.preventDefault();
      }
    },
    true,
  );
  el.addEventListener('touchcancel', cancel);
}
map.on('movestart', () => closeMenu());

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
  const parts = state.none ? ['none'] : state.mode === 'site' && state.site ? [state.site.id, state.product] : ['mosaic', state.mosaic];
  if (state.hours !== 1) parts.push(`${state.hours}h`);
  if (state.terrain3d) parts.push('3d');
  if (vol.on) parts.push(`vol-${vol.field}`);
  history.replaceState(null, '', `#/${parts.join('/')}`);
  saveSettings();
}

/** put the restored settings into the panel's controls */
function syncControls() {
  const op = $<HTMLInputElement>('opacity');
  if (+op.value !== state.opacity) {
    op.value = String(state.opacity);
    op.dispatchEvent(new Event('input'));
  }
  exagInput.value = String(state.exag);
  $('t3d-exag-out').textContent = `${state.exag}×`;
  for (const x of $('t3d-z').querySelectorAll<HTMLElement>('button')) x.classList.toggle('active', x.dataset.v === state.radarZ);
}

map.on('moveend', () => {
  const c = map.getCenter();
  saved.view = { center: [+c.lng.toFixed(5), +c.lat.toFixed(5)], zoom: +map.getZoom().toFixed(2), bearing: +map.getBearing().toFixed(1), pitch: +map.getPitch().toFixed(1) };
  saveSettings();
});

function boot() {
  syncControls();
  renderMosaicProducts();
  renderSiteProducts();
  renderToggles();
  // no hash in the link: carry on with the product and view of the last visit
  const fromLink = location.hash.length > 2;
  const hash = fromLink ? location.hash : (saved.hash ?? '');
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const h = parts.find((p) => /^\d+(\.\d+)?h$/.test(p));
  const vp = parts.find((p) => p.startsWith('vol-'));
  if (vp && FIELDS[vp.slice(4)]) {
    setVolField(vp.slice(4), false);
    queueMicrotask(() => setVolumeOn(true, false));
  }
  if (parts.includes('3d')) {
    state.terrain3d = true;
    apply3D(true);
  }
  if (h) {
    state.hours = parseFloat(h);
    $<HTMLSelectElement>('tl-range').value = String(state.hours);
  }
  if (parts[0] === 'none') {
    clearProducts();
    return;
  }
  if (parts[0] && parts[0] !== 'mosaic' && SITE_BY_ID.has(parts[0].toUpperCase())) {
    if (parts[1] && PRODUCT_BY_ID.has(parts[1].toUpperCase())) state.product = parts[1].toUpperCase();
    selectSite(SITE_BY_ID.get(parts[0].toUpperCase())!, fromLink || !saved.view);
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
  if (state.none) return;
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
/** the current product's tilt character ('0'…'3', 'A', 'B'), '0' when it has none */
function currentTilt(): string {
  const m = /^N([0-3AB])[A-Z]$/.exec(state.product);
  return m && PRODUCT_BY_ID.get(state.product)?.tilt ? m[1] : '0';
}
function productKey(key: string): boolean {
  const k = PRODUCT_KEYS.find((x) => x.key === key);
  if (!k) return false;
  if (state.none) {
    // a product key brings radar back: that product, nationally or from the last radar
    state.none = false;
    syncModeButtons();
    if (state.mode === 'site' && state.site) selectSite(state.site, false);
    else {
      writeHash();
      loadTimeline();
    }
  }
  if (state.mode === 'mosaic') {
    if (!k.mosaic) {
      toast(`${k.label} needs a single radar: click one on the map`);
      return true;
    }
    if (state.archiveEnd && k.mosaic !== 'bref') {
      toast(`${k.label} isn't in the archive mosaic`);
      return true;
    }
    if (state.mosaic !== k.mosaic) {
      state.mosaic = k.mosaic;
      renderMosaicProducts();
      writeHash();
      loadTimeline();
    }
    toast(`⇧${k.key} · ${MOSAICS.find((m) => m.id === k.mosaic)?.name ?? k.label}`);
    return true;
  }
  if (!state.site) return true;
  const avail = (id: string) => PRODUCT_BY_ID.has(id) && (!state.available.size || state.available.has(id));
  const id = k.site(currentTilt()).find(avail);
  if (!id) {
    toast(`${k.label} isn't available from ${state.site.id} right now`);
    return true;
  }
  if (id !== state.product) selectProduct(id);
  const p = PRODUCT_BY_ID.get(id)!;
  toast(`⇧${k.key} · ${p.name}${p.tilt ? ` · ${p.tilt}` : ''}`);
  return true;
}
/** Shift+1…4: the same product at that tilt */
function tiltKey(i: number) {
  if (state.mode !== 'site' || !state.site) return;
  const m = /^N([0-3AB])([A-Z])$/.exec(state.product);
  const id = m && PRODUCT_BY_ID.get(state.product)?.tilt ? `N${TILT_CHARS[i]}${m[2]}` : null;
  if (!id || !PRODUCT_BY_ID.has(id)) {
    toast(`${PRODUCT_BY_ID.get(state.product)?.name ?? 'This product'} has no tilts`);
    return;
  }
  if (state.available.size && !state.available.has(id)) {
    toast(`Tilt ${i + 1} isn't available from ${state.site.id} right now`);
    return;
  }
  if (id !== state.product) selectProduct(id);
  toast(`Tilt ${i + 1} · ${PRODUCT_BY_ID.get(id)!.name}`);
}
/** the shortcut that goes to a family first, for its badge in the product list */
function keyFor(ids: { id: string }[]): string | undefined {
  return PRODUCT_KEYS.find((k) => ids.some((x) => x.id === k.site('0')[0]))?.key;
}

$('chip-prev').addEventListener('click', () => stepProduct(-1));
$('chip-next').addEventListener('click', () => stepProduct(1));
$('chip-x').addEventListener('click', () => clearProducts());

/** Take every product off the map: radar, forecast and the 3D volume. */
function clearProducts() {
  if (vol.on) setVolumeOn(false);
  pause();
  clearForecast();
  state.none = true;
  syncModeButtons();
  writeHash();
  loadTimeline();
}
/** National / Single Site show which is on; neither while there's no product */
function syncModeButtons() {
  for (const b of $('source-seg').querySelectorAll<HTMLElement>('button')) b.classList.toggle('active', !state.none && b.dataset.v === state.mode);
}
/** the chip's arrows step products, so they're off with none; so is the × */
function updateChipControls() {
  for (const id of ['chip-prev', 'chip-next']) $<HTMLButtonElement>(id).disabled = state.none;
  $('chip-x').classList.toggle('hidden', state.none);
  // nothing to play: the player and the frame stats go too
  document.body.classList.toggle('no-product', state.none);
  if (state.none) pause();
}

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
  const prev = openPane;
  openPane = name;
  // the panels inside slide in, one after another, when a pane opens or changes
  if (name && name !== prev) {
    const pane = document.getElementById(`pane-${name}`);
    if (pane) requestAnimationFrame(() => replay(pane, 'enter', 900));
  }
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
  $('dock-label').textContent = state.none
    ? 'No product'
    : (state.archiveEnd !== null ? 'Archive' : radar.sweeping ? 'Live · sweeping' : state.mode === 'site' ? 'Live' : 'Live · national') +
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
  setText($('stats-left'), left.join('\n'));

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
// The terrain mesh reads its heights from 256 px tiles declared as 512: MapLibre then
// loads them a zoom level coarser, a quarter of the tiles, and every pass over the
// terrain (one per draped run of layers, plus its depth passes) draws a quarter of the
// meshes. The relief the eye reads comes from the hillshade, which keeps full detail.
const demSource = (tileSize = 256): maplibregl.RasterDEMSourceSpecification => ({
  type: 'raster-dem',
  tiles: [DEM_TILES],
  encoding: 'terrarium',
  tileSize,
  maxzoom: 14,
  attribution: 'Terrain: Mapzen / AWS Open Data',
});

function apply3D(animate: boolean) {
  const on = state.terrain3d;
  if (on) {
    if (!map.getSource('dem')) map.addSource('dem', demSource(512));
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
      restackRadar();
    }
    map.setTerrain({ source: 'dem', exaggeration: state.exag });
    groupDraped();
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

/**
 * With terrain on, MapLibre drapes fills, lines and rasters over it through textures:
 * one set of textures, and one full draw of the terrain, for every run of such layers
 * unbroken by a label, dot or custom layer. Our overlays (borders, warnings, outlooks,
 * rails, cross-section, rings, motion vectors) were spread across four runs between
 * the labels and dots, so the terrain was drawn six times a frame. Gathering them, in
 * their order, just under the first label makes them one run: three draws (the ground,
 * the sea's water key, the overlays). The labels and dots then sit over the overlay
 * lines, as they should.
 */
let grouping = false;
function groupDraped() {
  if (grouping || !map.style?._loaded) return;
  grouping = true;
  try {
    const st = map.style as unknown as { _layers: Record<string, { type: string }> };
    const order = map.getLayersOrder();
    const draped = (id: string) => ['fill', 'line', 'background', 'raster', 'hillshade', 'color-relief'].includes(st._layers[id]?.type);
    const first = order.findIndex((id) => st._layers[id]?.type === 'symbol');
    if (first < 0) return;
    for (const id of order.slice(first + 1)) if (draped(id)) map.moveLayer(id, order[first]);
  } finally {
    grouping = false;
  }
}
/**
 * MapLibre works out every visible source's tiles each frame (with terrain on, a costly
 * walk that tests each tile against the ground's heights), whether or not the source
 * holds anything. Several of ours are usually empty: the cross-section, motion
 * vectors, lightning away from storms, traffic and rails while those are off. While a
 * GeoJSON source is empty its layers are put out of zoom range, which takes the source
 * out of that work; the range comes back with the first feature. (Not visibility: the
 * layer toggles own that.)
 */
const parkedZoom = new Map<string, number>();
function parkEmptySources() {
  const st = map.style as unknown as { _layers: Record<string, { source?: string; minzoom?: number }>; _loaded?: boolean } | undefined;
  if (!st?._loaded) return;
  const empty = new Map<string, boolean>();
  const isEmpty = (sid: string) => {
    if (!empty.has(sid)) {
      // (internal: the data as last set, kept as { geojson } in MapLibre 6)
      type Fc = { type?: string; features?: unknown[] };
      const d = map.getSource(sid) as unknown as { type?: string; _data?: Fc & { geojson?: Fc } } | undefined;
      const data = d?.type === 'geojson' ? (d._data?.geojson ?? d._data) : undefined;
      empty.set(sid, !!data && data.type === 'FeatureCollection' && Array.isArray(data.features) && data.features.length === 0);
    }
    return empty.get(sid)!;
  };
  for (const id of map.getLayersOrder()) {
    const l = st._layers[id];
    if (!l?.source) continue;
    const park = isEmpty(l.source);
    if (park && !parkedZoom.has(id)) {
      parkedZoom.set(id, l.minzoom ?? 0);
      map.setLayerZoomRange(id, 24, 24);
    } else if (!park && parkedZoom.has(id)) {
      const z = parkedZoom.get(id)!;
      parkedZoom.delete(id);
      map.setLayerZoomRange(id, z, 24);
    }
  }
}
map.on('sourcedata', (e) => {
  if ((e as { sourceDataType?: string }).sourceDataType === 'content' || (e as { dataType?: string }).dataType === 'source') parkEmptySources();
});

let groupTimer = 0;
map.on('styledata', () => {
  if (grouping) return;
  clearTimeout(groupTimer);
  groupTimer = window.setTimeout(() => {
    groupDraped();
    parkEmptySources();
  }, 0);
});

/**
 * The radar back over the ground layers (imagery, hillshade, night, sea) after they're
 * re-attached: the loop's frames, then the scan, under the labels and buildings, as a
 * style load places them.
 */
function restackRadar() {
  const lb = labelBefore();
  // (moved one by one before the same layer, the frames keep their order)
  for (const id of map.getLayersOrder()) if (id.startsWith('mosaic-') || id.startsWith('hrrr-')) map.moveLayer(id, lb);
  if (map.getLayer('radar')) map.moveLayer('radar', lb);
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
  saveSettings();
  $('t3d-exag-out').textContent = `${state.exag}×`;
  if (state.terrain3d) apply3D(false);
});
$('t3d-z').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('button');
  if (!b) return;
  state.radarZ = b.dataset.v as 'beam' | 'ground';
  saveSettings();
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

/** `reveal`: open the volume panel too (not when restoring a saved view: the page always opens with the panels collapsed) */
function setVolumeOn(on: boolean, reveal = true) {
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
    if (reveal) setPane('volume');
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
// rubber band while drawing: each setData is a round trip through the map's worker,
// so send at most one per frame
let xsRaf = 0;
let xsCursor: [number, number] = [0, 0];
map.on('mousemove', (e) => {
  if (!xs.drawing || !xs.a || xs.b) return;
  xsCursor = [e.lngLat.lng, e.lngLat.lat];
  if (xsRaf) return;
  xsRaf = requestAnimationFrame(() => {
    xsRaf = 0;
    if (!xs.drawing || !xs.a || xs.b) return;
    (map.getSource('xs') as maplibregl.GeoJSONSource | undefined)?.setData({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [xs.a, xsCursor] } }],
    });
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
// the sea's sun and sea state follow the displayed time. Live, the clock is stepped
// every 10 s: the terminator and sun move far less than a pixel in that time, and an
// unstepped clock would repaint the whole map (night + ocean passes) 4× a second forever.
const LIVE_SUN_STEP = 10000;
// Radar data on screen? Then the satellite clouds fade away so they don't hide it. The
// national mosaics, HRRR and the nowcast cover the lower 48; a single site's products
// reach ~460 km (long-range reflectivity), most ~230 km, and the volume follows the site.
const CONUS: [number, number, number, number] = [-127, 22, -65, 51];
function radarInView(): boolean {
  if (state.index < 0 || !allFrames().length) return false;
  let box: [number, number, number, number];
  if (state.mode === 'site' && state.site) {
    const s = state.site;
    const dLat = 300 / 111;
    const dLon = dLat / Math.max(0.2, Math.cos((s.lat * Math.PI) / 180));
    box = [s.lon - dLon, s.lat - dLat, s.lon + dLon, s.lat + dLat];
  } else if (state.mode === 'mosaic') box = CONUS;
  else return false;
  // on the globe the view isn't a box: test the point under the centre and its surroundings
  const c = map.getCenter();
  if (map.getZoom() < 4.5) {
    const span = 40 / Math.pow(2, Math.max(0, map.getZoom() - 1.5));
    return c.lng + span >= box[0] && c.lng - span <= box[2] && c.lat + span >= box[1] && c.lat - span <= box[3];
  }
  try {
    const b = map.getBounds();
    return b.getWest() <= box[2] && b.getEast() >= box[0] && b.getSouth() <= box[3] && b.getNorth() >= box[1];
  } catch {
    return true;
  }
}
setInterval(() => {
  const f = allFrames()[state.index];
  const t = isLiveView() || !f ? Math.floor(Date.now() / LIVE_SUN_STEP) * LIVE_SUN_STEP : f.kind === 'obs' ? f.time : volTargetTime();
  if (t !== night.time) map.triggerRepaint();
  ocean.time = night.time = t;
  clouds.realSun = state.toggles.daynight && state.basemap === 'satellite';
  clouds.sky = state.basemap === 'satellite';
  if (map.isStyleLoaded() || map.getStyle()) {
    try {
      applySky(false);
    } catch {
      /* style not ready */
    }
  }
  clouds.stormClouds = vol.on && vol.field === 'mix' && volumeLayer.visible;
  const radarOn = radarInView();
  if (radarOn !== clouds.radar) {
    clouds.radar = radarOn;
    renderToggles();
  }
  const cloudStatus = clouds.data.status;
  clouds.update(t, isLiveView() || !f);
  if (clouds.data.status !== cloudStatus) renderToggles();
  updateAtmosphereSun();
  updateBuildings();
}, 250);
