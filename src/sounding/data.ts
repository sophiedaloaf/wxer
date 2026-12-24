// Where soundings come from. For any spot: the forecast model's column there, hour by hour
// (HRRR over the lower 48, GFS elsewhere; Open-Meteo). And the nearest weather balloon,
// released at 00Z and 12Z (and extra ones in severe weather; Iowa Environmental Mesonet).

import raobs from '../data/raobs.json';
import type { Level } from './calc.ts';

export interface Sounding {
  time: number;
  levels: Level[];
}
export interface ModelRun {
  model: 'HRRR' | 'GFS';
  hours: Sounding[];
}
export interface Station {
  id: string;
  lat: number;
  lon: number;
}

const LEVELS = [1000, 975, 950, 925, 900, 875, 850, 825, 800, 775, 750, 725, 700, 675, 650, 625, 600, 575, 550, 525, 500, 475, 450, 425, 400, 350, 300, 250, 225, 200, 175, 150, 125, 100];
const PARTS = ['temperature', 'dew_point', 'wind_speed', 'wind_direction', 'geopotential_height'] as const;

const uv = (kt: number, deg: number): [number, number] => {
  const a = (deg * Math.PI) / 180;
  return [-kt * Math.sin(a), -kt * Math.cos(a)];
};

export async function modelSounding(lat: number, lon: number, signal: AbortSignal): Promise<ModelRun> {
  const ask = async (model: string) => {
    const vars = ['temperature_2m', 'dew_point_2m', 'surface_pressure', 'wind_speed_10m', 'wind_direction_10m', ...LEVELS.flatMap((l) => PARTS.map((p) => `${p}_${l}hPa`))];
    const q = new URLSearchParams({ latitude: lat.toFixed(4), longitude: lon.toFixed(4), hourly: vars.join(), models: model, forecast_hours: '19', wind_speed_unit: 'kn', timeformat: 'unixtime' });
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?${q}`, { signal });
    if (!r.ok) return null; // (outside the model's area)
    const j = (await r.json()) as { elevation: number; hourly: Record<string, (number | null)[]> };
    const h = j.hourly;
    const hours: Sounding[] = [];
    for (let i = 0; i < h.time.length; i++) {
      const at = (k: string) => h[k]?.[i] ?? NaN;
      const ps = at('surface_pressure');
      const [u, v] = uv(at('wind_speed_10m'), at('wind_direction_10m'));
      const levels: Level[] = [{ p: ps, z: j.elevation, t: at('temperature_2m'), td: Math.min(at('dew_point_2m'), at('temperature_2m')), u, v }];
      for (const l of LEVELS) {
        const [t, td, ws, wd, z] = PARTS.map((p) => at(`${p}_${l}hPa`));
        // (levels under the ground are filled in by the model: leave them out)
        if (l > ps - 3 || z <= j.elevation + 15 || ![t, td, ws, wd, z].every(Number.isFinite)) continue;
        const [lu, lv] = uv(ws, wd);
        levels.push({ p: l, z, t, td: Math.min(td, t), u: lu, v: lv });
      }
      if (levels.length > 12 && Object.values(levels[0]).every(Number.isFinite)) hours.push({ time: h.time[i]! * 1000, levels });
    }
    return hours.length ? hours : null;
  };
  const hrrr = await ask('gfs_hrrr');
  if (hrrr) return { model: 'HRRR', hours: hrrr };
  const gfs = await ask('gfs_global');
  if (!gfs) throw new Error('no model data');
  return { model: 'GFS', hours: gfs };
}

/** balloon stations, nearest first */
export function stationsNear(lat: number, lon: number): (Station & { km: number })[] {
  const D = Math.PI / 180;
  return (raobs as [string, number, number][])
    .map(([id, la, lo]) => ({ id, lat: la, lon: lo, km: 12742 * Math.asin(Math.sqrt(Math.sin(((la - lat) * D) / 2) ** 2 + Math.cos(lat * D) * Math.cos(la * D) * Math.sin(((lo - lon) * D) / 2) ** 2)) }))
    .sort((a, b) => a.km - b.km);
}

type Raw = { pres: number | null; hght: number | null; tmpc: number | null; dwpc: number | null; drct: number | null; sknt: number | null };

export async function balloonSounding(station: string, time: number, signal: AbortSignal): Promise<Sounding | null> {
  const ts = new Date(time).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  // (now and then a connection there hangs; a second one goes straight through)
  const ask = () => fetch(`https://mesonet.agron.iastate.edu/json/raob.py?ts=${ts}&station=${station}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) });
  const r = await ask().catch((e) => {
    if (signal.aborted) throw e;
    return ask();
  });
  if (!r.ok) throw new Error(`balloon data answered ${r.status}`);
  const raw = ((await r.json()) as { profiles: { profile: Raw[] }[] }).profiles[0]?.profile ?? [];
  const levels = balloonLevels(raw);
  return levels.length > 12 ? { time, levels } : null;
}

/** Winds and temperatures are reported at different levels: fill each in from its neighbours. */
export function balloonLevels(raw: Raw[]): Level[] {
  const rows = raw.filter((x) => x.pres !== null && x.pres >= 50 && x.hght !== null).sort((a, b) => b.pres! - a.pres!);
  const temps = rows.filter((x) => x.tmpc !== null && x.dwpc !== null);
  const winds = rows.filter((x) => x.drct !== null && x.sknt !== null).map((x) => ({ p: x.pres!, w: uv(x.sknt!, x.drct!) }));
  if (temps.length < 5 || winds.length < 3) return [];
  const windAt = (p: number): [number, number] => {
    const i = winds.findIndex((w) => w.p <= p);
    if (i < 0) return winds[winds.length - 1].w;
    if (!i || winds[i].p === p) return winds[i].w;
    const a = winds[i - 1], b = winds[i];
    const f = Math.log(a.p / p) / Math.log(a.p / b.p);
    return [a.w[0] + (b.w[0] - a.w[0]) * f, a.w[1] + (b.w[1] - a.w[1]) * f];
  };
  const tempAt = (p: number): [number, number] => {
    const i = temps.findIndex((x) => x.pres! <= p);
    if (i <= 0) return [temps[Math.max(i, 0)].tmpc!, temps[Math.max(i, 0)].dwpc!];
    const a = temps[i - 1], b = temps[i];
    const f = Math.log(a.pres! / p) / Math.log(a.pres! / b.pres!);
    return [a.tmpc! + (b.tmpc! - a.tmpc!) * f, a.dwpc! + (b.dwpc! - a.dwpc!) * f];
  };
  const out: Level[] = [];
  for (const x of rows) {
    const p = x.pres!;
    // (from the surface report up to the last temperature)
    if (p > temps[0].pres! || p < temps[temps.length - 1].pres! || (out.length && (p >= out[out.length - 1].p || x.hght! <= out[out.length - 1].z))) continue;
    const [t, td] = tempAt(p), [u, v] = windAt(p);
    out.push({ p, z: x.hght!, t, td: Math.min(td, t), u, v });
  }
  return out;
}
