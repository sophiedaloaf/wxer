/// <reference lib="webworker" />
// GOES ABI L2 cloud products → a global lat/lon grid of cloud layers for the cloud layer.
//
// Per satellite (GOES-East and GOES-West, full disk, ~10 km at nadir):
//   CCLF  Cloud Cover Layers: cloud fraction (0–100 %) in five flight-level layers,
//         surface–5,000 ft, 5–10k ft, 10–18k ft, 18–24k ft and 24k ft to the top
//   ACHAF Cloud Top Height (m), which caps the clouds of the top layer
// Both are on the GOES-R fixed grid (scan angles seen from the satellite). Each texel of
// the output (equirectangular, lon −180…180, lat 90…−90) is found on each satellite's
// grid; where both see it the two are blended, weighted toward the one looking more
// straight down, so the hand-over between them has no seam. Toward the limb the weight
// (and so the data mask) fades out.
//
// jsfive can't read these files' attributes (their variables keep them in dense
// storage), so the packing is fixed here: CF is 0–100 (above: 128 no retrieval, 255
// off disk), HT is metres × 0.3052037 (65535 none). The grid extent and the satellite's
// longitude are plain variables and are read.
import * as hdf5 from 'jsfive';
import { decodeGrib2, type Grib2Field } from './grib2.ts';

export interface CloudSat {
  ccl: string; // URL of the CCLF file
  ht?: string; // URL of the matching ACHAF file
}

/** GFS low/middle/high cloud cover (%): one GRIB2 file and each field's byte range */
export interface GfsFields {
  url: string;
  ranges: [number, number][];
  time: number;
}

export interface CloudRequest {
  id: number;
  sats: CloudSat[];
  gfs?: GfsFields;
  w: number;
  h: number;
}

export interface CloudResponse {
  id: number;
  /** RGBA8 per texel: cloud fraction of layers 1–4 */
  a?: Uint8Array;
  /** RGBA8 per texel: layer 5 fraction, top height (km · 255/18), data mask, 0 */
  b?: Uint8Array;
  /** satellites that were used */
  used?: number;
  /** whether the GFS fill was used */
  gfs?: boolean;
  error?: string;
}

const HT_SCALE = 0.3052037;
const R_EQ = 6378137;
const R_POL = 6356752.31414;
const H_SAT = 42164160; // perspective point height + equatorial radius
const E2 = 1 - (R_POL * R_POL) / (R_EQ * R_EQ);
const POL2 = (R_POL * R_POL) / (R_EQ * R_EQ);
const COS_LIMB = Math.cos((74 * Math.PI) / 180); // data fades out toward ~74° from the sub-point

interface Grid {
  n: number;
  x0: number; // scan angle of the first column's west edge
  dx: number;
  y0: number; // scan angle of the first row's north edge
  dy: number; // negative: rows run north → south
  lon0: number; // radians
  cf: ArrayLike<number>[];
  ht: ArrayLike<number> | null;
}

type H5 = { value: ArrayLike<number> };

async function load(sat: CloudSat): Promise<Grid | null> {
  const get = async (url: string) => {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    return new hdf5.File(await r.arrayBuffer(), 'goes.nc');
  };
  const [c, a] = await Promise.all([get(sat.ccl), sat.ht ? get(sat.ht).catch(() => null) : Promise.resolve(null)]);
  const v = (f: hdf5.File, k: string) => (f.get(k) as unknown as H5).value;
  const xb = v(c, 'x_image_bounds');
  const yb = v(c, 'y_image_bounds');
  const lon0 = v(c, 'nominal_satellite_subpoint_lon')[0];
  const cf = [1, 2, 3, 4, 5].map((i) => v(c, 'CF' + i));
  const n = Math.round(Math.sqrt(cf[0].length));
  let ht: ArrayLike<number> | null = null;
  if (a) {
    const h = v(a, 'HT');
    if (h.length === cf[0].length) ht = h; // same 10 km full-disk grid
  }
  return { n, x0: xb[0], dx: (xb[1] - xb[0]) / n, y0: yb[0], dy: (yb[1] - yb[0]) / n, lon0: (lon0 * Math.PI) / 180, cf, ht };
}

async function loadGfs(g: GfsFields): Promise<Grib2Field[] | null> {
  const parts = await Promise.all(
    g.ranges.map(async ([a, b]) => {
      const r = await fetch(g.url, { headers: { Range: `bytes=${a}-${b}` } });
      if (!r.ok) throw new Error(`${r.status} GFS`);
      return decodeGrib2(await r.arrayBuffer());
    }),
  );
  return parts;
}

/** bilinear sample of a global 0.25° GFS field at lat/lon (degrees) */
function gfsAt(f: Grib2Field, lat: number, lon: number): number {
  let x = (lon - f.lon1) / f.di;
  x = ((x % f.ni) + f.ni) % f.ni;
  const y = Math.min(f.nj - 1.001, Math.max(0, (lat - f.lat1) / f.dj));
  const i0 = Math.floor(x), j0 = Math.floor(y);
  const i1 = (i0 + 1) % f.ni, fx = x - i0, fy = y - j0;
  const v = f.values, n = f.ni;
  const top = v[j0 * n + i0] * (1 - fx) + v[j0 * n + i1] * fx;
  const bot = v[(j0 + 1) * n + i0] * (1 - fx) + v[(j0 + 1) * n + i1] * fx;
  return top * (1 - fy) + bot * fy;
}

self.onmessage = async (ev: MessageEvent<CloudRequest>) => {
  const { id, sats, w, h } = ev.data;
  try {
    const [grids, gfs] = await Promise.all([
      Promise.all(sats.map((s) => load(s).catch((e) => (console.warn('GOES clouds', e), null)))).then((l) => l.filter((g): g is Grid => !!g)),
      ev.data.gfs ? loadGfs(ev.data.gfs).catch((e) => (console.warn('GFS clouds', e), null)) : Promise.resolve(null),
    ]);
    if (!grids.length && !gfs) throw new Error('no cloud data');
    const A = new Uint8Array(w * h * 4);
    const B = new Uint8Array(w * h * 4);
    // per column: longitude; per row: the geocentric terms of the fixed-grid formulas
    const lons = new Float64Array(w);
    for (let i = 0; i < w; i++) lons[i] = ((i + 0.5) / w) * 2 * Math.PI - Math.PI;
    const acc = new Float64Array(7);
    for (let j = 0; j < h; j++) {
      const lat = Math.PI / 2 - ((j + 0.5) / h) * Math.PI;
      const latD = (lat * 180) / Math.PI;
      const phc = Math.atan(POL2 * Math.tan(lat));
      const cphc = Math.cos(phc);
      const rc = R_POL / Math.sqrt(1 - E2 * cphc * cphc);
      const rcc = rc * cphc;
      const sz = rc * Math.sin(phc);
      for (let i = 0; i < w; i++) {
        acc.fill(0);
        let wsum = 0;
        let hw = 0;
        for (const g of grids) {
          const dl = lons[i] - g.lon0;
          const cosg = Math.cos(lat) * Math.cos(dl); // cosine of the angle from the sub-point
          if (cosg <= COS_LIMB) continue;
          const sx = H_SAT - rcc * Math.cos(dl);
          const sy = -rcc * Math.sin(dl);
          if (H_SAT * (H_SAT - sx) < sy * sy + sz * sz / POL2) continue; // behind the limb
          const x = Math.asin(-sy / Math.sqrt(sx * sx + sy * sy + sz * sz));
          const y = Math.atan(sz / sx);
          const col = Math.floor((x - g.x0) / g.dx);
          const row = Math.floor((y - g.y0) / g.dy);
          if (col < 0 || row < 0 || col >= g.n || row >= g.n) continue;
          const k = row * g.n + col;
          let ok = true;
          for (let L = 0; L < 5; L++) if (g.cf[L][k] > 100) ok = false;
          if (!ok) continue;
          const t = (cosg - COS_LIMB) / (1 - COS_LIMB);
          const wt = t * t;
          for (let L = 0; L < 5; L++) acc[L] += wt * g.cf[L][k];
          wsum += wt;
          const hv = g.ht ? g.ht[k] : 65535;
          if (hv !== 65535) {
            acc[5] += wt * hv * HT_SCALE;
            hw += wt;
          }
        }
        // how much the satellites decide here: fades in over the first part of the limb
        // weight, so there's no hard edge where the GFS fill takes over
        const m = Math.min(1, wsum / 0.06);
        const o = (j * w + i) * 4;
        // GFS: low cloud (surface–~640 hPa) fills layers 1–2, middle (~640–350 hPa)
        // layers 3–4, high the top layer
        let gl = 0, gm = 0, gh = 0;
        if (gfs && m < 1) {
          const lonD = (lons[i] * 180) / Math.PI;
          gl = gfsAt(gfs[0], latD, lonD);
          gm = gfsAt(gfs[1], latD, lonD);
          gh = gfsAt(gfs[2], latD, lonD);
        } else if (wsum <= 0) continue;
        const s = (L: number) => (wsum > 0 ? acc[L] / wsum : 0);
        const f = (L: number, g: number) => Math.round((s(L) * m + g * (1 - m)) * 2.55);
        A[o] = f(0, gl);
        A[o + 1] = f(1, gl * 0.7);
        A[o + 2] = f(2, gm);
        A[o + 3] = f(3, gm * 0.6);
        B[o] = f(4, gh);
        B[o + 1] = hw > 0 ? Math.min(255, Math.round((acc[5] / hw / 1000) * (255 / 18))) : 0;
        B[o + 2] = gfs ? 255 : Math.round(m * 255);
      }
    }
    // soften the 10 km cells: bilinear filtering of blocky data leaves square cloud
    // edges; a [1 2 1]² blur gives the noise smooth coverage to carve into
    blur(A, w, h, [0, 1, 2, 3]);
    blur(B, w, h, [0, 2]);
    const res: CloudResponse = { id, a: A, b: B, used: grids.length, gfs: !!gfs };
    (self as unknown as Worker).postMessage(res, [A.buffer, B.buffer]);
  } catch (e) {
    (self as unknown as Worker).postMessage({ id, error: String((e as Error)?.message ?? e) } satisfies CloudResponse);
  }
};

/** separable [1 2 1] blur of some channels of an RGBA8 image (wrapping in longitude) */
function blur(px: Uint8Array, w: number, h: number, ch: number[]) {
  const tmp = new Uint16Array(w * h);
  for (const c of ch) {
    for (let j = 0; j < h; j++) {
      const r = j * w;
      for (let i = 0; i < w; i++) {
        const l = i === 0 ? w - 1 : i - 1, rr = i === w - 1 ? 0 : i + 1;
        tmp[r + i] = px[(r + l) * 4 + c] + 2 * px[(r + i) * 4 + c] + px[(r + rr) * 4 + c];
      }
    }
    for (let j = 0; j < h; j++) {
      const u = Math.max(0, j - 1) * w, d = Math.min(h - 1, j + 1) * w, r = j * w;
      for (let i = 0; i < w; i++) px[(r + i) * 4 + c] = (tmp[u + i] + 2 * tmp[r + i] + tmp[d + i] + 8) >> 4;
    }
  }
}
