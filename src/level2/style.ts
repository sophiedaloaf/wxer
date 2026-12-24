// Color and opacity transfer functions for volume rendering and cross-sections.
import { SCALES, colorAt, type ColorScale } from '../level3/colors.ts';
import { decodeValue, type Moment } from './parse.ts';

export interface FieldDef {
  moment: Moment;
  label: string;
  scale: ColorScale;
  /** physical value shown to the user for a byte code */
  value: (code: number) => number;
  units: string;
  /** threshold control */
  th: { min: number; max: number; step: number; def: number; label: string };
  fmt: (v: number) => string;
  /** threshold display (defaults to fmt) */
  thFmt?: (v: number) => string;
  /** opacity per km (before density) for a value given the threshold */
  alpha: (v: number, th: number) => number;
  /**
   * Intensity field for isosurfaces/lighting: a continuous ramp of x = sign·v
   * from lo to hi. The outer shell sits at the threshold, the inner at core.
   */
  shells: (th: number) => { sign: 1 | -1 | 'abs'; lo: number; hi: number; core: number };
  /** reflectivity floor used to mask noise for non-reflectivity fields */
  maskDbz: number | null;
  /** realistic-cloud product: threshold control is the cloud base (km AGL); sections show reflectivity */
  mix?: boolean;
}

const ramp = (x: number, a: number, b: number) => Math.max(0, Math.min(1, (x - a) / (b - a)));

export const FIELDS: Record<string, FieldDef> = {
  ref: {
    moment: 'REF',
    label: 'Reflectivity',
    scale: SCALES.reflectivity,
    value: (c) => decodeValue('REF', c),
    units: 'dBZ',
    th: { min: 0, max: 60, step: 5, def: 30, label: 'Show ≥' },
    shells: (th) => ({ sign: 1, lo: th - 12, hi: 72, core: Math.max(th + 15, 45) }),
    fmt: (v) => `${v.toFixed(0)} dBZ`,
    alpha: (v, th) => ramp(v, th, th + 3) * (0.008 + 0.95 * ramp(v, th, Math.max(64, th + 6)) ** 2.2),
    maskDbz: null,
  },
  vel: {
    moment: 'VEL',
    label: 'Velocity',
    scale: SCALES.velocity,
    value: (c) => decodeValue('VEL', c) * 1.943844,
    units: 'kt',
    th: { min: 10, max: 120, step: 5, def: 50, label: '|V| ≥' },
    shells: (th) => ({ sign: 'abs', lo: th - 10, hi: th + 70, core: th + 25 }),
    fmt: (v) => `${v > 0 ? '+' : ''}${v.toFixed(0)} kt`,
    thFmt: (v) => `${v.toFixed(0)} kt`,
    alpha: (v, th) => ramp(Math.abs(v), th, th + 8) * (0.05 + 0.7 * ramp(Math.abs(v), th, 120) ** 1.5),
    maskDbz: 15,
  },
  zdr: {
    moment: 'ZDR',
    label: 'Diff. Reflectivity',
    scale: SCALES.zdr,
    value: (c) => decodeValue('ZDR', c),
    units: 'dB',
    th: { min: 0.5, max: 5, step: 0.5, def: 2, label: 'Show ≥' },
    shells: (th) => ({ sign: 1, lo: th - 1, hi: th + 4, core: th + 1.5 }),
    fmt: (v) => `${v.toFixed(1)} dB`,
    alpha: (v, th) => ramp(v, th, th + 0.75) * (0.06 + 0.6 * ramp(v, th, 6)),
    maskDbz: 20,
  },
  cc: {
    moment: 'RHO',
    label: 'Correlation Coeff.',
    scale: SCALES.cc,
    value: (c) => decodeValue('RHO', c),
    units: 'ρhv',
    th: { min: 0.5, max: 0.98, step: 0.01, def: 0.92, label: 'Show ≤' },
    shells: (th) => ({ sign: -1, lo: -th - 0.05, hi: -th + 0.35, core: -th + 0.12 }),
    fmt: (v) => v.toFixed(2),
    alpha: (v, th) => ramp(th - v, 0, 0.06) * (0.08 + 0.6 * ramp(th - v, 0, 0.4)),
    maskDbz: 20,
  },
};

FIELDS.mix = {
  ...FIELDS.ref,
  label: 'Clouds',
  mix: true,
  th: { min: 0.3, max: 3, step: 0.1, def: 1.2, label: 'Cloud base' },
  thFmt: (v) => `${v.toFixed(1)} km`,
};

/**
 * 256×2 RGBA transfer LUT. Row 0: palette colour (always filled for valid
 * codes) with alpha = opacity per km. Row 1: red = intensity.
 */
export function volumeLut(f: FieldDef, th: number, max = Infinity): Uint8Array {
  const out = new Uint8Array(2048);
  for (let c = 2; c < 256; c++) {
    const v = f.value(c);
    const [r, g, b, a] = colorAt(f.scale, v);
    const alpha = a && v <= max ? f.alpha(v, th) : 0;
    out.set([r, g, b, Math.round(Math.min(1, alpha) * 255)], c * 4);
    out[1024 + c * 4] = Math.round(intensity(f, Math.min(v, max), th) * 255);
  }
  return out;
}

function shellX(f: FieldDef, v: number, th: number) {
  const sh = f.shells(th);
  return sh.sign === 'abs' ? Math.abs(v) : sh.sign * v;
}

export function intensity(f: FieldDef, v: number, th: number) {
  const sh = f.shells(th);
  return ramp(shellX(f, v, th), sh.lo, sh.hi);
}

/** Intensity levels of the outer (threshold) and inner (core) shells. */
export function shellLevels(f: FieldDef, th: number): [number, number] {
  const sh = f.shells(th);
  const x = sh.sign === 'abs' ? th : sh.sign * th;
  return [ramp(x, sh.lo, sh.hi), ramp(sh.core, sh.lo, sh.hi)];
}

export function maskLut(dbz: number): Uint8Array {
  const out = new Uint8Array(1024);
  for (let c = 2; c < 256; c++) if (decodeValue('REF', c) >= dbz) out[c * 4 + 3] = 255;
  return out;
}

/** Plain display LUT (as on a PPI) for cross-sections. */
export function displayLut(f: FieldDef, dbz: [number, number] = [-Infinity, Infinity]): Uint8Array {
  const out = new Uint8Array(1024);
  for (let c = 2; c < 256; c++) {
    const v = f.value(c);
    if (f.moment !== 'REF' || (v >= dbz[0] && v <= dbz[1])) out.set(colorAt(f.scale, v), c * 4);
  }
  if (f.scale.rangeFoldColor) {
    const h = parseInt(f.scale.rangeFoldColor.slice(1), 16);
    out.set([(h >> 16) & 255, (h >> 8) & 255, h & 255, 255], 4);
  }
  return out;
}
