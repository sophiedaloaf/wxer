/// <reference lib="webworker" />
// Parses GOES GLM L2 LCFA files (netCDF-4 / HDF5) into flash lists.
import * as hdf5 from 'jsfive';

export interface GlmRequest {
  id: number;
  buf: ArrayBuffer;
  /** [west, south, east, north]; flashes outside are dropped */
  bbox: [number, number, number, number];
  /** the file's start (from its name), epoch ms */
  start: number;
}

export interface GlmFlashes {
  /** absolute ms of first / last optical event */
  t0: Float64Array;
  t1: Float64Array;
  lat: Float32Array;
  lon: Float32Array;
  /** raw packed energy and area: only their relative size is used */
  energy: Float32Array;
  area: Float32Array;
  id: Uint32Array;
}

export interface GlmResponse {
  id: number;
  flashes?: GlmFlashes;
  error?: string;
}

/** "seconds since 2024-05-07 02:30:00.000" → epoch ms */
function baseTime(units: unknown): number {
  const m = /since\s+(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(String(units));
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) + parseFloat(m[6]) * 1000;
}

interface Dataset {
  value: ArrayLike<number>;
  attrs: Record<string, unknown>;
}

/** GLM's packing of the flash times, the same in every file since 2018 */
const TIME_PACKING = { scale_factor: 0.00038147560553625226, add_offset: -5, _Unsigned: 'true' };

/**
 * A packed time variable → epoch ms. jsfive can't read the attributes of a variable
 * with more than eight of them (HDF5 stores those apart), and in 2026 NOAA's first-event
 * time grew a ninth. So: its own attributes, else its twin's (first and last event are
 * packed alike), else the known packing from the file's start.
 */
function unpackTime(ds: Dataset, twin: Dataset, start: number): Float64Array {
  const a = [ds.attrs, twin.attrs].find((x) => x.scale_factor !== undefined && x.units !== undefined) ?? TIME_PACKING;
  const scale = Number((a.scale_factor as number[] | number | undefined)?.toString().split(',')[0] ?? 1);
  const offset = Number((a.add_offset as number[] | number | undefined)?.toString().split(',')[0] ?? 0);
  const unsigned = String(a._Unsigned) === 'true';
  const own = baseTime((a as Record<string, unknown>).units);
  const base = Number.isFinite(own) ? own : start;
  const v = ds.value;
  const out = new Float64Array(v.length);
  for (let i = 0; i < v.length; i++) {
    const raw = unsigned ? v[i] & 0xffff : v[i];
    out[i] = base + (raw * scale + offset) * 1000;
  }
  return out;
}

self.onmessage = (ev: MessageEvent<GlmRequest>) => {
  const { id, buf, bbox, start } = ev.data;
  try {
    const f = new hdf5.File(buf, 'glm.nc');
    const get = (k: string) => f.get(k) as unknown as Dataset;
    const lat = get('flash_lat').value;
    const lon = get('flash_lon').value;
    const first = get('flash_time_offset_of_first_event');
    const last = get('flash_time_offset_of_last_event');
    const t0 = unpackTime(first, last, start);
    const t1 = unpackTime(last, first, start);
    const en = get('flash_energy').value;
    const ar = get('flash_area').value;
    const fid = get('flash_id').value;
    const keep: number[] = [];
    const [w, s, e, n] = bbox;
    for (let i = 0; i < lat.length; i++) if (lon[i] >= w && lon[i] <= e && lat[i] >= s && lat[i] <= n) keep.push(i);
    const pick = <T extends Float64Array | Float32Array | Uint32Array>(C: { new (n: number): T }, src: ArrayLike<number>, mask = 0) => {
      const o = new C(keep.length);
      keep.forEach((k, j) => (o[j] = mask ? src[k] & mask : src[k]));
      return o;
    };
    const flashes: GlmFlashes = {
      t0: pick(Float64Array, t0),
      t1: pick(Float64Array, t1),
      lat: pick(Float32Array, lat),
      lon: pick(Float32Array, lon),
      energy: pick(Float32Array, en, 0xffff),
      area: pick(Float32Array, ar, 0xffff),
      id: pick(Uint32Array, fid, 0xffff),
    };
    (self as unknown as Worker).postMessage({ id, flashes } satisfies GlmResponse, [
      flashes.t0.buffer, flashes.t1.buffer, flashes.lat.buffer, flashes.lon.buffer, flashes.energy.buffer, flashes.area.buffer, flashes.id.buffer,
    ]);
  } catch (e) {
    (self as unknown as Worker).postMessage({ id, error: String((e as Error)?.message ?? e) } satisfies GlmResponse);
  }
};
