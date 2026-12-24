// Remote raster sources: NWS national mosaics (WMS with time dimension),
// IEM archived composites, and HRRR model forecasts.

import type { RasterFrame } from './rasterFrames.ts';

export interface MosaicProduct {
  id: string;
  layer: string;
  name: string;
  legend: string; // key into SCALES
}

export const MOSAICS: MosaicProduct[] = [
  { id: 'bref', layer: 'conus_bref_qcd', name: 'Base Reflectivity', legend: 'reflectivity' },
  { id: 'cref', layer: 'conus_cref_qcd', name: 'Composite Reflectivity', legend: 'reflectivity' },
  { id: 'neet', layer: 'conus_neet_v18', name: 'Echo Tops', legend: 'tops' },
  { id: 'ptype', layer: 'conus_pcpn_typ', name: 'Precipitation Type', legend: 'ptype' },
];

const WMS = 'https://opengeo.ncep.noaa.gov/geoserver/conus';

export function mosaicLegendUrl(layer: string): string {
  return `${WMS}/${layer}/ows?service=WMS&request=GetLegendGraphic&format=image/png&layer=${layer}&version=1.3.0`;
}

export async function mosaicTimes(layer: string, signal?: AbortSignal): Promise<number[]> {
  const res = await fetch(`${WMS}/${layer}/ows?service=WMS&version=1.3.0&request=GetCapabilities`, { signal });
  const xml = await res.text();
  const idx = xml.indexOf(`<Name>${layer}</Name>`);
  const sub = idx >= 0 ? xml.slice(idx) : xml;
  const m = sub.match(/<Dimension[^>]*name="time"[^>]*>([^<]+)<\/Dimension>/);
  if (!m) return [];
  return m[1]
    .split(',')
    .map((s) => Date.parse(s.trim()))
    .filter((t) => !Number.isNaN(t))
    .sort((a, b) => a - b);
}

export function mosaicFrame(layer: string, time: number): RasterFrame {
  const iso = new Date(time).toISOString().replace('.000Z', 'Z');
  const tiles =
    `${WMS}/${layer}/ows?service=WMS&version=1.3.0&request=GetMap&layers=${layer}&styles=` +
    `&format=image/png&transparent=true&crs=EPSG:3857&width=512&height=512&bbox={bbox-epsg-3857}&time=${iso}`;
  return { time, tiles, key: `${layer}-${time}` };
}

// IEM archive of the national N0Q composite (5-minute, years of history)
export function iemCompositeFrame(time: number): RasterFrame {
  const d = new Date(time);
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
  return {
    time,
    tiles: `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/ridge::USCOMP-N0Q-${stamp}/{z}/{x}/{y}.png`,
    key: `iem-${stamp}`,
  };
}

export async function iemCompositeTimes(start: number, end: number, signal?: AbortSignal): Promise<number[]> {
  const iso = (t: number) => new Date(t).toISOString().slice(0, 16) + 'Z';
  const url = `https://mesonet.agron.iastate.edu/json/radar.py?operation=list&radar=USCOMP&product=N0Q&start=${iso(start)}&end=${iso(end)}`;
  const res = await fetch(url, { signal });
  const j = await res.json();
  return (j.scans ?? []).map((s: { ts: string }) => Date.parse(s.ts));
}

// HRRR simulated composite reflectivity, latest run, 15-minute steps to 18 h
export interface HrrrRun {
  init: number;
}

export async function hrrrRun(signal?: AbortSignal): Promise<HrrrRun> {
  const res = await fetch('https://mesonet.agron.iastate.edu/data/gis/images/4326/hrrr/refd_0000.json', { signal });
  const j = await res.json();
  return { init: Date.parse(j.model_init_utc) };
}

export function hrrrFrame(init: number, minute: number): RasterFrame {
  const f = String(minute).padStart(4, '0');
  // the run by name: "-0" (the latest) mixes tiles kept from the run before in with the new ones
  const run = new Date(init).toISOString().replace(/\D/g, '').slice(0, 12);
  return {
    time: init + minute * 60000,
    tiles: `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/hrrr::REFD-F${f}-${run}/{z}/{x}/{y}.png`,
    key: `hrrr-${init}-${f}`,
  };
}
