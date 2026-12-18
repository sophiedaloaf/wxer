// Level III product catalog and data-level -> physical value mapping.

import { colorAt, SCALES, type ColorScale } from './colors.ts';
import type { L3Base } from './parse.ts';

export type Group = 'Reflectivity' | 'Velocity' | 'Dual-Pol' | 'Storm' | 'Precipitation';

export interface ProductDef {
  /** 3-character Level III id, e.g. N0B */
  id: string;
  name: string;
  group: Group;
  scale: keyof typeof SCALES;
  /** elevation slice label for tilt products */
  tilt?: string;
  res: string;
  /** priority for ordering / defaults (lower is shown first) */
  order: number;
  /** suitable as nowcast input */
  nowcast?: boolean;
}

const TILTS: [string, string][] = [
  ['0', 'Tilt 1'],
  ['1', 'Tilt 2'],
  ['2', 'Tilt 3'],
  ['3', 'Tilt 4'],
  ['A', 'SAILS 1'],
  ['B', 'SAILS 2'],
];

function tilted(
  letter: string,
  name: string,
  group: Group,
  scale: keyof typeof SCALES,
  res: string,
  order: number,
  tilts = TILTS,
  nowcast = false,
): ProductDef[] {
  return tilts.map(([t, label], i) => ({
    id: `N${t}${letter}`,
    name,
    group,
    scale,
    tilt: label,
    res,
    order: order + i * 0.01,
    nowcast,
  }));
}

export const PRODUCTS: ProductDef[] = [
  ...tilted('B', 'Super-Res Reflectivity', 'Reflectivity', 'reflectivity', '0.25 km × 0.5°', 1, TILTS, true),
  ...tilted('G', 'Super-Res Velocity', 'Velocity', 'velocity', '0.25 km × 0.5°', 2),
  ...tilted('S', 'Storm-Relative Velocity', 'Velocity', 'velocity', '1 km × 1°', 3, TILTS.slice(0, 4)),
  ...tilted('X', 'Differential Reflectivity', 'Dual-Pol', 'zdr', '0.25 km × 1°', 4),
  ...tilted('C', 'Correlation Coefficient', 'Dual-Pol', 'cc', '0.25 km × 1°', 5),
  ...tilted('K', 'Specific Differential Phase', 'Dual-Pol', 'kdp', '0.25 km × 1°', 6),
  ...tilted('H', 'Hydrometeor Classification', 'Dual-Pol', 'hc', '0.25 km × 1°', 7),
  ...tilted('Q', 'Digital Reflectivity (8-bit)', 'Reflectivity', 'reflectivity', '1 km × 0.5°', 8, TILTS.slice(0, 4), true),
  ...tilted('U', 'Digital Velocity (8-bit)', 'Velocity', 'velocity', '0.25 km × 0.5°', 9, TILTS.slice(0, 4)),
  ...tilted('R', 'Base Reflectivity (16-level)', 'Reflectivity', 'reflectivity', '1 km × 1°', 10, TILTS.slice(0, 4), true),
  ...tilted('V', 'Base Velocity (16-level)', 'Velocity', 'velocity', '1 km × 1°', 11, TILTS.slice(0, 4)),
  { id: 'N0Z', name: 'Long-Range Reflectivity', group: 'Reflectivity', scale: 'reflectivity', res: '2 km × 1°', order: 12 },
  { id: 'DHR', name: 'Digital Hybrid Scan Reflectivity', group: 'Reflectivity', scale: 'reflectivity', res: '1 km × 1°', order: 13, nowcast: true },
  { id: 'NCR', name: 'Composite Reflectivity', group: 'Reflectivity', scale: 'reflectivity', res: '1 km grid', order: 14 },
  { id: 'EET', name: 'Enhanced Echo Tops', group: 'Storm', scale: 'tops', res: '1 km × 1°', order: 20 },
  { id: 'NET', name: 'Echo Tops (16-level)', group: 'Storm', scale: 'tops', res: '4 km grid', order: 21 },
  { id: 'DVL', name: 'Digital Vertically Integrated Liquid', group: 'Storm', scale: 'vil', res: '1 km × 1°', order: 22 },
  { id: 'NVL', name: 'VIL (16-level)', group: 'Storm', scale: 'vil', res: '4 km grid', order: 23 },
  { id: 'DPR', name: 'Instantaneous Precipitation Rate', group: 'Precipitation', scale: 'rate', res: '0.25 km × 1°', order: 30 },
  { id: 'DAA', name: 'One-Hour Accumulation', group: 'Precipitation', scale: 'accum', res: '0.25 km × 1°', order: 31 },
  { id: 'DU3', name: '3-Hour Accumulation', group: 'Precipitation', scale: 'accum', res: '0.25 km × 1°', order: 32 },
  { id: 'DU6', name: '24-Hour Accumulation', group: 'Precipitation', scale: 'accum', res: '0.25 km × 1°', order: 33 },
  { id: 'DTA', name: 'Storm-Total Accumulation', group: 'Precipitation', scale: 'accum', res: '0.25 km × 1°', order: 34 },
  { id: 'DSP', name: 'Digital Storm-Total Precip (legacy)', group: 'Precipitation', scale: 'accum', res: '1 km × 1°', order: 35 },
  { id: 'DOD', name: 'One-Hour Difference', group: 'Precipitation', scale: 'accumDiff', res: '0.25 km × 1°', order: 36 },
  { id: 'DSD', name: 'Storm-Total Difference', group: 'Precipitation', scale: 'accumDiff', res: '0.25 km × 1°', order: 37 },
  { id: 'OHA', name: 'One-Hour Accumulation (16-level)', group: 'Precipitation', scale: 'accum', res: '2 km × 1°', order: 38 },
  { id: 'PTA', name: 'Storm-Total Accumulation (16-level)', group: 'Precipitation', scale: 'accum', res: '2 km × 1°', order: 39 },
  { id: 'HHC', name: 'Hybrid Hydrometeor Classification', group: 'Dual-Pol', scale: 'hc', res: '0.25 km × 1°', order: 7.5 },
];

export const PRODUCT_BY_ID = new Map(PRODUCTS.map((p) => [p.id, p]));

// ---------------------------------------------------------------------------
// Data-level decoding

export const SPECIAL_NONE = 0;
export const SPECIAL_RF = 1;

export interface ValueLut {
  /** value for each 8-bit data level; NaN = no data */
  values: Float32Array;
  /** range-folded flag per level */
  rf: Uint8Array;
}

const MS_TO_KT = 1.943844;

function f32(hi: number, lo: number): number {
  const dv = new DataView(new ArrayBuffer(4));
  dv.setUint16(0, hi);
  dv.setUint16(2, lo);
  return dv.getFloat32(0);
}

function f16(val: number): number {
  // NEXRAD "half float": 1 sign, 5 exponent (bias 16), 10 fraction bits
  const frac = val & 0x3ff;
  const exp = (val >> 10) & 0x1f;
  const sign = val >> 15;
  const v = exp ? 2 ** (exp - 16) * (1 + frac / 1024) : (frac / 1024) * 2 ** -15;
  return sign ? -v : v;
}

function s16(v: number): number {
  return v > 32767 ? v - 65536 : v;
}

/** Decode one legacy 16-level threshold halfword. */
function legacyThreshold(t: number): { value: number; special: number } {
  const flags = t >> 8;
  const low = t & 0xff;
  if (flags & 0x80) return { value: NaN, special: low }; // 1=TH, 2=ND, 3=RF
  let v = low;
  if (flags & 0x40) v /= 20;
  if (flags & 0x20) v /= 100;
  if (flags & 0x10) v /= 10;
  if (flags & 0x01) v = -v;
  return { value: v, special: 0 };
}

export function buildValueLut(p: L3Base): ValueLut {
  const values = new Float32Array(256).fill(NaN);
  const rf = new Uint8Array(256);
  const t = p.thr;
  switch (p.code) {
    // 8-bit digital: min/inc scaled by 10
    case 32:
    case 94:
    case 153:
    case 186: {
      const min = s16(t[0]) / 10;
      const inc = t[1] / 10;
      for (let i = 2; i < 256; i++) values[i] = min + (i - 2) * inc;
      break;
    }
    case 99:
    case 154: {
      const min = s16(t[0]) / 10;
      const inc = t[1] / 10;
      for (let i = 2; i < 256; i++) values[i] = (min + (i - 2) * inc) * MS_TO_KT;
      rf[1] = 1;
      break;
    }
    case 138: {
      const min = s16(t[0]) / 100;
      const inc = t[1] / 100;
      for (let i = 1; i < 256; i++) values[i] = min + (i - 1) * inc;
      values[0] = NaN;
      break;
    }
    // scale/offset float encoding (dual-pol and digital accumulations)
    case 159:
    case 161:
    case 163:
    case 170:
    case 172:
    case 173:
    case 174:
    case 175: {
      const scale = f32(t[0], t[1]);
      const offset = f32(t[2], t[3]);
      const maxLevel = t[5] || 255;
      const lead = t[6];
      const trail = t[7];
      const isPrecip = p.code >= 170;
      for (let i = lead; i <= maxLevel - trail && i < 256; i++) {
        const v = (i - offset) / scale;
        values[i] = isPrecip ? v * 0.01 : v;
      }
      if (!isPrecip && lead > 1) rf[1] = 1;
      if (isPrecip) values[0] = NaN;
      break;
    }
    case 165:
    case 177:
      for (let i = 10; i <= 150; i += 10) values[i] = i;
      rf[150] = 1;
      break;
    case 134: {
      const linScale = f16(t[0]);
      const linOff = f16(t[1]);
      const logStart = t[2];
      const logScale = f16(t[3]);
      const logOff = f16(t[4]);
      for (let i = 2; i < 255; i++) {
        values[i] = i < logStart ? (i - linOff) / linScale : Math.exp((i - logOff) / logScale);
      }
      break;
    }
    case 135: {
      const mask = t[0];
      const scale = t[1];
      const offset = t[2];
      for (let i = 2; i < 256; i++) values[i] = ((i & mask) - offset) / scale;
      break;
    }
    case 176:
      // DPR is re-quantized by the decoder: level = 2 + rate * 100 (in/hr)
      for (let i = 2; i < 256; i++) values[i] = (i - 2) / 100;
      break;
    default: {
      // legacy 16-level products
      for (let i = 0; i < 16; i++) {
        const { value, special } = legacyThreshold(t[i]);
        if (special === 3) rf[i] = 1;
        else if (!Number.isNaN(value)) values[i] = value;
      }
      // Level 0 is always "below threshold / no data"
      values[0] = NaN;
      const isVel = p.code === 27 || p.code === 56 || p.code === 25 || p.code === 28;
      void isVel;
      break;
    }
  }
  return { values, rf };
}

/** RGBA lookup (256 x 4 bytes) for a product's data levels. */
export function buildColorLut(lut: ValueLut, scale: ColorScale): Uint8Array {
  const out = new Uint8Array(256 * 4);
  const rfc = scale.rangeFoldColor ?? '#6b3fa0';
  const rfRGB = [parseInt(rfc.slice(1, 3), 16), parseInt(rfc.slice(3, 5), 16), parseInt(rfc.slice(5, 7), 16)];
  for (let i = 0; i < 256; i++) {
    let c: [number, number, number, number] = [0, 0, 0, 0];
    if (lut.rf[i]) c = [rfRGB[0], rfRGB[1], rfRGB[2], 220];
    else if (!Number.isNaN(lut.values[i])) c = colorAt(scale, lut.values[i]);
    out.set(c, i * 4);
  }
  return out;
}

export function formatValue(v: number, scale: ColorScale): string {
  if (scale.categories) return scale.categories.find((c) => c.value === v)?.label ?? '—';
  const abs = Math.abs(v);
  const digits = scale.id === 'cc' ? 3 : abs < 1 ? 2 : abs < 10 ? 1 : 0;
  return `${v.toFixed(digits)} ${scale.units}`;
}
