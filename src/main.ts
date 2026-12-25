import { isMac, setMenus, windowActions } from './desktop.ts';
import { Lightning } from './lightning/engine.ts';
import { WaterLayer } from './water/WaterLayer.ts';
import { CloudLayer, skyColors } from './render/CloudLayer.ts';
import { Plants, PLANTS_CREDIT, PLANTS_CREDIT_WORN } from './render/Plants.ts';
import { CITIES } from './photo/cities.ts';
import { PhotoTiles } from './photo/PhotoTiles.ts';
import { GLSL_STANDS, SceneLight } from './render/SceneLight.ts';
import { BuildingLayer, GLSL_SHADOW } from './render/BuildingLayer.ts';
import { gpuName, guessTier, isHighEnd, profile, savedGfx, saveGfx, type GfxProfile, type GfxSetting } from './gfx.ts';
import { GLOBE_PROJECTION } from './render/globe.ts';
import { NIGHT_LIGHTS_SOURCE, NightLayer } from './render/NightLayer.ts';
import { sunEcef, sunLocal } from './sun.ts';
import { VolumeLayer, echoTop as echoTopKm, type VolumeStyle } from './render/VolumeLayer.ts';
import { shapeOf } from './level2/storms.ts';
import { VolumePlayer } from './level2/player.ts';
import { PrepClient } from './level2/prepClient.ts';
import { Level2Loader, listVolumes, type VolumeKey } from './level2/loader.ts';
import { DBZ_MAX, DBZ_MIN, fixRange, gateLut, gateTiles, tileValue, isOpen, limits, rangeText, type DbzRange } from './render/dbzRange.ts';
import { SharpCC, FEED_MS } from './level2/sharpCC.ts';
import { FIELDS, volumeLut, maskLut, shellLevels } from './level2/style.ts';
import { sampleVolume, tiltLookup } from './level2/parse.ts';
import { inside, sight } from './render/pick.ts';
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
import { ScanCard } from './ui/scanCard.ts';
import { MOSAICS, mosaicFrame, mosaicLegendUrl, mosaicTimes, iemCompositeFrame, iemCompositeTimes, hrrrRun, hrrrFrame } from './layers/sources.ts';
import { AlertsLayer } from './layers/alerts.ts';
import { WarningHistory, WARNING_SOURCE } from './layers/warningHistory.ts';
import { observedTornadoes } from './layers/observedTornadoes.ts';
import type { StampLegend } from './export/stamp.ts';
import { DiscussionLayer, showDiscussion } from './layers/discussions.ts';
import { initStreams } from './ui/streams.ts';
import { initFeed } from './ui/feed.ts';
import { showSounding } from './ui/sounding.ts';
import { OutlookLayer, daysFor, kindsFor, fixSel, outlookDate, validText, KIND_LABEL, SERIES_LABEL, type OutlookSel, type OutlookSeries, type OutlookKind } from './layers/outlook.ts';
import { TrafficLayer } from './traffic/TrafficLayer.ts';
import { poseAt } from './traffic/flights.ts';
import { dist as trafficDist } from './traffic/amtrak.ts';
import { showForecast } from './ui/forecast.ts';
import { showMenu, closeMenu, type MenuEntry } from './ui/contextMenu.ts';
import type { MenuEntry as BarEntry } from './ui/menuBar.ts';
import { openRenderDialog } from './ui/renderDialog.ts';
import type { RenderHost } from './export/render.ts';
import { canTrace } from './render/CloudTracer.ts';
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

/** the commit this was built from (vite.config.ts) */
declare const __VERSION__: string;
type Basemap = 'satellite' | 'photo' | 'gray' | 'dark' | 'light';
/** Google's Photorealistic 3D Tiles (src/photo): the Photoreal basemap is only there with a key */
const GOOGLE_KEY = String(import.meta.env.VITE_GOOGLE_MAPS_KEY ?? '').trim();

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
  /** reflectivity outside this isn't drawn (src/render/dbzRange.ts) */
  dbz: [DBZ_MIN, DBZ_MAX] as DbzRange,
  /** the 3D clouds' base, km above ground */
  cloudBase: FIELDS.mix.th.def,
  toggles: { alerts: true, discussions: true, outlook: false, sites: true, sweep: true, underlay: false, rings: true, lightning: true, ocean: true, daynight: true, clouds: true, buildings: true, plants: true, light: true, flights: false, trains: false },
  basemap: 'satellite' as Basemap,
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
  dbz?: DbzRange;
  cloudBase?: number;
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
  state.dbz = fixRange(saved.dbz);
  if (num(saved.cloudBase, FIELDS.mix.th.min, FIELDS.mix.th.max)) state.cloudBase = saved.cloudBase!;
  if ((['satellite', 'gray', 'dark', 'light', ...(GOOGLE_KEY ? ['photo'] : [])] as unknown[]).includes(saved.basemap)) state.basemap = saved.basemap!;
  if (num(saved.exag, 1, 4)) state.exag = saved.exag!;
  if (saved.radarZ === 'beam' || saved.radarZ === 'ground') state.radarZ = saved.radarZ;
  if (num(saved.fps, 1, 30)) state.fps = saved.fps!;
  if (saved.outlook && typeof saved.outlook === 'object' && !Array.isArray(saved.outlook)) state.outlook = fixSel(saved.outlook);
  const v = saved.view;
  if (!(v && Array.isArray(v.center) && num(v.center[0], -540, 540) && num(v.center[1], -90, 90) && num(v.zoom, 0, 22) && num(v.bearing, -360, 360) && num(v.pitch, 0, 85)))
    delete saved.view;
}
// Photoreal is for close up: further out, Satellite stands in for it until the view is close
// again (followZoom). `picked` is the person's choice, state.basemap the map there is now.
const PHOTO_ZOOM = 10.5;
let picked: Basemap = state.basemap;
if (picked === 'photo' && (saved.view?.zoom ?? 3.9) < PHOTO_ZOOM) state.basemap = 'satellite';
/** the maps that show the world as it looks, lit by the real sun */
const natural = () => state.basemap === 'satellite' || state.basemap === 'photo';
let saveTimer = 0;
/** write the settings (debounced: sliders and camera moves call this often) */
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(writeSettings, 400);
}
function writeSettings() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  const { toggles, opacity, dbz, cloudBase, exag, radarZ, fps } = state;
  const out: Saved = { toggles, opacity, dbz, cloudBase, basemap: picked, exag, radarZ, fps, outlook: state.outlook, hash: location.hash, view: saved.view };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(out));
  } catch {
    // storage full or blocked (private mode): settings just aren't kept
  }
}
// closed right after a change: don't lose it
addEventListener('pagehide', () => {
  if (saveTimer) writeSettings();
});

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

// Satellite imagery, the first of these that answers:
//  - Mapbox Satellite, with a public token (VITE_MAPBOX_TOKEN in .env.local): aerials down
//    to 0.3 m or better over US cities, 1–2 m everywhere;
//  - MapTiler Satellite, with a key (VITE_MAPTILER_KEY): aerials to ~0.5 m over the US;
//  - EOX Sentinel-2 cloudless, no key (10 m, so stretched past z14).
const envKey = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
let MAPBOX_TOKEN = envKey(import.meta.env.VITE_MAPBOX_TOKEN);
if (MAPBOX_TOKEN && !MAPBOX_TOKEN.startsWith('pk.')) {
  // (a secret token would be readable by anyone who opens the app)
  console.warn('VITE_MAPBOX_TOKEN must be a public token (it starts with pk.): ignored');
  MAPBOX_TOKEN = '';
}
const MAPTILER_KEY = envKey(import.meta.env.VITE_MAPTILER_KEY);
const EOX_IMAGERY: maplibregl.RasterSourceSpecification = {
  type: 'raster',
  tiles: ['https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/{z}/{y}/{x}.jpg'],
  tileSize: 256,
  maxzoom: 14, // 10 m imagery: deeper zooms stretch these rather than switch sources
  attribution:
    '<a href="https://s2maps.eu" target="_blank">Sentinel-2 cloudless</a> by EOX IT Services GmbH (contains modified Copernicus Sentinel data 2020)',
};
let satelliteSourceP: Promise<maplibregl.RasterSourceSpecification> | null = null;
/** the imagery is Mapbox's: its logo has to be on the map */
let fromMapbox = false;
// (each checked once up front: a rejected key would otherwise be a blank globe)
async function tileJson(url: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as { tiles?: string[]; maxzoom?: number; minzoom?: number; attribution?: string; tileSize?: number };
}
function satelliteSource() {
  return (satelliteSourceP ??= (async () => {
    if (MAPBOX_TOKEN) {
      const token = encodeURIComponent(MAPBOX_TOKEN);
      try {
        await tileJson(`https://api.mapbox.com/v4/mapbox.satellite.json?secure&access_token=${token}`);
        fromMapbox = true;
        return {
          type: 'raster',
          tiles: [`https://api.mapbox.com/v4/mapbox.satellite/{z}/{x}/{y}@2x.jpg90?access_token=${token}`],
          tileSize: 512,
          // (the map stops at 19; where there's nothing that sharp, the next best is stretched)
          maxzoom: 19,
          attribution:
            '© <a href="https://www.mapbox.com/about/maps/" target="_blank">Mapbox</a> © <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a> <a href="https://apps.mapbox.com/feedback/" target="_blank">Improve this map</a> © <a href="https://www.maxar.com/" target="_blank">Maxar</a>',
        } as maplibregl.RasterSourceSpecification;
      } catch (e) {
        console.warn('Mapbox satellite unavailable', e);
      }
    }
    if (MAPTILER_KEY) {
      try {
        const tj = await tileJson(`https://api.maptiler.com/tiles/satellite-v2/tiles.json?key=${encodeURIComponent(MAPTILER_KEY)}`);
        if (!tj.tiles?.length) throw new Error('no tiles in TileJSON');
        return {
          type: 'raster',
          tiles: tj.tiles,
          tileSize: tj.tileSize ?? 512,
          minzoom: tj.minzoom ?? 0,
          maxzoom: tj.maxzoom ?? 20,
          attribution: tj.attribution,
        } as maplibregl.RasterSourceSpecification;
      } catch (e) {
        console.warn('MapTiler satellite unavailable', e);
      }
    }
    return EOX_IMAGERY;
  })());
}

// How close the map can get: real-scale aircraft and trains need it (a 40 m airliner
// is ~20 px at 15), and so does sub-metre imagery; 10 m Sentinel-2 is
// just blur past 15.
function maxZoomFor() {
  return state.toggles.flights || state.toggles.trains ? 19 : state.basemap === 'photo' || MAPBOX_TOKEN || MAPTILER_KEY ? 18 : 15;
}

const DARK_STYLE = 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json';
const darkStyle = () =>
  fetch(DARK_STYLE).then((r) => {
    if (!r.ok) throw new Error(`basemap: HTTP ${r.status}`);
    return r.json() as Promise<StyleSpecification>;
  });

const BASEMAPS: Record<Basemap, string | (() => Promise<StyleSpecification>)> = {
  light: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
  dark: DARK_STYLE,
  // the dark style in neutral mid grays: no colour of its own to mix with the radar's
  gray: async () => {
    const base = await darkStyle();
    const paint = (l: (typeof base.layers)[number], p: Record<string, unknown>) => ({ ...l, paint: { ...l.paint, ...p } }) as typeof l;
    return {
      ...base,
      layers: base.layers.map((l) => {
        const src = 'source-layer' in l ? l['source-layer'] : '';
        if (l.type === 'background') return paint(l, { 'background-color': '#5b5e62' });
        if (l.type === 'fill') {
          if (l.id === 'water') return paint(l, { 'fill-color': '#3e4145' });
          if (src === 'landuse') return paint(l, { 'fill-color': l.id === 'landuse_residential' ? '#62656a' : '#565a5c' });
          if (l.id === 'building-top') return paint(l, { 'fill-color': '#6a6d72', 'fill-outline-color': '#5b5e62' });
        }
        if (l.type === 'line') {
          if (src === 'water') return paint(l, { 'line-color': '#3e4145' });
          if (src === 'boundaries')
            return paint(l, { 'line-color': l.id === 'boundary_country_outline' ? '#4a4d51' : l.id === 'boundary_county' ? '#75797e' : '#a3a7ac' });
          return paint(l, { 'line-color': /_case|_dash/.test(l.id) ? '#4c4f53' : '#7c8086' });
        }
        // (house numbers are there for the 3D buildings' sake, and never shown)
        if (l.type === 'symbol' && l.id !== 'housenumber')
          return paint(l, { 'text-color': src === 'places' ? '#eceef0' : '#c9ccd0', 'text-halo-color': 'rgba(52, 54, 58, 0.85)', 'text-halo-width': 1 });
        return l;
      }),
    };
  },
  // Google's cities, drawn by src/photo/PhotoTiles.ts. Nothing under them: no other map may
  // be shown with Google's. (The fonts are for our own labels.)
  photo: async () => {
    const { glyphs, sprite, sources } = await darkStyle();
    // (the vector tiles are for the shapes of our water: nothing of them is drawn)
    return { version: 8, glyphs, sprite, sources: Object.fromEntries(Object.entries(sources).filter(([, s]) => s.type === 'vector')), layers: [{ id: 'background', type: 'background', paint: { 'background-color': 'rgba(0,0,0,0)' } }] };
  },
  // Satellite imagery (see satelliteSource) under the labels and boundaries of CARTO's
  // dark vector style (the same keyless tiles).
  // Not USGS National Map imagery: it switches from a brown global mosaic to NAIP
  // aerials at z9, a visible change of imagery while zooming (and in tilted views).
  satellite: async () => {
    const [base, imagery] = await Promise.all([
      darkStyle(),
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

// Start on the chosen map (satellite unless changed), built before the map so there's no
// flash of another style; the light map if its pieces can't be fetched.
const initialStyle: string | StyleSpecification = await (async () => {
  const def = BASEMAPS[state.basemap];
  if (typeof def === 'string') return def;
  try {
    const st = await def();
    return { ...st, projection: GLOBE_PROJECTION as unknown as maplibregl.ProjectionSpecification };
  } catch {
    picked = state.basemap = 'light';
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
// Mapbox's terms: its logo stays on the map while its imagery does
{
  const logo = Object.assign(document.createElement('a'), { className: 'maplibregl-ctrl mapbox-logo', href: 'https://www.mapbox.com/', target: '_blank', rel: 'noopener', title: 'Mapbox', hidden: true });
  logo.setAttribute('aria-label', 'Mapbox');
  map.addControl({ onAdd: () => logo, onRemove: () => logo.remove() }, 'bottom-right');
  const show = () => void (logo.hidden = !(fromMapbox && state.basemap === 'satellite'));
  map.on('styledata', show);
  show();
}
// where there's little room the credits start folded to their (i): opened, they cover a strip of map
if (matchMedia('(max-width: 1180px), (pointer: coarse) and (max-height: 500px)').matches) {
  map.once('load', () => {
    const a = document.querySelector('.maplibregl-ctrl-attrib');
    a?.classList.remove('maplibregl-compact-show');
    a?.removeAttribute('open');
  });
}
// (without a key it says what's missing, rather than not being there)
if (!GOOGLE_KEY) document.querySelector('#basemap-seg [data-v=photo]')?.classList.add('no-key');
for (const b of document.querySelectorAll<HTMLElement>('#basemap-seg button')) b.classList.toggle('active', b.dataset.v === picked);

// (before anything on the map gets a click: while a cross-section is being drawn they're all its own)
map.on('click', (e) => sectionClick(e));

// Rotate/tilt are always available (right-drag, ctrl-drag, two-finger drag);
// tilting the map switches to 3D by itself (see set3D below).

const radar = new RadarLayer('radar');
const volumeLayer = new VolumeLayer();
if (import.meta.env.DEV) Object.assign(window, { __map: map, __vol: volumeLayer });
const labelBefore = () => {
  // (Google's cities have the ground in them: what lies on the ground is drawn first, for them to wear)
  if (state.basemap === 'photo' && map.getLayer('buildings-3d')) return map.getLayer('sky-behind') ? 'sky-behind' : 'buildings-3d';
  const layers = map.getStyle()?.layers ?? [];
  return layers.find((l) => l.type === 'symbol' || l.id === 'labels')?.id;
};
const belowRadar = () => (map.getLayer('radar') ? 'radar' : labelBefore());
const mosaicFrames = new RasterFrames(map, 'mosaic', belowRadar, { window: 30, maxzoom: 10 });
const hrrrFrames = new RasterFrames(map, 'hrrr', belowRadar, { window: 8, tileSize: 512, maxzoom: 8, resampling: 'linear' });
const alerts = new AlertsLayer(map);
// SPC convective outlooks, under the warnings
const outlook = new OutlookLayer(map);
outlook.set(state.outlook);
outlook.onUpdate = () => {
  renderToggles();
  renderOutlook();
};
// mesoscale discussions, between the two
const discussions = new DiscussionLayer(map);
discussions.onUpdate = () => renderToggles();
const lightning = new Lightning(map, volumeLayer);
const ocean = new WaterLayer();
const night = new NightLayer();
const clouds = new CloudLayer();
// live aircraft (ADS-B) and Amtrak trains as 3D models, and Amtrak's network
const traffic = new TrafficLayer();
if (import.meta.env.DEV) Object.assign(window, { __traffic: traffic });
traffic.onStatus = () => renderToggles();
map.on('click', 'traffic-pts', (e) => {
  if (e.defaultPrevented) return;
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
// colours, sun shadows, lit windows at night, LOD and an upscaler. Tiles from OpenFreeMap
// (no key, no limit).
const buildings = new BuildingLayer(
  'https://tiles.openfreemap.org/planet',
);
// Trees, shrubs, grass: drawn along with the buildings
const plants = new Plants(() => buildings.tilesUrl, GLSL_SHADOW);
buildings.plants = plants;
let googleCredits = '';
const photo = GOOGLE_KEY ? new PhotoTiles(GOOGLE_KEY, GLSL_SHADOW) : null;
buildings.photo = photo;
if (photo) {
  // (they wear our water where theirs is)
  photo.water = ocean;
  ocean.top = { at: (x, y) => photo.topAt(x, y), version: () => photo.surface };
  // Google's terms: its logo and the credits for what's on screen, always
  const box = Object.assign(document.createElement('div'), { className: 'maplibregl-ctrl google-credit', hidden: true });
  const text = document.createElement('span');
  box.append(Object.assign(new Image(), { src: './google-maps-logo.svg', alt: 'Google Maps' }), text);
  map.addControl({ onAdd: () => box, onRemove: () => box.remove() }, 'bottom-right');
  photo.onCredits = (t) => (text.textContent = googleCredits = t);
  photo.lights.vectors = () => buildings.tilesUrl;
  photo.onProblem = (t) => {
    toast(t);
    if (state.basemap === 'photo') pickBasemap('satellite');
  };
  clouds.beforeSky = (g) => photo.noteMap(g);
  photo.onGround = () => traffic.groundMoved();
  traffic.zero = () => photo.ground;
  map.on('styledata', () => (box.hidden = state.basemap !== 'photo'));
}
// Light traced through all of it: sun shadows, light bouncing between things, reflections
// (High and Ultra; the buildings and traffic light themselves otherwise)
const light = new SceneLight(buildings, { url: 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png', maxzoom: 14 });
volumeLayer.stands = clouds.stands = { glsl: GLSL_STANDS, set: (g, L, unit) => light.stands(g, L, unit) };
light.water = () => (map.getLayer(ocean.id) ? ocean.surface : undefined);
light.boxes = (g, args, origin, mpm) => (map.getLayer(traffic.id) ? traffic.boxes(g, args, origin, mpm) : null);
traffic.light = light;
light.sky = (gl, args) => {
  // (Google's cities: the sky comes after the radar, which they wear)
  if (state.basemap === 'photo') return;
  clouds.back.render(gl, args);
  plants.noteGround(gl as WebGL2RenderingContext, map.getZoom());
};
if (import.meta.env.DEV) Object.assign(window, { __light: light, __plants: plants, __photo: photo });
function updateBuildings() {
  light.on = state.toggles.light;
  light.realSun = state.toggles.daynight && natural();
  light.time = night.time;
  light.lift = { satellite: 0.06, photo: 0, gray: 0.1, dark: 0.5, light: 0 }[state.basemap];
  const cities = state.basemap === 'photo';
  if (photo) {
    if (photo.on && !cities) photo.clear(); // (hundreds of MB; back again, it comes from the browser's cache)
    photo.on = cities;
    traffic.ground = cities ? (lon, lat) => photo.heightAt(lon, lat) : null;
    traffic.groundMoved();
  }
  clouds.bare = cities;
  clouds.near = cities && photo ? () => ({ base: photo.ground, scene: light.distances, key: `${photo.version}` }) : null;
  buildings.visible = state.toggles.buildings && !cities;
  plants.on = state.toggles.plants;
  plants.wear = cities ? photo : null;
  plants.photo = state.basemap === 'satellite';
  // (natural colours on the photograph; on the plain maps, near to their grays)
  plants.tone = ({ satellite: [0.8, 1], photo: [0.8, 1], gray: [0.7, 0.3], dark: [0.45, 0.3], light: [1.6, 0.35] } as const)[state.basemap].slice() as [number, number];
  buildings.realSun = state.toggles.daynight && natural();
  buildings.time = night.time;
  if (map.getLayer('plants-credit') && (map.getLayoutProperty('plants-credit', 'visibility') !== 'none') !== (plants.on || cities)) map.setLayoutProperty('plants-credit', 'visibility', plants.on || cities ? 'visible' : 'none');
}

/** The animated sea goes right above the basemap's water fill (or satellite imagery). */
function attachOcean() {
  // The ocean finds the water on screen: ocean-pre captures the map so far, ocean-key
  // paints the basemap's water in key colours, and ocean turns the difference into the
  // animated sea. All three go above the water fill, the satellite imagery and the
  // terrain's hillshade (its relief would otherwise show the sea floor through the waves).
  for (const id of [clouds.back.id, clouds.id, light.id, light.pre.id, buildings.id, buildings.pre.id, ocean.id, ocean.keyId, ocean.pre.id, night.id, night.roadsId, night.lightsId, night.pre.id]) if (map.getLayer(id)) map.removeLayer(id);
  const layers = map.getStyle().layers;
  let at = -1;
  // (Google's cities: no map of water under them, only its shapes, for ours)
  let source = state.basemap === 'photo' ? Object.entries(map.getStyle().sources).find(([, s]) => s.type === 'vector')?.[0] : undefined;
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
  // day and night (satellite only: the others are plain cartographic maps), under
  // the sea so the ocean shades over the night-lit imagery
  if (state.basemap === 'satellite') {
    try {
      if (!map.getSource(night.lightsSource)) map.addSource(night.lightsSource, NIGHT_LIGHTS_SOURCE);
      // (draws nothing: it's how the map's credits name where the plants come from, while they show)
      if (!map.getSource('plants-credit')) {
        map.addSource('plants-credit', { type: 'geojson', data: emptyFC(), attribution: PLANTS_CREDIT });
        map.addLayer({ id: 'plants-credit', type: 'circle', source: 'plants-credit', minzoom: 13.4, layout: { visibility: plants.on ? 'visible' : 'none' } });
      }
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
  map.addLayer(light.pre, before);
  // 3D buildings on the ground, over the night and the sea, under the clouds, labels and
  // the traffic (which goes on top of everything)
  try {
    // (their own materials everywhere: tinting them from a capture of the imagery on
    // screen gave blotchy roofs, and a different look at the screen's edges, where the
    // capture ran out)
    map.addLayer(clouds.back, before);
    map.addLayer(buildings, before);
    map.addLayer(light, before);
    // street names and house numbers lie flat on the ground: under the buildings, which
    // would otherwise wear them like stickers
    for (const l of map.getStyle().layers) {
      const sl = 'source-layer' in l ? l['source-layer'] : undefined;
      if (l.type === 'symbol' && (sl === 'roads' || sl === 'buildings' || sl === 'transportation_name' || sl === 'housenumber')) map.moveLayer(l.id, buildings.id);
    }
  } catch (e) {
    console.error('building layer failed', e);
    for (const id of [clouds.back.id, light.id, buildings.id, buildings.pre.id]) if (map.getLayer(id)) map.removeLayer(id);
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
  let [skyC, horC, fogC]: (maplibregl.ExpressionSpecification | string)[] = {
    satellite: ['#0c0e13', '#262a33', '#141416'],
    photo: ['#0c0e13', '#262a33', '#141416'],
    gray: ['#2c2e32', '#55585d', '#55585d'],
    dark: ['#0a0b0d', '#1d2024', '#121315'],
    light: ['#cfd8e6', '#eef2f7', '#e9edf2'],
  }[state.basemap];
  if (natural()) {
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
  // (theirs ends where the flat map would)
  clouds.gap = typeof horC === 'string' ? ([1, 3, 5].map((i) => parseInt((horC as string).slice(i, i + 2), 16) / 255) as [number, number, number]) : null;
  map.setSky({
    'sky-color': skyC,
    'horizon-color': horC,
    // (Google's cities have haze of their own: MapLibre's fog is a flat sheet that would cut
    // through whatever ground is lower)
    'fog-color': state.basemap === 'photo' ? 'rgba(0,0,0,0)' : fogC,
    'fog-ground-blend': state.basemap === 'photo' ? 1 : 0.55,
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
  const real = state.toggles.daynight && natural();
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
  ocean.realSun = state.toggles.daynight && natural();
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
  discussions.attach('nws-alerts-fill-0');
  outlook.attach('mesoscale-fill');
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
  // Google's ground isn't flat: what's painted on the map goes under it, and it wears that as
  // it does radar (a flat sheet would disappear into every hill)
  if (state.basemap === 'photo' && !map.getSource('plants-credit')) {
    map.addSource('plants-credit', { type: 'geojson', data: emptyFC(), attribution: PLANTS_CREDIT_WORN });
    map.addLayer({ id: 'plants-credit', type: 'circle', source: 'plants-credit', minzoom: 13.4 });
  }
  if (state.basemap === 'photo' && map.getLayer('sky-behind'))
    for (const id of map.getLayersOrder()) if (id !== ocean.keyId && ['fill', 'line', 'circle'].includes(map.getLayer(id)!.type)) map.moveLayer(id, 'sky-behind');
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
  discussions.start();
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
  if (e.defaultPrevented) return;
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
  {
    key: 'discussions',
    label: 'Mesoscale discussions',
    meta: () => (!state.toggles.discussions || discussions.ok === null ? 'severe storms · flash flooding' : discussions.active.length ? discussions.active.slice(0, 3).map((d) => d.name).join(', ') + (discussions.active.length > 3 ? ` +${discussions.active.length - 3}` : '') : discussions.ok ? 'none active' : 'unavailable right now'),
  },
  { key: 'outlook', label: 'SPC outlooks', meta: () => (state.toggles.outlook ? outlookHeadline() : 'severe storms · fire weather') },
  { key: 'clouds', label: 'Satellite clouds (3D)', meta: () => (clouds.radar ? 'hidden under radar · ' : '') + (clouds.data.status ? `${clouds.data.status} · ${clouds.data.source || 'GOES'}` : 'GOES + GFS') },
  { key: 'buildings', label: '3D buildings', meta: () => 'zoom 14+ · OpenStreetMap · OpenFreeMap' },
  { key: 'plants', label: 'Trees & plants (3D)', meta: () => 'zoom 14+ · ESA WorldCover · NLCD · OpenStreetMap' },
  { key: 'light', label: 'Traced light', meta: () => (light.quality ? 'shadows, bounced light, reflections' : 'needs High or Ultra graphics') },
  { key: 'ocean', label: 'Water', meta: () => 'simulated seas, lakes, rivers' },
  { key: 'sweep', label: 'Live radar sweep', siteOnly: true },
  { key: 'underlay', label: 'National mosaic underlay', siteOnly: true },
  { key: 'rings', label: 'Range rings', siteOnly: true },
];
// the layers with a button of their own in the right-hand column, not a row in the
// layers panel; the tooltip carries what the row's note did
const QUICK: { key: keyof typeof state.toggles; label: string; meta?: () => string }[] = [
  { key: 'sites', label: 'Radar sites' },
  { key: 'lightning', label: 'Lightning', meta: () => (lightningCount ? `${lightningCount} / 5 min · GOES` : 'GOES') },
  { key: 'daynight', label: 'Day & night', meta: () => (state.basemap === 'photo' ? 'real sun' : state.basemap === 'satellite' ? 'real sun · NASA night lights' : 'satellite map') },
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
  updatePastWarnings();
  alerts.setVisible(state.toggles.alerts);
  discussions.setVisible(state.toggles.discussions);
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
  ocean.realSun = state.toggles.daynight && natural();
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

// ---------------------------------------------------------------------------
// Reflectivity range: hides echo outside it everywhere reflectivity is drawn (single-site
// scans, the nowcast, the mosaics, HRRR, the 3D volume and the clouds built from it)

const dbzLo = $<HTMLInputElement>('dbz-lo');
const dbzHi = $<HTMLInputElement>('dbz-hi');
for (const el of [dbzLo, dbzHi]) {
  el.min = String(DBZ_MIN);
  el.max = String(DBZ_MAX);
}
{
  const s = SCALES.reflectivity;
  const at = (i: number) => DBZ_MIN + (i / 30) * (DBZ_MAX - DBZ_MIN);
  $('dbz-track').style.background = `linear-gradient(90deg, ${Array.from({ length: 31 }, (_, i) => `rgb(${colorAt(s, at(i)).slice(0, 3)})`).join(', ')})`;
}
let dbzTimer = 0;
/** put the range on everything drawn (the 3D clouds are rebuilt for it: once the slider settles) */
function applyDbz() {
  const [lo, hi] = state.dbz;
  dbzLo.value = String(lo);
  dbzHi.value = String(hi);
  const pct = (v: number) => ((v - DBZ_MIN) / (DBZ_MAX - DBZ_MIN)) * 100;
  $('dbz-cut-lo').style.width = `${pct(lo)}%`;
  $('dbz-cut-hi').style.width = `${100 - pct(hi)}%`;
  // with both handles at the top end, the lower one has to be the one you can grab
  dbzLo.style.zIndex = pct(lo) > 50 ? '3' : '1';
  $('dbz-out').textContent = rangeText(state.dbz);
  $('dbz').classList.toggle('on', !isOpen(state.dbz));

  const scale = SCALES.reflectivity;
  if (PRODUCT_BY_ID.get(state.product)?.scale === scale.id)
    for (const [key, vl] of valueLuts) if (radar.has(key)) radar.setLut(key, gateLut(buildColorLut(vl, scale), vl.values, state.dbz));
  const address = (t: string) => gateTiles(t, state.dbz);
  mosaicFrames.setAddress(address);
  hrrrFrames.setAddress(address);
  renderLegend();
  player.style(volStyle());
  clearTimeout(dbzTimer);
  dbzTimer = window.setTimeout(() => {
    player.setDbz(...limits(state.dbz));
    updateSection();
  }, 450);
}
function setDbz(r: DbzRange) {
  if (r[0] === state.dbz[0] && r[1] === state.dbz[1]) return;
  state.dbz = r;
  applyDbz();
  saveSettings();
}
dbzLo.addEventListener('input', () => {
  const v = Math.min(+dbzLo.value, state.dbz[1] - 1);
  dbzLo.value = String(v);
  setDbz([v, state.dbz[1]]);
});
dbzHi.addEventListener('input', () => {
  const v = Math.max(+dbzHi.value, state.dbz[0] + 1);
  dbzHi.value = String(v);
  setDbz([state.dbz[0], v]);
});
for (const el of [dbzLo, dbzHi]) el.addEventListener('change', writeSettings);
$('dbz-out').addEventListener('click', () => setDbz([DBZ_MIN, DBZ_MAX]));

// Graphics quality: Auto picks a tier from the GPU's name (WebGL reports it; the user
// agent doesn't), then the ocean adapts its shading resolution to the frame rate.
// (on Google's cities the water is part of the buildings' picture, and nothing stands in front of it there)
volumeLayer.far = () => (state.basemap === 'photo' ? light.far : [0, 0]);
volumeLayer.water = () => (light.photoWater ? { water: light.photoWater } : { water: ocean.surface, solid: map.getLayer(buildings.id) ? buildings.cover : undefined });
let gfxSetting: GfxSetting = savedGfx();
/** the Volume panel's own resolution (0: as the graphics preset has it) */
let volQuality = 0;
let volGfx: GfxProfile['volume'];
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
  const by = <T,>(ultra: T, high: T, balanced: T, low: T, perf: T) => ({ ultra, high, balanced, low, perf })[tier];
  // (perf: the march runs at 0.5 of a 1× canvas, the same pixels as Low's 0.35 of 1.25×
  // would be ~0.44; with the 2D sheet zoomed out it only marches close in)
  clouds.scale = by(0.85, 0.6, 0.5, 0.35, 0.5);
  clouds.steps = by(90, 56, 40, 28, 20);
  clouds.lite = tier === 'perf';
  // buildings: the upscaler's range (it adapts within it to frame times), the tile budget
  // and the shadow map
  buildings.maxScale = by(1, 1, 0.85, 0.6, 0.75);
  buildings.minScale = by(0.75, 0.6, 0.5, 0.4, 0.4);
  buildings.cladSize = by(512, 512, 512, 256, 256);
  buildings.temporal = tier !== 'low' && tier !== 'perf';
  buildings.maxTiles = by(64, 64, 44, 28, 24);
  traffic.skinScale = by(1, 1, 1, 0.5, 0.5);
  plants.most = by(450000, 220000, 90000, 30000, 18000);
  if (photo) {
    photo.pixels = by(14, 20, 28, 42, 48);
    photo.adapt = tier !== 'ultra' && tier !== 'high';
    photo.rejudge();
    photo.budget = by(1100, 700, 450, 250, 250) * 2 ** 20;
  }
  plants.maxTiles = by(32, 24, 16, 8, 6);
  plants.grass = by(1, 0.8, 0.3, 0, 0);
  if (photo) {
    photo.lights.most = by(40, 24, 16, 8, 6);
    photo.lights.size = by(1024, 1024, 512, 512, 512) as 512 | 1024;
  }
  plants.detail = by(1024, 1024, 512, 512, 512);
  buildings.shadowSize = by(2048, 2048, 2048, 1024, 1024);
  light.quality = p.light;
  light.exporting = false;
  volGfx = p.volume;
  volumeLayer.quality = volQuality || volGfx.quality;
  volumeLayer.moving = volGfx.moving;
  volumeLayer.maxSteps = volGfx.steps;
  volumeLayer.minStep = volGfx.step;
  volumeLayer.detail = volGfx.detail;
  volumeLayer.budget = volGfx.budget;
  volumeLayer.bounce = volGfx.bounce;
  volumeLayer.invalidate();
  document.documentElement.classList.toggle('gfx-perf', tier === 'perf');
  for (const x of $('gfx-seg').querySelectorAll('button')) x.classList.toggle('active', (x as HTMLElement).dataset.v === gfxSetting);
  $('gfx-label').title = `${gpu || 'GPU unknown'} → ${tier}`;
  map.triggerRepaint();
}
$('gfx-seg').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b?.dataset.v) return;
  gfxSetting = b.dataset.v as GfxSetting;
  saveGfx(gfxSetting);
  applyGfx();
});
applyGfx();

$('basemap-seg').addEventListener('click', (e) => {
  const v = (e.target as HTMLElement).closest('button')?.dataset.v as Basemap | undefined;
  if (!v || v === picked) return;
  if (v === 'photo' && !GOOGLE_KEY) toast('Photoreal needs a Google key: put VITE_GOOGLE_MAPS_KEY in .env.local, then build or start the app again');
  else if (v === 'photo') toPhotoreal();
  else pickBasemap(v);
});
function pickBasemap(name: Basemap) {
  picked = name;
  saveSettings();
  for (const x of $('basemap-seg').querySelectorAll<HTMLElement>('button')) x.classList.toggle('active', x.dataset.v === name);
  if (name === 'photo') {
    photo?.retry();
    if (state.basemap !== 'photo' && map.getZoom() < PHOTO_ZOOM) name = 'satellite'; // (see followZoom)
  }
  showBasemap(name);
}
function showBasemap(name: Basemap) {
  if (name === state.basemap) return;
  state.basemap = name;
  void setBasemap(name);
  map.setMaxZoom(maxZoomFor());
}
/** Photoreal by the city nearest the middle of the map; closer in already, right there. Or at a given place. */
function toPhotoreal(at?: { lng: number; lat: number; bearing?: number }) {
  const c = map.getCenter(), z = map.getZoom();
  if (!at && z < 8) {
    const far = (o: (typeof CITIES)[number]) => Math.hypot((((o[1] - c.lng + 540) % 360) - 180) * Math.cos((c.lat * Math.PI) / 180), o[2] - c.lat);
    const [name, lng, lat, bearing] = CITIES.reduce((a, b) => (far(b) < far(a) ? b : a));
    at = { lng, lat, bearing };
    toast(`Photoreal is for close up: ${name}`);
  }
  if (at || z < 13) map.jumpTo({ center: at ?? c, zoom: 15.3, pitch: 62, bearing: at?.bearing ?? map.getBearing() });
  pickBasemap('photo');
}
const followZoom = () => {
  if (picked !== 'photo') return;
  const z = map.getZoom();
  if (state.basemap === 'photo' ? z < PHOTO_ZOOM : z > PHOTO_ZOOM + 0.5) showBasemap(state.basemap === 'photo' ? 'satellite' : 'photo');
};
map.on('zoomend', followZoom);
for (const e of ['mousedown', 'touchstart', 'wheel'] as const) map.on(e, () => void stormTrip++);

async function setBasemap(name: Basemap) {
  const def = BASEMAPS[name];
  try {
    const style = typeof def === 'function' ? await def() : def;
    if (state.basemap !== name) return; // switched again meanwhile
    // (built afresh: the gray and dark maps differ only in colours, and a diff between them
    // would drop our layers without the 'style.load' that puts them back)
    map.setStyle(style, { diff: false, transformStyle: (_prev, next) => ({ ...next, projection: GLOBE_PROJECTION as unknown as maplibregl.ProjectionSpecification }) });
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
  // forecast frames the clock has caught up with
  const newest = state.obs[state.obs.length - 1]?.time;
  if (state.forecastKind === 'hrrr' && newest) state.forecast = state.forecast.filter((f) => f.time > newest);
  renderModel();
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
        const lut = buildColorLut(vl, scale);
        radar.upload(f.key, toRenderFrame(p), scale.id === 'reflectivity' ? gateLut(lut, vl.values, state.dbz) : lut);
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
  void sharpenCC();
  // trim decoded product cache to the current window
  const keep = new Set(state.obs.map((f) => f.key));
  for (const k of [...products.keys()]) if (!keep.has(k)) products.delete(k);
}

/**
 * CC at the radar's own 0.5° (src/level2/sharpCC.ts), one scan at a time: the one on
 * screen first, then the rest of the loop, newest first. On a phone, or for dates only
 * the full archived volumes cover (megabytes each), just the one on screen.
 */
let sharpCC: SharpCC | null = null;
let sharpening = false;
/** when to go on after the raw feed couldn't be reached */
let sharpAfter = 0;
const sharpTries = new Map<string, number>();
const isSharp = (key: string | undefined) => {
  const p = key ? products.get(key) : undefined;
  return p?.kind === 'radial' && p.nRadials >= 720;
};
const lightLoad = matchMedia('(pointer: coarse)').matches || !!(navigator as { connection?: { saveData?: boolean } }).connection?.saveData;
async function sharpenCC() {
  if (sharpening || exporting || Date.now() < sharpAfter || state.mode !== 'site' || !state.site || PRODUCT_BY_ID.get(state.product)?.scale !== 'cc') return;
  const wanted = (f: TFrame | undefined): f is TFrame =>
    !!f && f.kind === 'obs' && f.status === 'ok' && products.has(f.key) && !isSharp(f.key) && (sharpTries.get(f.key) ?? 0) < 2;
  const shown = allFrames()[state.index];
  const f = !state.playing && wanted(shown) ? shown : lightLoad ? undefined : [...state.obs].reverse().slice(0, 45).find((x) => Date.now() - x.time < FEED_MS && wanted(x));
  if (!f) return;
  sharpening = true;
  sharpTries.set(f.key, (sharpTries.get(f.key) ?? 0) + 1);
  try {
    const p = products.get(f.key)!, vl = valueLuts.get(f.key)!, lut = radar.getLut(f.key);
    const s = p.kind === 'radial' && lut ? await (sharpCC ??= new SharpCC(level2)).load(state.site.id, p, f.time, vl.values) : null;
    if (!s) sharpTries.set(f.key, 2);
    else if (state.obs.some((x) => x.key === f.key) && products.get(f.key) === p) {
      products.set(f.key, s);
      radar.upload(f.key, s, lut!);
      if (allFrames()[state.index]?.key === f.key) {
        updateTitle();
        renderLegend();
        refreshInspector();
      }
    }
  } catch (e) {
    console.warn('sharp CC failed', f.key, e); // (the Level III picture stays)
    sharpAfter = Date.now() + 30000;
  }
  sharpening = false;
  void sharpenCC();
}
/** a product's resolution as shown now */
const resNow = (p: { scale: string; res: string }) => (p.scale === 'cc' && isSharp(allFrames()[state.index]?.key) ? '0.25 km × 0.5°' : p.res);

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
  void sharpenCC();
  if (state.mode === 'site' && PRODUCT_BY_ID.get(state.product)?.scale === 'cc') updateTitleText();
  scheduleVolume();
  updateTimeUI();
  renderLegend();
  refreshInspector();
  updatePastWarnings();
}

/** In the archive the map has the warnings that were in force then, not today's. */
const pastWarnings = new WarningHistory(map);
let pastKey = '', pastRetry = 0;
function updatePastWarnings() {
  if (exporting) return;
  const f = allFrames();
  if (state.archiveEnd === null || !f.length) {
    pastKey = '';
    return alerts.setPast(null);
  }
  if (!state.toggles.alerts) return;
  const from = f[0].time, to = f[f.length - 1].time, key = `${from}|${to}`;
  const show = () => alerts.setPast(pastWarnings.at(allFrames()[state.index]?.time ?? from));
  if (key !== pastKey) {
    pastKey = key;
    clearTimeout(pastRetry);
    pastWarnings.fetch(from, to).then(
      () => key === pastKey && show(),
      () => {
        if (key !== pastKey) return;
        pastRetry = window.setTimeout(() => {
          pastKey = '';
          updatePastWarnings();
        }, 20000);
      },
    );
  }
  show();
}

// ---------------------------------------------------------------------------
// Live sweep: a rotating beam over the latest scan; when a new volume arrives
// it is painted in behind the beam over one revolution.

/** a video of the timeline is being made (src/export): the app keeps its hands off the map */
let exporting = false;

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
    !exporting &&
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
  // Only forecast frames are marked; past radar needs no tag.
  badge.style.display = f.kind === 'obs' ? 'none' : '';
  badge.textContent = f.kind === 'nowcast' ? 'NOWCAST' : 'HRRR';
  badge.className = 'badge fc';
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
/** when playback began waiting for the next picture */
let waitingSince = 0;
function tick() {
  if (!state.playing) return;
  const frames = allFrames();
  let next = state.index + 1;
  if (next >= frames.length) next = 0;
  // skip frames still loading
  for (let k = 0; k < frames.length && frames[next].status !== 'ok'; k++) next = (next + 1) % frames.length;
  // pictures from a server: hold this one until the next has come (or it's clear it won't)
  const pictures = frames[next].kind === 'hrrr' ? hrrrFrames : state.mode === 'mosaic' && frames[next].kind === 'obs' ? mosaicFrames : null;
  if (pictures) {
    waitingSince ||= performance.now();
    const here = mosaicFrames.ready && hrrrFrames.ready;
    if (!(pictures.prime(frames[next].rasterIndex!) && here) && performance.now() - waitingSince < 12000) {
      playTimer = window.setTimeout(tick, 60);
      return;
    }
  }
  waitingSince = 0;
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
// the player's ⋯ menu: history, speed, archive, render
{
  // the lists' choices as buttons, all in sight
  for (const id of ['tl-range', 'tl-speed']) {
    const sel = $<HTMLSelectElement>(id);
    const seg = document.createElement('div');
    seg.className = 'mini-seg';
    for (const o of sel.options) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = o.text;
      b.dataset.v = o.value;
      b.addEventListener('click', () => {
        if (sel.value === o.value) return;
        sel.value = o.value;
        sel.dispatchEvent(new Event('change'));
        syncOpts();
      });
      seg.append(b);
    }
    sel.after(seg);
  }
}
function syncOpts() {
  for (const b of $('tl-opts').querySelectorAll<HTMLElement>('.mini-seg button')) {
    const on = b.dataset.v === b.closest('.opt')!.querySelector('select')!.value;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  }
}
function openOpts(open: boolean) {
  if (open) syncOpts();
  $('timeline').classList.toggle('opts-open', open);
  $('btn-opts').setAttribute('aria-expanded', String(open));
}
const optsOpen = () => $('timeline').classList.contains('opts-open');
$('btn-opts').addEventListener('click', () => openOpts(!optsOpen()));
document.addEventListener('pointerdown', (e) => {
  if (optsOpen() && !(e.target as HTMLElement).closest('#tl-opts, #btn-opts')) openOpts(false);
}, true);
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !optsOpen()) return;
  e.stopImmediatePropagation();
  openOpts(false);
  $('btn-opts').focus();
}, true);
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
  if (state.archiveEnd !== null || dragging || exporting) return;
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
  if (document.querySelector('dialog[open]')) return; // reading a warning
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
    $('title-sub').textContent = `${p.name.toLowerCase()}${p.tilt ? ' · ' + p.tilt.toLowerCase() : ''} · ${resNow(p)} · ${p.id}`;
  } else {
    $('title-main').textContent = 'Single Site';
    $('title-sub').textContent = 'Choose a radar';
  }
}

// ---------------------------------------------------------------------------
// Legend: a strip of the colours along the bottom edge of the window, its numbers on it

function renderLegend() {
  const el = $('legend');
  const before = el.innerHTML;
  const name = renderLegendInner(el);
  el.title = name;
  // (everything at the bottom sits above the strip while there is one)
  document.documentElement.classList.toggle('has-legend', !!el.innerHTML);
  if (el.innerHTML !== before && el.innerHTML) replay(el, 'swap', 500);
}
/** draws it, and returns what it's the legend of */
function renderLegendInner(el: HTMLElement): string {
  const f = allFrames()[state.index];
  if (!state.none && f?.kind === 'hrrr') {
    setHTML(el, mosaicLegend('conus_bref_qcd'));
    return `HRRR simulated reflectivity (dBZ) · run ${fmtTime(hrrrInit)} (${new Date(hrrrInit).toISOString().slice(11, 13)}Z)`;
  }
  if (!state.none && state.mode === 'mosaic' && f?.kind !== 'nowcast') {
    if (state.archiveEnd) {
      setHTML(el, gradientLegend('reflectivity'));
      return 'IEM N0Q composite reflectivity (dBZ)';
    }
    const m = MOSAICS.find((x) => x.id === state.mosaic)!;
    setHTML(el, mosaicLegend(m.layer));
    return `${m.name} · NWS`;
  }
  const p = state.none ? undefined : PRODUCT_BY_ID.get(state.product);
  if (!p) {
    setHTML(el, '');
    return '';
  }
  const scale = SCALES[p.scale];
  setHTML(el, scale.categories ? catLegend(scale.categories) : gradientLegend(p.scale));
  return `${p.name}${scale.units ? ` (${scale.units})` : ''}`;
}

/** shades the parts of a reflectivity legend outside the dBZ range */
function legendCuts(pos: (dbz: number) => number): string {
  const [lo, hi] = limits(state.dbz);
  const pct = (v: number) => (Math.max(0, Math.min(1, pos(v))) * 100).toFixed(1);
  return (
    (Number.isFinite(lo) ? `<i class="legend-cut" style="left:0;width:${pct(lo)}%"></i>` : '') +
    (Number.isFinite(hi) ? `<i class="legend-cut" style="left:${pct(hi)}%;right:0"></i>` : '')
  );
}
function legendTicks(ticks: number[], pos: (v: number) => number, units: string): string {
  // (one at either end would be cut off, or sit under the unit)
  const at = ticks.map((t) => [t, pos(t) * 100]).filter(([, x]) => x > 1.5 && x < 96.5);
  return at.map(([t, x]) => `<span${x > 88 ? ' class="end"' : ''} style="left:${x.toFixed(2)}%">${t}</span>`).join('') + (units ? `<b>${units}</b>` : '');
}
function gradientLegend(key: string) {
  const scale = SCALES[key];
  const pos = (v: number) => legendPos(scale, v);
  return `<div class="legend-bar" style="background-image:${cssGradient(scale)}"></div>${key === 'reflectivity' ? legendCuts(pos) : ''}${legendTicks(scale.ticks, pos, scale.units)}`;
}
/**
 * The NWS's own legend picture: 500 px of colours with its numbers drawn under them. Only
 * the colours are shown (style.css), with our numbers where those colours change: 5 px per
 * dBZ from 25 below zero; echo tops 1/70 of the width per kft, the last ten at half that.
 */
function mosaicLegend(layer: string): string {
  if (layer === 'conus_pcpn_typ') return catLegend(PTYPES);
  const bar = `<div class="legend-bar nws" style="background-image:url('${mosaicLegendUrl(layer)}')"></div>`;
  if (/_neet_/.test(layer)) return bar + legendTicks([10, 20, 30, 40, 50, 60, 70], (v) => Math.min(v, 60) / 70 + Math.max(0, v - 60) / 140, 'kft');
  const pos = (v: number) => (v * 5 + 126) / 500;
  return bar + legendCuts(pos) + legendTicks([-20, -10, 0, 10, 20, 30, 40, 50, 60, 70], pos, 'dBZ');
}
/** the NWS precipitation types, in its legend's order and colours */
const PTYPES = [
  { color: '#0450a4', label: 'Warm stratiform rain', short: 'WS' },
  { color: '#c8c8c8', label: 'Snow', short: 'S' },
  { color: '#ff3232', label: 'Convective rain', short: 'C' },
  { color: '#960096', label: 'Hail', short: 'H' },
  { color: '#6effff', label: 'Cool stratiform rain', short: 'CS' },
  { color: '#00f900', label: 'Tropical/stratiform mix', short: 'ST' },
  { color: '#009700', label: 'Tropical/convective mix', short: 'CT' },
];
/** kinds of things: equal blocks, named in full where there's room */
function catLegend(cats: { color: string; label: string; short: string }[]): string {
  const cells = cats.map((c) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.color.slice(i, i + 2), 16));
    const light = r * 0.3 + g * 0.59 + b * 0.11 > 140;
    return `<span class="${light ? 'light' : ''}" style="background:${c.color}" title="${c.label}"><u>${c.label}</u><s>${c.short}</s></span>`;
  });
  return `<div class="legend-cats${cats.length > 8 ? ' many' : ''}">${cells.join('')}</div>`;
}

// ---------------------------------------------------------------------------
// Inspector

const inspector = $('inspector');
let lastMouse: { x: number; y: number } | null = null;
// Mice can report far faster than the display refreshes: sample once per frame.
let inspectorRaf = 0;
function inspectSoon() {
  if (!probeOn || !lastMouse || inspectorRaf) return;
  inspectorRaf = requestAnimationFrame(() => {
    inspectorRaf = 0;
    refreshInspector();
  });
}
map.on('mousemove', (e) => {
  lastMouse = { x: e.point.x, y: e.point.y };
  inspectSoon();
});
// (the map can move under a mouse that doesn't)
map.on('move', inspectSoon);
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
  document.body.classList.toggle('probing', on);
  refreshInspector();
}
$('tool-probe').addEventListener('click', () => setProbe(!probeOn));
$('tool-probe').classList.toggle('on', probeOn);
document.body.classList.toggle('probing', probeOn);

interface Reading {
  text: string;
  color?: string;
  note: string;
}
const rgb = (c: ArrayLike<number>) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
const feet = (km: number) => `${(Math.round((km * 3280.84) / 100) * 100).toLocaleString()} ft`;
const NO_ECHO: Reading = { text: 'No echo', note: '' };

/** the scan on screen at a place (null: outside it, or none) */
function readScan(lng: number, lat: number): (Reading & { empty: boolean }) | null {
  const p = PRODUCT_BY_ID.get(state.product);
  if (!radar.currentKey || state.none || !p) return null;
  // a new scan is painted in over the one before it, either side of the beam
  const at = (key: string | null) => (key ? { key, fr: radar.getFrame(key), vl: valueLuts.get(key), lut: radar.getLut(key) } : null);
  let k = at(radar.currentKey);
  let s = k?.fr && sampleFrame(k.fr, lng, lat);
  if (s && radar.revealing) {
    k = at(radar.shownAt((s.azDeg * Math.PI) / 180));
    s = k?.fr && sampleFrame(k.fr, lng, lat);
  }
  if (!s || !k?.vl || !k.lut) return null;
  const scale = SCALES[p.scale];
  const v = k.vl.values[s.level];
  const note = `${(s.rangeKm * 0.621371).toFixed(1)} mi · ${Math.round(s.azDeg) % 360}°${Number.isNaN(s.beamKm) ? '' : ` · beam ${feet(s.beamKm)}`}`;
  if (k.vl.rf[s.level]) return { text: 'Range folded', color: scale.rangeFoldColor ?? '#6b3fa0', note, empty: false };
  if (Number.isNaN(v)) return { text: 'No echo', note, empty: true };
  // (echo that isn't drawn: too weak for the colours, or outside the dBZ range)
  if (!k.lut[s.level * 4 + 3]) return { text: 'No echo', note: `${formatValue(v, scale)}, not drawn`, empty: true };
  return { text: formatValue(v, scale), color: rgb(k.lut.subarray(s.level * 4)), note, empty: false };
}

/** the strongest echo the 3D volume shows along the line of sight through a screen point */
let volLook: { tilts: number[]; lk: Float32Array } | null = null;
function readVolume(x: number, y: number): Reading | null {
  const v = player.primary, seen = volumeLayer.seen;
  if (!vol.on || !volumeLayer.visible || !v || !seen) return null;
  const el = map.getCanvas();
  const s = sight(seen.inv, (x / el.clientWidth) * 2 - 1, 1 - (y / el.clientHeight) * 2);
  const R = v.maxRangeKm, ground = volumeLayer.groundKm({ lat: v.lat, lon: v.lon, antKm: v.antennaM / 1000 });
  const span = s && inside(s, [-R, -R, ground], [R, R, 20]);
  if (!s || !span) return null;
  if (volLook?.tilts !== v.tilts) volLook = { tilts: v.tilts, lk: tiltLookup(v.tilts) };
  const f = FIELDS[vol.field], th = vol.th[vol.field], [lo, hi] = limits(state.dbz);
  const show = (val: number) => (f.mix ? (val >= Math.max(5, lo) && val <= hi ? val + 40 : 0) : f.moment === 'REF' && (val < lo || val > hi) ? 0 : f.alpha(val, th));
  // with a slice cut through it, the near side of the slice is gone
  const cut = volumeLayer.clip?.map(([lon, lat]) => [(lon - v.lon) * 111.19 * Math.cos((v.lat * Math.PI) / 180), (lat - v.lat) * 111.19]);
  const side = (px: number, py: number) => (cut ? (cut[1][0] - cut[0][0]) * (py - cut[0][1]) - (cut[1][1] - cut[0][1]) * (px - cut[0][0]) : 0);
  const near = side(s.from[0], s.from[1]);
  let best = 0, code = 0, height = 0;
  const N = 500;
  for (let i = 0; i < N; i++) {
    const t = span[0] + ((span[1] - span[0]) * (i + 0.5)) / N;
    const [px, py, pz] = [0, 1, 2].map((k) => s.from[k] + s.dir[k] * t);
    if (cut && side(px, py) * near > 0) continue;
    const d = Math.hypot(px, py), az = (Math.atan2(px, py) * 180) / Math.PI;
    const c = sampleVolume(v, f.moment, volLook.lk, az, d, pz);
    if (c < 2) continue;
    const a = show(f.value(c));
    if (a <= best) continue;
    if (f.maskDbz !== null) {
      const z = sampleVolume(v, 'REF', volLook.lk, az, d, pz);
      if (z < 2 || FIELDS.ref.value(z) < f.maskDbz) continue;
    }
    best = a;
    code = c;
    height = pz;
  }
  if (!best) return null;
  const val = f.value(code);
  return { text: f.mix ? FIELDS.ref.fmt(val) : f.fmt(val), color: rgb(colorAt(f.mix ? SCALES.reflectivity : f.scale, val)), note: `strongest in line · ${feet(height)} up` };
}

/** a server-drawn picture (the national mosaics, HRRR) at a place */
async function readPicture(set: NonNullable<RasterFrames['shown']>, lng: number, lat: number, what: string): Promise<Reading> {
  const layer = state.mode === 'mosaic' && !state.archiveEnd && what !== 'HRRR forecast' ? MOSAICS.find((x) => x.id === state.mosaic)!.layer : '';
  const tops = /_neet_/.test(layer), types = layer === 'conus_pcpn_typ';
  const t = await tileValue(set, map.getZoom(), lng, lat, tops || types ? mosaicLegendUrl(layer) : undefined);
  if (!t) return { ...NO_ECHO, note: what };
  const color = rgb(t.rgb);
  if (types) {
    const off = (c: string) => [1, 3, 5].reduce((d, i, k) => d + (parseInt(c.slice(i, i + 2), 16) - t.rgb[k]) ** 2, 0);
    return { text: PTYPES.reduce((a, b) => (off(b.color) < off(a.color) ? b : a)).label, color, note: what };
  }
  if (tops) {
    const kft = t.v * 70 <= 60 ? t.v * 70 : 60 + (t.v - 60 / 70) * 140;
    return { text: `${Math.round(kft)},000 ft`, color, note: what };
  }
  const [lo, hi] = limits(state.dbz);
  if (t.v < lo || t.v > hi) return { text: 'No echo', note: `${Math.round(t.v)} dBZ, not drawn` };
  return { text: `${Math.round(t.v)} dBZ`, color, note: what };
}

/** what's drawn at a screen point, topmost first */
async function readAt(x: number, y: number): Promise<Reading | null> {
  const f = allFrames()[state.index];
  if (state.none || !f) return null;
  const ground = map.unproject([x, y]).wrap();
  const in3d = readVolume(x, y);
  if (in3d) return in3d;
  let scan: ReturnType<typeof readScan> = null;
  if (radar.opacity > 0) {
    const on = radar.surfaceAt(x, y, ground);
    if (on !== null) scan = readScan(...(on ?? ([ground.lng, ground.lat] as [number, number])));
  }
  if (scan && !scan.empty) return scan;
  const hrrr = hrrrFrames.shown, mosaic = mosaicFrames.shown;
  if (hrrr) return readPicture(hrrr, ground.lng, ground.lat, 'HRRR forecast');
  if (mosaic) {
    const m = await readPicture(mosaic, ground.lng, ground.lat, state.mode === 'site' || state.archiveEnd ? 'National mosaic' : MOSAICS.find((q) => q.id === state.mosaic)!.name);
    if (m.color || !scan) return m;
  }
  return scan ?? (vol.on ? NO_ECHO : null);
}

let reading = false, readAgain = false;
async function refreshInspector() {
  // (one at a time: a picture may have to be fetched first)
  if (reading) return void (readAgain = true);
  reading = true;
  do {
    readAgain = false;
    const m = lastMouse;
    let r: Reading | null = null;
    // (a picture that has to be fetched first: not the last place's value meanwhile)
    const slow = window.setTimeout(() => setHTML(inspector, '<div class="v">Reading…</div>'), 120);
    if (probeOn && m) r = await readAt(m.x, m.y).catch(() => null);
    clearTimeout(slow);
    if (!probeOn || !lastMouse || !m || !r) {
      inspector.classList.add('hidden');
      continue;
    }
    setHTML(inspector, `<div class="v">${r.color ? `<span class="sw" style="background:${r.color}"></span>` : ''}${r.text}</div>${r.note ? `<div class="m">${r.note}</div>` : ''}`);
    inspector.classList.remove('hidden');
    // beside the cursor, on whichever side there's room
    const { offsetWidth: w, offsetHeight: h } = inspector;
    const el = map.getCanvas();
    inspector.style.left = `${lastMouse.x + (lastMouse.x + 22 + w > el.clientWidth - 8 ? -22 - w : 22)}px`;
    inspector.style.top = `${lastMouse.y + (lastMouse.y + 22 + h > el.clientHeight - 30 ? -22 - h : 22)}px`;
  } while (readAgain);
  reading = false;
  if (probeOn && lastMouse && radar.revealing) setTimeout(inspectSoon, 200);
}

// ---------------------------------------------------------------------------
// Right-click menu: what's at the spot (warnings, the outlook, the radar value), the
// nearest radar, train and aircraft to jump to, and a few map actions. A right-drag
// (tilting the map) doesn't open it.

const ICON = {
  city: '<svg viewBox="0 0 24 24"><path d="M4 20.5V9.5l6-3v14M10 20.5v-17h9v17M2.5 20.5h19" /><path d="M13 7.5h3M13 11.5h3M13 15.5h3" /></svg>',
  sounding: '<svg viewBox="0 0 24 24"><path d="M4 3.5v17h16" /><path d="M15 17.5 12.5 13l1.5-3-4-6M10 17.5 8 13.5l.5-3" /></svg>',
  text: '<svg viewBox="0 0 24 24"><rect x="5" y="3.5" width="14" height="17" rx="2.5" /><path d="M8.5 8.5h7M8.5 12h7M8.5 15.5h4" /></svg>',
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
  const p = PRODUCT_BY_ID.get(state.product);
  const r = readScan(lng, lat);
  return r && p && !r.empty ? `${p.name}: ${r.text.toLowerCase() === 'range folded' ? 'range folded' : r.text}` : null;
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
    // (the highest risk there, not the broad area under it)
    const top = os.map((f) => f.properties as { LABEL?: string; LABEL2?: string; _order?: number }).sort((a, b) => Number(b._order) - Number(a._order))[0];
    if (top) lines.push(`Day ${state.outlook.day} outlook: ${top.LABEL2 || top.LABEL}`);
  }
  const rv = radarValueAt(lng, lat);
  if (rv) lines.push(rv);

  const site = nearestSite(lng, lat);
  const viewing = state.mode === 'site' && state.site?.id === site.id && !state.none;
  const entries: MenuEntry[] = [];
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
    { icon: ICON.centre, label: 'Center map here', action: () => map.easeTo({ center: lngLat, duration: 600 }) },
    { icon: ICON.zoom, label: 'Zoom in here', action: () => map.easeTo({ center: lngLat, zoom: Math.min(map.getMaxZoom(), map.getZoom() + 2), duration: 700 }) },
    ...(photo && state.basemap !== 'photo' ? [{ icon: ICON.city, label: 'See it in Photoreal', action: () => toPhotoreal(lngLat.wrap()) }] : []),
    {
      icon: ICON.forecast,
      label: 'NWS forecast',
      action: () => showForecast(lat, lngLat.wrap().lng),
    },
    { icon: ICON.sounding, label: 'Sounding', action: () => showSounding(lat, lngLat.wrap().lng) },
    ...discussions.at(point).slice(0, 2).map((d) => ({ icon: ICON.text, label: `Read ${d.name}`, action: () => showDiscussion(d) })),
    'sep',
    {
      icon: ICON.copy,
      label: 'Copy coordinates',
      action: () => copyText(`${lat.toFixed(5)}, ${lng.toFixed(5)}`, 'Coordinates copied'),
    },
    { icon: ICON.link, label: 'Copy link to this view', action: () => copyText(location.href, 'Link copied') },
    'sep',
    { header: fmtCoord(lng, lat), lines },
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
  let touchAt = -Infinity;
  /** a long press opened the menu, not a mouse (whose first click must count) */
  const byTouch = () => menuAt > touchAt && menuAt - touchAt < 2000;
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
    if (byTouch() && e.cancelable) e.preventDefault();
  });
  document.addEventListener(
    'click',
    (e) => {
      // (a fresh touch moves touchAt past menuAt, so real taps on the menu go through)
      if (byTouch() && performance.now() - menuAt < 1200 && (e.target as HTMLElement).closest?.('.ctx-menu')) {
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

/** the nowcast moves one radar's scans along; without a radar there's only HRRR */
const modelNow = () => (state.mode === 'site' && state.site ? state.model : 'hrrr');
function renderModel() {
  const m = modelNow();
  for (const b of $('model-seg').querySelectorAll<HTMLButtonElement>('button')) {
    b.classList.toggle('active', b.dataset.v === m);
    if (b.dataset.v !== 'nowcast') continue;
    b.disabled = !(state.mode === 'site' && state.site);
    b.querySelector('.port-meta')!.textContent = b.disabled ? 'needs a single site' : '0–2 h · in browser';
  }
  $('fc-nowcast').classList.toggle('hidden', m !== 'nowcast');
  $('fc-hrrr').classList.toggle('hidden', m !== 'hrrr');
}
$('model-seg').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  state.model = b.dataset.v as 'nowcast' | 'hrrr';
  renderModel();
});
renderModel();
const ncLead = $<HTMLInputElement>('nc-lead');
ncLead.addEventListener('input', () => ($('nc-lead-out').textContent = `${ncLead.value} min`));
const hrrrHours = $<HTMLInputElement>('hrrr-hours');
hrrrHours.addEventListener('input', () => ($('hrrr-hours-out').textContent = `${hrrrHours.value} h`));
$<HTMLInputElement>('nc-vectors').addEventListener('change', () => drawVectors());

$('fc-run').addEventListener('click', () => {
  if (state.none) toast('Choose a product first');
  else if (modelNow() === 'nowcast') void runNowcast(false);
  else void runHrrr();
});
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
  clearTimeout(hrrrTimer);
  setProgress(null);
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
  // the newest scans may still be coming in
  const gen = state.generation;
  if (!silent && state.obs.slice(-4).some((f) => f.status === 'pending')) setForecastState('Loading scans', true);
  await waitFor(() => gen !== state.generation || state.obs.slice(-4).every((f) => f.status !== 'pending'), 15000);
  if (nowcastBusy || gen !== state.generation) return;
  const usable = state.obs.filter((f) => f.status === 'ok' && products.get(f.key)?.kind === 'radial').slice(-4);
  if (usable.length < 2) {
    if (!silent) {
      toast('A nowcast needs at least two scans: try a longer time window');
      setForecastState(state.forecastKind ? 'On' : 'Off', !!state.forecastKind);
    }
    return;
  }
  const prods = usable.map((f) => products.get(f.key)!) as Extract<L3Product, { kind: 'radial' }>[];
  const last = prods[prods.length - 1];
  const minDbz = (last.thr[0] > 32767 ? last.thr[0] - 65536 : last.thr[0]) / 10;
  const incDbz = last.thr[1] / 10;
  if (last.code !== 153 && last.code !== 94 && last.code !== 32) {
    toast('Nowcast needs a digital reflectivity product (N0B, N0Q or DHR)');
    setForecastState('Off', false);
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

/** how much of the forecast has come in */
let hrrrTimer = 0;
function trackHrrr() {
  clearTimeout(hrrrTimer);
  if (state.forecastKind !== 'hrrr') return setProgress(null);
  const total = hrrrFrames.getFrames().length, n = hrrrFrames.loadedCount;
  if (n >= total) {
    setProgress(null);
    setForecastState(`+${hrrrHours.value} h`, true);
    return;
  }
  setProgress(n / total);
  setForecastState(`Loading ${n}/${total}`, true);
  hrrrTimer = window.setTimeout(trackHrrr, 300);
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
    if (!frames.length) throw new Error('the latest run is out of date');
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
    pause();
    showIndex(state.obs.length);
    hrrrFrames.preloadAll();
    trackHrrr();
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
  applyDbz();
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
const feed = initFeed($('pane-feed'), $('feed-dot'), () => map.getCenter().wrap());
const railHl = document.createElement('span');
railHl.className = 'rail-hl';
$('rail').prepend(railHl);
/** the white behind the open panel's button, which slides to it (from nowhere, it just appears there) */
function slideRail(jump = !railHl.classList.contains('on')) {
  const b = $('rail').querySelector<HTMLElement>('[data-pane].active');
  if (b) {
    if (jump) railHl.style.transition = 'none';
    railHl.style.translate = `${b.offsetLeft}px ${b.offsetTop}px`;
    railHl.style.width = `${b.offsetWidth}px`;
    railHl.style.height = `${b.offsetHeight}px`;
    if (jump) {
      void railHl.offsetWidth;
      railHl.style.transition = '';
    }
  }
  railHl.classList.toggle('on', !!b);
}
new ResizeObserver(() => slideRail(true)).observe($('rail'));

function setPane(name: string | null, swap = 0) {
  const prev = openPane;
  openPane = name;
  // the panels inside slide in, one after another, when a pane opens or changes
  if (name && name !== prev) {
    const pane = document.getElementById(`pane-${name}`);
    if (pane && swap) {
      pane.style.setProperty('--dy', `${swap * 14}px`);
      pane.classList.remove('enter');
      replay(pane, 'swap', 250);
    } else if (pane) replay(pane, 'enter', 600);
  }
  for (const b of $('rail').querySelectorAll<HTMLElement>('[data-pane]')) b.classList.toggle('active', b.dataset.pane === name);
  for (const pane of $('flyout').querySelectorAll<HTMLElement>('.pane')) {
    // (closing, it stays to fade away, cutting short its way in)
    if (name || !prev) pane.classList.toggle('hidden', pane.id !== `pane-${name}`);
    else pane.classList.remove('enter', 'swap');
  }
  $('flyout').classList.toggle('closed', !name);
  slideRail();
  feed.shown(name === 'feed');
}
{
  const tabs = [...$('rail').querySelectorAll<HTMLElement>('[data-pane]')];
  let timer = 0;
  /** when hovering last changed the panel */
  let hovered = -Infinity;
  const press = (e: Event) => {
    clearTimeout(timer);
    const name = (e.target as HTMLElement).closest<HTMLElement>('[data-pane]')?.dataset.pane;
    if (!name) return;
    // (a press already on its way when hovering opened the panel means "this one", not "close it")
    if (openPane === name && performance.now() - hovered < 220) return;
    setPane(openPane === name ? null : name);
  };
  // the mouse acts as it goes down; touch and the keyboard on their click
  $('rail').addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button === 0) press(e);
  });
  $('rail').addEventListener('click', (e) => {
    if ((e as PointerEvent).pointerType !== 'mouse' || !e.detail) press(e);
  });
  // with a panel open, moving along the rail opens the others, as in the menu strip
  let x = 0, y = 0;
  $('rail').addEventListener('pointermove', (e) => {
    const dx = e.clientX - x, dy = Math.abs(e.clientY - y);
    x = e.clientX;
    y = e.clientY;
    const to = tabs.findIndex((t) => t.contains(e.target as Node));
    if (e.pointerType !== 'mouse' || e.buttons || !openPane || to < 0 || tabs[to].dataset.pane === openPane) return clearTimeout(timer);
    const go = () => {
      if (!openPane) return;
      const from = tabs.findIndex((t) => t.dataset.pane === openPane);
      hovered = performance.now();
      setPane(tabs[to].dataset.pane!, Math.sign(to - from));
    };
    // heading right, it may only be cutting across to the panel: wait and see
    clearTimeout(timer);
    if (dx > dy * 0.5) timer = window.setTimeout(go, 90);
    else go();
  });
  $('rail').addEventListener('pointerleave', () => clearTimeout(timer));
}
setPane(openPane);
const streams = initStreams($('streams'));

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

/** the tilts in the 3D volume last shown */
let volTilts: { vcp: number; tilts: number[] } | null = null;
function updateLiveChip() {
  $('dock-label').textContent = state.none
    ? 'No product'
    : (state.archiveEnd !== null ? 'Archive' : radar.sweeping ? 'Live · sweeping' : state.mode === 'site' ? 'Live' : 'Live · national') +
    (volumeLayer.visible ? ' · 3D volume' : '');
  $('fc-dot').classList.toggle('hidden', !state.forecastKind);
  $('timeline').classList.toggle('archive', state.archiveEnd !== null);
}

const scanCard = new ScanCard($('scan-card'), radar);
function updateStats() {
  const marks = allFrames();
  const f = marks[state.index];
  // (a nowcast is made from the latest scan)
  const p = f ? products.get(f.kind === 'nowcast' ? (state.obs.at(-1)?.key ?? '') : f.key) : undefined;
  const live = state.archiveEnd === null ? state.obs.at(-1) : undefined;
  // (the middle one of the last few gaps: a missed scan doesn't stretch it)
  const gaps = state.obs.slice(-8).map((o, i, a) => (i ? o.time - a[i - 1].time : 0)).slice(1).sort((x, y) => x - y);
  scanCard.paused = exporting;
  scanCard.fps = document.documentElement.classList.contains('gfx-perf') ? 10 : 30;
  scanCard.update({
    time: f && !state.none ? f.time : null,
    marks,
    index: state.index,
    site: state.mode === 'site' && f?.kind !== 'hrrr',
    source: f?.kind === 'hrrr' ? 'HRRR' : f?.kind === 'nowcast' ? 'Nowcast' : 'NWS',
    ahead: f?.kind === 'nowcast' && live ? Math.round((f.time - live.time) / 60000) : null,
    vcp: p?.vcp ?? 0,
    mode: p?.opMode ?? 0,
    elev: p?.kind === 'radial' ? p.elevAngle : 0,
    tilts: volumeLayer.visible && volTilts && volTilts.vcp === p?.vcp ? volTilts.tilts : null,
    latest: live?.time ?? null,
    every: gaps[gaps.length >> 1] ?? 0,
  });
}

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
  // (Google's cities come with their own ground)
  const flat = state.basemap === 'photo';
  if (flat) {
    if (map.getTerrain()) map.setTerrain(null);
    if (animate) map.easeTo({ pitch: on ? 60 : 0, duration: 1200 });
  } else if (on) {
    if (!map.getSource('dem')) map.addSource('dem', demSource(512));
    if (!map.getSource('dem-shade')) map.addSource('dem-shade', demSource());
    if (!map.getLayer('hillshade')) {
      const firstLine = map.getStyle().layers.find((l) => l.type === 'line' || l.type === 'symbol' || l.id === 'labels')?.id;
      const [amount, shadow, highlight, accent] = (
        {
          satellite: [0.45, '#000000', '#4a4a50', '#0c0c0e'],
          gray: [0.4, '#2b2d30', '#888c91', '#44474b'],
          dark: [0.45, '#000000', '#4a4a50', '#0c0c0e'],
          light: [0.3, '#8a8f99', '#ffffff', '#b0b4bc'],
        } as const
      )[state.basemap as Exclude<Basemap, 'photo'>];
      map.addLayer(
        {
          id: 'hillshade',
          type: 'hillshade',
          source: 'dem-shade',
          paint: {
            'hillshade-exaggeration': amount,
            'hillshade-shadow-color': shadow,
            'hillshade-highlight-color': highlight,
            'hillshade-accent-color': accent,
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
  radar.zmode = on && !flat ? (volumeLayer.visible || state.radarZ === 'ground' ? 2 : 1) : 0;
  radar.exaggeration = on && !flat ? state.exag : 1;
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
    if (!l?.source || id === 'plants-credit') continue; // (that one's empty on purpose)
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
vol.th.mix = state.cloudBase;

function setVolStatus(text: string) {
  $('vol-status').textContent = text;
  showStorms();
}

/** Clouds: what supercells the scan has, in a line that flies to each in turn. */
let stormAt = -1;
function showStorms() {
  const looked = player?.storms, cells = looked?.cells ?? [];
  const down = cells.filter((c) => c.torn === 1), seen = down.filter((c) => c.seen).length, torn = down.length;
  const fading = cells.filter((c) => c.torn > 0 && c.torn < 1).length, tight = cells.filter((c) => c.tight && !c.torn).length;
  const kinds = [...new Set(down.map((c) => shapeOf(c.size)))].join(', ');
  const n = (k: number, one: string) => (k ? `${k} ${one}${k > 1 ? 's' : ''}` : '');
  const text = [torn ? `${[n(seen, 'NWS-observed tornado').replace(/tornados$/, 'tornadoes'), n(torn - seen, 'tornado signature')].filter(Boolean).join(' · ')} (likely ${kinds})` : '', fading ? `${fading} weakening or lifted` : '', n(tight, 'tight couplet'), n(cells.length - torn - fading - tight, 'other supercell')].filter(Boolean).join(' · ').replace(/^(\d+) other /, '$1 ');
  const b = $<HTMLButtonElement>('vol-storm-go');
  b.classList.toggle('hidden', !looked);
  b.disabled = !cells.length;
  b.classList.toggle('torn', torn + fading > 0);
  const said = text || 'No supercells found in this scan';
  if (b.textContent !== said) (b.textContent = said), (stormAt = -1);
  const chip = $('storm-chip');
  chip.classList.toggle('hidden', !(torn + fading));
  chip.textContent = torn > 1 ? `${torn} tornadoes · view` : torn ? 'Tornado · view' : 'Weakening tornado · view';
}

const player: VolumePlayer = new VolumePlayer(volumeLayer, level2, prepClient, {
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
  observed: observedTornadoes,
  shown(v) {
    volTilts = v;
    updateStats();
    $('vol-meta').textContent = `VCP ${v.vcp} · ${v.tilts[0].toFixed(1)}–${v.tilts[v.tilts.length - 1].toFixed(1)}°`;
    updateSection();
  },
});
if (import.meta.env.DEV) Object.assign(window, { __player: player });

function volStyle(): VolumeStyle {
  const f = FIELDS[vol.field];
  // the reflectivity range narrows what the volume shows, whatever its own threshold is
  const [lo, hi] = limits(state.dbz);
  const th = f.mix ? FIELDS.ref.th.def : vol.field === 'ref' ? Math.max(vol.th.ref, lo) : vol.th[vol.field];
  return {
    lut: volumeLut(f, th, vol.field === 'ref' ? hi : undefined),
    maskLut: f.maskDbz !== null ? maskLut(Math.max(f.maskDbz, lo)) : null,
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
  if (!state.site || exporting) return;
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
  if (!vol.on || exporting) return;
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
  updateStats();
  map.triggerRepaint();
  writeHash();
}

function showVolTh() {
  const f = FIELDS[vol.field];
  const text = (f.thFmt ?? f.fmt)(vol.th[vol.field]);
  $('vol-th-out').textContent = $('vol-base-out').textContent = text;
  $('vol-th').setAttribute('aria-valuetext', text);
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
  showVolTh();
  st.classList.toggle('hidden', !!f.mix);
  $('vol-th-slide').classList.toggle('hidden', !f.mix);
  // the mix has its own look: surface/cloud styles don't apply
  $('vol-mode-row').classList.toggle('hidden', !!f.mix);
  $('vol-shadows-row').classList.toggle('hidden', !f.mix);
  $('vol-storms').classList.toggle('hidden', !f.mix);
  showStorms();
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
/**
 * The clearest way to look at a tornado (degrees from north): least rain between it and the
 * camera, `far` km off, then least behind it, so it stands against the light.
 */
function clearView(c: { x: number; y: number }, far: number): number {
  const src = volumeLayer.slots[0]?.src;
  if (src?.kind !== 'cart') return 0;
  const { rgba, n, nz, rKm, dz, antKm } = src;
  const thick = (x: number, y: number, h: number) => {
    const i = Math.floor(((x + rKm) / (2 * rKm)) * n), j = Math.floor(((y + rKm) / (2 * rKm)) * n), k = Math.min(nz - 1, Math.floor((antKm + h) / dz));
    return i < 0 || j < 0 || i >= n || j >= n ? 0 : rgba[((k * n + j) * n + i) * 4] / 255;
  };
  let best = 0, least = Infinity;
  for (let b = 0; b < 360; b += 10) {
    const a = (b * Math.PI) / 180, sx = Math.sin(a), sy = Math.cos(a);
    let near = 0, behind = 0;
    for (const h of [0.3, 0.8]) {
      for (let s = 2; s <= far; s += 0.5) near += thick(c.x - sx * s, c.y - sy * s, h);
      for (let s = 3; s <= 28; s += 1) behind += thick(c.x + sx * s, c.y + sy * s, h);
    }
    const cost = near + behind * 0.3;
    if (cost < least - 0.01) (least = cost), (best = b);
  }
  return best;
}
$('storm-chip').addEventListener('click', () => {
  stormAt = -1; // (the worst comes first)
  press('vol-storm-go');
});
let stormTrip = 0;
$('vol-storm-go').addEventListener('click', () => {
  const s = player.storms, now = volumeLayer.storms;
  if (!s || !now.length) return;
  const c = now[(stormAt = (stormAt + 1) % now.length)]; // (the worst comes first)
  const o = maplibregl.MercatorCoordinate.fromLngLat([s.lon, s.lat]), k = o.meterInMercatorCoordinateUnits() * 1000;
  const placeOf = (q: { x: number; y: number }) => new maplibregl.MercatorCoordinate(o.x + q.x * k, o.y - q.y * k).toLngLat();
  const center = placeOf(c);
  // a tornado: from under the cloud base; any other supercell: from above the cloud tops
  const near = c.torn > 0.5, km = near ? 8 : 85;
  const pitch = near ? Math.max(72, Math.min(83, (Math.acos((vol.th.mix * volumeLayer.exaggeration * 0.5) / km) * 180) / Math.PI)) : 68;
  const px = map.getCanvas().clientHeight / 2 / Math.tan((map.getVerticalFieldOfView() * Math.PI) / 360);
  const zoom = Math.log2((px / km) * 40075 * Math.cos((center.lat * Math.PI) / 180) / 512);
  // (other supercells: looking north, most storms rain on their far side)
  map.flyTo({ center, zoom, pitch, bearing: near ? clearView(c, km) : 0, duration: 2500 });
  // It may still be gliding to where its scan has it (up to ten km): go along, until it's
  // there or the map is moved by hand
  const trip = ++stormTrip;
  let at = { x: c.x, y: c.y }, left = 8;
  const follow = () => {
    if (trip !== stormTrip || !left-- || player.storms?.lat !== s.lat) return;
    const q = [...volumeLayer.storms].sort((a, b) => Math.hypot(a.x - at.x, a.y - at.y) - Math.hypot(b.x - at.x, b.y - at.y))[0];
    if (!q || Math.hypot(q.x - at.x, q.y - at.y) > 14) return;
    const moved = Math.hypot(q.x - at.x, q.y - at.y) > 0.25;
    at = { x: q.x, y: q.y };
    if (moved) map.easeTo({ center: placeOf(q), ...(near ? { bearing: clearView(q, km) } : {}), duration: 900 });
    setTimeout(follow, moved ? 950 : 500);
  };
  setTimeout(follow, 2550);
});
let baseTimer = 0;
$<HTMLInputElement>('vol-th').addEventListener('input', (e) => {
  vol.th[vol.field] = +(e.target as HTMLInputElement).value;
  showVolTh();
  player.style(volStyle());
  if (FIELDS[vol.field].mix) {
    state.cloudBase = vol.th.mix;
    saveSettings();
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
  volQuality = +b.dataset.v!;
  volumeLayer.quality = volQuality || volGfx.quality;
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

function sectionClick(e: maplibregl.MapMouseEvent) {
  if (!xs.drawing) return;
  e.preventDefault();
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
}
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
  xs.geom = drawSection($<HTMLCanvasElement>('xsec-canvas'), xs.result, f, limits(state.dbz));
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
    on: state.toggles.lightning && !exporting,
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
  if (exporting) return;
  const f = allFrames()[state.index];
  const t = isLiveView() || !f ? Math.floor(Date.now() / LIVE_SUN_STEP) * LIVE_SUN_STEP : f.kind === 'obs' ? f.time : volTargetTime();
  if (t !== night.time) map.triggerRepaint();
  ocean.time = night.time = t;
  clouds.realSun = state.toggles.daynight && natural();
  clouds.sky = natural();
  if (map.isStyleLoaded() || map.getStyle()) {
    try {
      applySky(false);
    } catch {
      /* style not ready */
    }
  }
  clouds.stormClouds = vol.on && vol.field === 'mix' && volumeLayer.visible;
  // (its waves' shape, for the storms' reflections)
  const mirror = light.active || (volGfx.bounce && clouds.stormClouds);
  if (mirror !== ocean.mirror) ocean.mirror = mirror;
  light.wantWater = volGfx.bounce && clouds.stormClouds;
  player.setDetail(volGfx.bounce);
  volumeLayer.vivid = state.basemap === 'photo';
  const radarOn = radarInView();
  if (radarOn !== clouds.radar) {
    clouds.radar = plants.radar = radarOn;
    renderToggles();
  }
  const cloudStatus = clouds.data.status;
  clouds.update(t, isLiveView() || !f);
  if (clouds.data.status !== cloudStatus) renderToggles();
  updateAtmosphereSun();
  updateBuildings();
}, 250);

// ---------------------------------------------------------------------------
// The timeline as a video or GIF (src/export, src/ui/renderDialog.ts): what the renderer
// asks of the app. While it runs the map shows only the scene, at full quality, and moves
// only when told to.

let putBack: (() => void) | null = null;
const warningHistory = new WarningHistory(map);
const ZONED_FMT = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
const LONG_DATE_FMT = new Intl.DateTimeFormat([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

/** the legend strip's contents (renderLegendInner) as data, for the exports to draw */
let nwsLegend: { layer: string; image: ImageBitmap | null } | null = null;
function stampLegend(): StampLegend | null {
  const f = allFrames()[state.index];
  if (state.none || !f) return null;
  const [lo, hi] = limits(state.dbz);
  const strip = (ticks: number[], pos: (v: number) => number, units: string, cut: boolean): Pick<StampLegend, 'ticks' | 'units' | 'cuts'> => {
    const at = (v: number) => Math.max(0, Math.min(1, pos(v)));
    return { ticks: ticks.map((t) => [pos(t), String(t)]), units, cuts: cut ? [...(Number.isFinite(lo) ? [[0, at(lo)] as [number, number]] : []), ...(Number.isFinite(hi) ? [[at(hi), 1] as [number, number]] : [])] : [] };
  };
  const nws = f.kind === 'hrrr' ? 'conus_bref_qcd' : state.mode === 'mosaic' && f.kind !== 'nowcast' && !state.archiveEnd ? MOSAICS.find((x) => x.id === state.mosaic)!.layer : null;
  if (nws === 'conus_pcpn_typ') return { kinds: PTYPES, ticks: [], units: '', cuts: [] };
  if (nws) {
    if (nwsLegend?.layer !== nws) {
      const l: typeof nwsLegend = (nwsLegend = { layer: nws, image: null });
      void fetch(mosaicLegendUrl(nws))
        .then((r) => r.blob())
        .then(createImageBitmap)
        .then((i) => (l.image = i))
        .catch(() => {});
    }
    const image = nwsLegend.image;
    if (!image) return null;
    const picture = { image, rows: Math.floor(image.height / 3.4) };
    return /_neet_/.test(nws)
      ? { picture, ...strip([10, 20, 30, 40, 50, 60, 70], (v) => Math.min(v, 60) / 70 + Math.max(0, v - 60) / 140, 'kft', false) }
      : { picture, ...strip([-20, -10, 0, 10, 20, 30, 40, 50, 60, 70], (v) => (v * 5 + 126) / 500, 'dBZ', true) };
  }
  const key = state.mode === 'mosaic' ? 'reflectivity' : PRODUCT_BY_ID.get(state.product)?.scale;
  const scale = key ? SCALES[key] : undefined;
  if (!scale) return null;
  if (scale.categories) return { kinds: scale.categories, ticks: [], units: '', cuts: [] };
  const n = scale.stops.length - 1;
  return { stops: scale.stops.map(([, c], i) => [i / n, c]), ...strip(scale.ticks, (v) => legendPos(scale, v), scale.units, key === 'reflectivity') };
}

// Their logos go in the videos too, with the credits the map shows
const logoOf = (src: string, width: number, height: number) => ({ image: Object.assign(new Image(), { src }), width, height });
const LOGOS = { google: logoOf('./google-maps-logo.svg', 105, 22), mapbox: logoOf('./mapbox-logo.svg', 88, 23) };

const renderHost: RenderHost = {
  map,
  volume: volumeLayer,
  player,
  volumeOn: () => vol.on,
  frames: () =>
    (vol.on ? state.obs : allFrames())
      .map((f, index) => ({ index, time: f.time, ready: f.status === 'ok' && (!vol.on || vol.list.length > 0), bad: f.status === 'err' }))
      .filter((f) => !f.bad),
  begin(labels) {
    putBack?.();
    pause();
    closeMenu();
    exporting = scanCard.paused = true;
    const index = state.index;
    // every overlay of ours is a GeoJSON layer; the names and borders are the basemap's
    const hidden: string[] = [];
    for (const l of map.getStyle().layers) {
      const ours = 'source' in l && typeof l.source === 'string' && l.source !== WARNING_SOURCE && map.getSource(l.source)?.type === 'geojson';
      const marks = l.type === 'symbol' || (l.type === 'line' && /boundary|admin/i.test(l.id));
      if ((ours || (marks && !labels)) && map.getLayoutProperty(l.id, 'visibility') !== 'none') hidden.push(l.id);
    }
    for (const id of hidden) map.setLayoutProperty(id, 'visibility', 'none');
    traffic.hidden = true;
    volumeLayer.setLightning([], null);
    const clip = xs.a && xs.b ? ([xs.a, xs.b] as [[number, number], [number, number]]) : null;
    volumeLayer.setClip(null);
    updateSweep();
    // full resolution, whatever the frame rate
    ocean.adaptive = false;
    volumeLayer.budget = 0;
    ocean.scale = ocean.maxScale = ocean.stillScale = 1;
    buildings.maxScale = buildings.minScale = 1;
    light.exporting = true;
    clouds.scale = 1;
    clouds.steps = 72;
    clouds.lite = false;
    putBack = () => {
      putBack = null;
      for (const id of hidden) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'visible');
      traffic.hidden = false;
      ocean.adaptive = true;
      ocean.clock = null;
      volumeLayer.setClip(clip);
      exporting = false;
      applyGfx();
      showIndex(index);
      map.triggerRepaint();
    };
  },
  end: () => putBack?.(),
  show(index, time, clock) {
    showIndex(index);
    ocean.time = night.time = buildings.time = light.time = time;
    ocean.clock = clock;
    warningHistory.show(time);
    clouds.update(time, false);
    applySky(false);
    updateAtmosphereSun();
  },
  loaded() {
    if (!mosaicFrames.ready || !hrrrFrames.ready || !radar.ready || !buildings.ready || !light.settled || !ocean.ready) return false;
    if (warningHistory.on && !map.isSourceLoaded(WARNING_SOURCE)) return false;
    for (const [id, src] of Object.entries(map.getStyle().sources))
      if (/^(raster|vector)/.test(src.type) && !/^(mosaic|hrrr)-/.test(id) && !sourceLoaded(id)) return false;
    return true;
  },
  stamp(time, want) {
    const f = allFrames()[state.index];
    const site = state.mode === 'site' ? state.site : null;
    const m = MOSAICS.find((x) => x.id === state.mosaic);
    const what = f?.kind === 'hrrr' ? 'Forecast reflectivity' : vol.on ? `3D ${FIELDS[vol.field].label}` : site ? (PRODUCT_BY_ID.get(state.product)?.name ?? '') : state.archiveEnd ? 'Composite reflectivity' : (m?.name ?? '');
    return {
      time: want.time ? { clock: ZONED_FMT.format(time), date: `${LONG_DATE_FMT.format(time)} · ${new Date(time).toISOString().slice(11, 16)}Z`, tag: f?.kind === 'nowcast' ? 'Nowcast' : f?.kind === 'hrrr' ? 'HRRR forecast' : undefined } : undefined,
      place: want.place ? { name: site ? `${site.name}` : 'United States', what: site ? `${site.id} · ${what}` : what } : undefined,
      legend: want.legend ? stampLegend() : null,
      warnings: warningHistory.kinds(),
    };
  },
  google: () => state.basemap === 'photo',
  credits() {
    const google = state.basemap === 'photo';
    const map = document.querySelector('.maplibregl-ctrl-attrib-inner')?.textContent?.replace(/\s*Improve this map\s*/g, ' ').trim();
    return {
      logo: google ? LOGOS.google : fromMapbox && state.basemap === 'satellite' ? LOGOS.mapbox : undefined,
      text: [google ? googleCredits : '', map].filter(Boolean).join(' | '),
    };
  },
  async warnings(on) {
    if (!on) return warningHistory.remove();
    const f = allFrames();
    await warningHistory.load(f[0].time, f[f.length - 1].time, 'nws-alerts-fill-0');
    warningHistory.show(f[state.index]?.time ?? f[0].time);
  },
  density: () => vol.density,
  mirror: (on) => void (ocean.mirror = on || light.active || (volGfx.bounce && vol.on && vol.field === 'mix')),
  water: volumeLayer.water,
  baseKm: () => vol.th.mix,
};

// Google allows no videos of its map bar short adverts, and none as a feature for an app's
// users: promo clips are only for the desktop app and this computer, not the website.
const canPromo = location.protocol === 'app:' || /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
function renderOnSatellite() {
  map.once('style.load', () => setTimeout(renderVideo, 300));
  pickBasemap('satellite');
}
async function renderVideo() {
  if (state.basemap === 'photo' && !canPromo) {
    toast("Google's map can't be in videos: this one will use Satellite");
    return renderOnSatellite();
  }
  if (state.none || allFrames().length < 2) return toast('Pick a product with a few frames on the timeline first');
  try {
    await Promise.all(Object.values(LOGOS).map((l) => l.image.decode()));
  } catch {
    return toast("Couldn't load the map's logos, which have to be in the video");
  }
  const cloudsOn = vol.on && vol.field === 'mix';
  // ray tracing: the clouds product, on a graphics card that's up to it
  const gl = map.getCanvas().getContext('webgl2')!;
  const memory = (navigator as { deviceMemory?: number }).deviceMemory ?? 8;
  const card = gpu.replace(/^ANGLE \([^,]*, |( Direct3D.*| \(0x.*|, Unspecified.*|, OpenGL.*)$/g, '').replace(/^ANGLE Metal Renderer: /, '');
  const rayTracing = !cloudsOn ? null : isHighEnd(gpu) && memory >= 8 && canTrace(gl) ? '' : `Needs a high-end graphics card (this one: ${card || 'unknown'})`;
  const f = allFrames()[state.index] ?? allFrames()[0];
  const what = state.mode === 'site' && state.site ? `${state.site.id} ${vol.on ? FIELDS[vol.field].label.toLowerCase() : state.product}` : 'National radar';
  openRenderDialog(renderHost, {
    name: `WXER ${what} ${new Date(f.time).toISOString().slice(0, 16).replace('T', ' ').replace(':', '')}Z`,
    clouds: cloudsOn,
    volume: vol.on,
    time: f.time,
    rayTracing,
    promo: state.basemap === 'photo' ? renderOnSatellite : null,
  });
}
$('btn-render').addEventListener('click', () => {
  openOpts(false);
  renderVideo();
});

// ---------------------------------------------------------------------------
// The menu strip in the desktop app's title bar (src/ui/menuBar.ts): everything the app
// does, by name. The items work the panels' own controls, so both always agree.

const press = (id: string) => $(id).click();
$('help-version').textContent = `Version ${__VERSION__}`;
/** the choices of a segmented control or list of buttons on a panel */
const segItems = (id: string, names?: Record<string, string>): BarEntry[] =>
  [...$(id).querySelectorAll<HTMLButtonElement>('button[data-v]')].map((b) => ({
    label: names?.[b.dataset.v!] ?? b.textContent!.trim(),
    on: b.classList.contains('active'),
    disabled: b.disabled,
    action: () => b.click(),
  }));
const checkItem = (id: string, label: string, extra: { disabled?: boolean; key?: string } = {}): BarEntry => ({ label, on: $<HTMLInputElement>(id).checked, action: () => press(id), ...extra });
const selectItems = (id: string): BarEntry[] => {
  const s = $<HTMLSelectElement>(id);
  return [...s.options].map((o) => ({
    label: o.text,
    on: o.value === s.value,
    action: () => {
      s.value = o.value;
      s.dispatchEvent(new Event('change'));
    },
  }));
};
/** values of one of the panels' sliders */
const rangeItems = (id: string, values: number[], fmt: (v: number) => string): BarEntry[] => {
  const el = $<HTMLInputElement>(id);
  return values.map((v) => ({
    label: fmt(v),
    on: Math.abs(+el.value - v) < 1e-6,
    action: () => {
      el.value = String(v);
      el.dispatchEvent(new Event('input'));
      el.dispatchEvent(new Event('change'));
    },
  }));
};
const layerItem = (key: keyof typeof state.toggles, label: string): BarEntry => ({
  label,
  on: state.toggles[key],
  action: () => document.querySelector<HTMLElement>(`#layer-tools [data-k="${key}"], #toggles [data-k="${key}"]`)?.click(),
});
const paneItem = (name: string, label: string): BarEntry => ({ label, on: openPane === name, action: () => setPane(openPane === name ? null : name) });
const here = () => map.getCenter().wrap();
const seq = (a: number, b: number, step: number) => Array.from({ length: Math.round((b - a) / step) + 1 }, (_, i) => +(a + i * step).toFixed(2));

/** the products to pick from, as the products panel lists them */
function productItems(): BarEntry[] {
  if (state.mode === 'mosaic')
    return MOSAICS.map((m) => ({
      label: m.name,
      on: !state.none && state.mosaic === m.id,
      key: mosaicKey(m.id) && `⇧${mosaicKey(m.id)}`,
      disabled: !!state.archiveEnd && m.id !== 'bref',
      action: () => document.querySelector<HTMLElement>(`#mosaic-products [data-m="${m.id}"]`)?.click(),
    }));
  if (!state.site) return [{ label: 'Pick a radar first', disabled: true }];
  const avail = (id: string) => !state.available.size || state.available.has(id);
  return GROUP_ORDER.map((g) => {
    const list = FAMILIES.filter((f) => f.group === g).flatMap((f) => f.ids.filter((i) => avail(i.id)).map((i) => ({ f, i })));
    return {
      label: g,
      disabled: !list.length,
      sub: () =>
        list.map(({ f, i }) => ({
          label: `${f.name}${i.tilt ? ` · ${i.tilt}` : ''}`,
          on: !state.none && state.product === i.id,
          key: i.id === f.ids[0].id && keyFor(f.ids) ? `⇧${keyFor(f.ids)}` : undefined,
          action: () => selectProduct(i.id),
        })),
    };
  });
}

setMenus([
  {
    label: 'File',
    items: () => [
      { label: 'Render Timeline…', disabled: state.none || allFrames().length < 2, action: renderVideo },
      'sep',
      { label: 'Copy Link to This View', action: () => copyText(location.href, 'Link copied') },
      { label: 'Copy Coordinates', action: () => copyText(`${here().lat.toFixed(5)}, ${here().lng.toFixed(5)}`, 'Coordinates copied') },
      'sep',
      { label: isMac ? 'Close Window' : 'Exit', action: windowActions?.close },
    ],
  },
  {
    label: 'View',
    items: () => [
      { label: 'Zoom In', action: () => map.zoomIn() },
      { label: 'Zoom Out', action: () => map.zoomOut() },
      { label: 'Fit View', action: () => press('tool-fit') },
      'sep',
      { label: '3D Terrain', key: '3', on: state.terrain3d, action: () => set3D(!state.terrain3d) },
      { label: 'Terrain Exaggeration', disabled: !state.terrain3d, sub: () => rangeItems('t3d-exag', seq(1, 4, 0.5), (v) => `${v}×`) },
      { label: 'Radar Height', disabled: !state.terrain3d, sub: () => segItems('t3d-z', { beam: 'True Beam Height', ground: 'On the Ground' }) },
      'sep',
      { label: 'Basemap', sub: () => segItems('basemap-seg') },
      ...(photo ? [{ label: 'Photoreal City', sub: () => CITIES.map(([label, lng, lat, bearing]) => ({ label, action: () => toPhotoreal({ lng, lat, bearing }) })) }] : []),
      { label: 'Graphics', sub: () => segItems('gfx-seg', { balanced: 'Balanced', perf: 'Performance' }) },
      'sep',
      {
        label: 'Panels',
        sub: () => [
          paneItem('products', 'Products'),
          paneItem('layers', 'Layers & Warnings'),
          paneItem('forecast', 'Forecast Models'),
          paneItem('volume', '3D Volume'),
          paneItem('feed', 'NWS Posts'),
          paneItem('help', 'Shortcuts'),
        ],
      },
      { label: 'Hide Panels', key: 'H', on: document.body.classList.contains('clean'), action: toggleClean },
      { label: 'Value Under the Cursor', key: 'I', on: probeOn, action: () => setProbe(!probeOn) },
      'sep',
      { label: 'Minimize', action: windowActions?.minimize },
      { label: 'Full Screen', key: isMac ? '⌃⌘F' : 'F11', action: windowActions?.fullscreen },
    ],
  },
  {
    label: 'Radar',
    items: () => [
      { label: 'National Mosaic', on: !state.none && state.mode === 'mosaic', action: () => setMode('mosaic') },
      { label: 'Single Site', on: !state.none && state.mode === 'site', action: () => setMode('site') },
      'sep',
      { label: 'Find a Radar…', key: '/', action: () => searchInput.focus() },
      { label: 'Nearest Radar to Me', action: () => press('btn-nearest') },
      {
        label: 'Nearest Radar to Map Center',
        action: () => selectSite(nearestSite(here().lng, here().lat), true),
      },
      'sep',
      { label: 'Product', sub: productItems },
      { label: 'Previous Tilt or Product', key: '[', disabled: state.none, action: () => stepProduct(-1) },
      { label: 'Next Tilt or Product', key: ']', disabled: state.none, action: () => stepProduct(1) },
      { label: 'Tilt', disabled: state.none || state.mode !== 'site' || !state.site, sub: () => TILT_CHARS.map((c, i) => ({ label: `Tilt ${i + 1}`, key: `⇧${i + 1}`, on: currentTilt() === c && !!PRODUCT_BY_ID.get(state.product)?.tilt, action: () => tiltKey(i) })) },
      { label: 'No Product', on: state.none, action: clearProducts },
      'sep',
      { label: 'Opacity', sub: () => rangeItems('opacity', [0.2, 0.4, 0.6, 0.8, 0.9, 1], (v) => `${Math.round(v * 100)}%`) },
      {
        label: 'Hide Reflectivity Below',
        sub: () => [DBZ_MIN, 5, 10, 15, 20, 30, 40, 50].map((v) => ({ label: v === DBZ_MIN ? 'Show All' : `${v} dBZ`, on: state.dbz[0] === v, action: () => setDbz([v, Math.max(v + 1, state.dbz[1])]) })),
      },
      {
        label: 'Hide Reflectivity Above',
        sub: () => [DBZ_MAX, 60, 50, 40, 30, 20].map((v) => ({ label: v === DBZ_MAX ? 'Show All' : `${v} dBZ`, on: state.dbz[1] === v, action: () => setDbz([Math.min(v - 1, state.dbz[0]), v]) })),
      },
    ],
  },
  {
    label: 'Layers',
    items: () => [
      layerItem('alerts', 'NWS Warnings'),
      layerItem('discussions', 'Mesoscale Discussions'),
      layerItem('outlook', 'SPC Outlooks'),
      {
        label: 'Outlook Shown',
        sub: () => {
          const o = state.outlook, shown = state.toggles.outlook;
          return [
            ...(['severe', 'fire'] as OutlookSeries[]).map((s) => ({ label: SERIES_LABEL[s], on: shown && o.series === s, action: () => setOutlook({ series: s }) })),
            'sep',
            ...daysFor(o.series).map((d) => ({ label: `Day ${d} · ${weekday(d)} ${monthDay(d)}`, on: shown && o.day === d, action: () => setOutlook({ day: d }) })),
            'sep',
            ...kindsFor(o.series, o.day).map((k) => ({ label: KIND_LABEL[k], on: shown && o.kind === k, action: () => setOutlook({ kind: k }) })),
          ];
        },
      },
      'sep',
      layerItem('lightning', 'Lightning'),
      layerItem('flights', 'Live Flights'),
      layerItem('trains', 'Amtrak Trains'),
      layerItem('sites', 'Radar Sites'),
      'sep',
      layerItem('clouds', 'Satellite Clouds'),
      layerItem('ocean', 'Water'),
      layerItem('buildings', '3D Buildings'),
      layerItem('plants', 'Trees & Plants'),
      layerItem('light', 'Traced Light'),
      layerItem('daynight', 'Day & Night'),
      'sep',
      ...(['sweep', 'underlay', 'rings'] as const).map((k) => ({ ...(layerItem(k, { sweep: 'Live Radar Sweep', underlay: 'National Mosaic Underlay', rings: 'Range Rings' }[k]) as object), disabled: state.mode !== 'site' }) as BarEntry),
    ],
  },
  {
    label: 'Volume',
    items: () => {
      const f = FIELDS[vol.field];
      return [
        { label: '3D Volume', key: 'V', on: vol.on, action: () => setVolumeOn(!vol.on, false) },
        'sep',
        ...Object.entries({ ref: 'Reflectivity', vel: 'Velocity', zdr: 'Differential Reflectivity', cc: 'Correlation Coefficient', mix: 'Clouds' }).map(([k, label]) => ({
          label,
          on: vol.field === k,
          action: () => {
            setVolField(k);
            if (!vol.on) setVolumeOn(true, false);
          },
        })),
        'sep',
        {
          label: f.mix ? 'Cloud Base' : 'Threshold',
          // (about a dozen of the slider's stops)
          sub: () => rangeItems('vol-th', seq(f.th.min, f.th.max, f.th.step * Math.max(1, Math.ceil((f.th.max - f.th.min) / f.th.step / 12))), (v) => (f.thFmt ?? f.fmt)(v)),
        },
        { label: 'Density', sub: () => rangeItems('vol-density', [0.25, 0.5, 0.75, 1, 1.5, 2, 3], (v) => `${v}×`) },
        { label: 'Vertical Scale', sub: () => rangeItems('vol-exag', seq(1, 8, 1), (v) => `${v}×`) },
        { label: 'Style', disabled: !!f.mix, sub: () => segItems('vol-mode') },
        { label: 'Quality', sub: () => segItems('vol-quality') },
        'sep',
        checkItem('vol-smooth', 'Smooth Motion'),
        checkItem('vol-shadows', 'Cloud Shadows', { disabled: !f.mix }),
        checkItem('vol-floor', '2D Scan Underneath'),
        'sep',
        { label: 'Draw Cross-Section', key: 'X', action: startSectionDraw },
        { label: 'Close Cross-Section', disabled: !xs.a, action: closeSection },
      ];
    },
  },
  {
    label: 'Timeline',
    items: () => {
      const none = state.none || !allFrames().length;
      const step = (i: () => number) => () => {
        pause();
        showIndex(i());
      };
      return [
        { label: state.playing ? 'Pause' : 'Play', key: 'Space', disabled: none, action: () => (state.playing ? pause() : play()) },
        { label: 'Previous Frame', key: '←', disabled: none, action: step(() => state.index - 1) },
        { label: 'Next Frame', key: '→', disabled: none, action: step(() => state.index + 1) },
        { label: 'First Frame', key: 'Home', disabled: none, action: step(() => 0) },
        { label: 'Latest Frame', key: 'End', disabled: none, action: step(() => state.obs.length - 1) },
        'sep',
        { label: 'History', sub: () => selectItems('tl-range') },
        { label: 'Speed', sub: () => selectItems('tl-speed') },
        'sep',
        { label: 'Live', on: state.archiveEnd === null, action: () => press('btn-live') },
        {
          label: 'Browse the Archive…',
          disabled: state.none,
          action: () => {
            openOpts(true);
            archiveInput.focus();
            try {
              archiveInput.showPicker();
            } catch {
              /* (focused is enough: it can be typed in) */
            }
          },
        },
        'sep',
        { label: 'Render as Video or GIF…', disabled: none, action: renderVideo },
      ];
    },
  },
  {
    label: 'Weather',
    items: () => [
      { label: 'NWS Forecast for Map Center', action: () => showForecast(here().lat, here().lng) },
      { label: 'Sounding for Map Center', action: () => showSounding(here().lat, here().lng) },
      {
        label: 'Read a Mesoscale Discussion',
        disabled: !discussions.active.length,
        sub: () => discussions.active.map((d) => ({ label: d.name, action: () => showDiscussion(d) })),
      },
      paneItem('feed', 'NWS Posts'),
      'sep',
      {
        label: 'Forecast Model',
        sub: () => [
          ...(['nowcast', 'hrrr'] as const).map((m) => ({ label: m === 'nowcast' ? 'Nowcast (0–2 h)' : 'HRRR (0–18 h)', on: modelNow() === m, disabled: m === 'nowcast' && !(state.mode === 'site' && state.site), action: () => document.querySelector<HTMLElement>(`#model-seg [data-v="${m}"]`)?.click() })),
          'sep',
          { label: 'Nowcast Lead Time', sub: () => rangeItems('nc-lead', seq(15, 120, 15), (v) => `${v} min`) },
          { label: 'HRRR Horizon', sub: () => rangeItems('hrrr-hours', [1, 2, 3, 6, 9, 12, 15, 18], (v) => `${v} h`) },
          checkItem('nc-trend', 'Growth and Decay'),
          checkItem('nc-vectors', 'Motion Vectors'),
        ],
      },
      { label: `Run ${modelNow() === 'nowcast' ? 'Nowcast' : 'HRRR'}`, disabled: state.none, action: () => press('fc-run') },
      { label: 'Clear Forecast', disabled: !state.forecastKind, action: () => press('fc-clear') },
      'sep',
      { label: 'Jump to Nearest Train', action: () => jumpToTrain(here().lng, here().lat) },
      { label: 'Jump to Nearest Aircraft', action: () => jumpToPlane(here().lng, here().lat) },
      'sep',
      ...(streams.now().length ? streams.now().map((s) => ({ label: s.name, on: s.on, action: s.toggle })) : [{ label: 'No Streamers Are Live', disabled: true }]),
    ],
  },
  { label: 'Help', items: () => [{ label: 'Keyboard Shortcuts', action: () => setPane('help') }] },
]);
