// The trains' skins, painted at real size after photographs of the real ones: every panel,
// flute, window, grille and stripe goes on three canvases at once (its colour; how rough,
// how metallic and whether it's glass; how far it stands out), and `bake` turns those into
// the two textures the shader reads, with weathering, normals and mip levels of its own.
//
//   colour: sRGB · 255 − glass (behind glass the colour is what the lit room looks like)
//   matter: normal x, y · roughness · metalness
//
// Runs in a worker (trainPaint.worker.ts): a skin takes a few tenths of a second.

import { CARS, layoutOf, TEXELS, type CarSpec } from './trains.ts';

export interface Skin {
  w: number;
  h: number;
  /** mip levels, largest first */
  colour: Uint8Array[];
  matter: Uint8Array[];
}

/** what something is made of: anything left out stays as it was underneath */
interface Mat {
  c?: string;
  /** roughness, metalness, glass (0…1); given together */
  r?: number;
  m?: number;
  g?: number;
  /** height: 128 is the surface, a unit is 0.3 mm */
  h?: number;
}
const paint = (c: string, r = 0.32): Mat => ({ c, r, m: 0, g: 0 });
const metal = (c: string, r = 0.3): Mat => ({ c, r, m: 1, g: 0 });
const STEEL = metal('#c9c6c0', 0.27);
const BRUSHED = metal('#bdbab4', 0.36);
const RUBBER: Mat = { c: '#141516', r: 0.75, m: 0, g: 0, h: 122 };
const HOLE: Mat = { c: '#0c0d0e', r: 0.85, m: 0, g: 0, h: 96 };

type Ctx = OffscreenCanvasRenderingContext2D;
type Pts = [number, number][];
const hash = (n: number) => {
  const v = Math.sin(n * 12.9898 + 4.1414) * 43758.5453;
  return v - Math.floor(v);
};

/** more points along a line, rounded through the ones given */
function smooth(p: Pts, n = 6): Pts {
  const out: Pts = [];
  for (let i = 0; i < p.length - 1; i++) {
    const [a, b, c, d] = [p[Math.max(0, i - 1)], p[i], p[i + 1], p[Math.min(p.length - 1, i + 2)]];
    for (let k = 0; k < n; k++) {
      const t = k / n;
      out.push([0, 1].map((q) => 0.5 * (2 * b[q] + (c[q] - a[q]) * t + (2 * a[q] - 5 * b[q] + 4 * c[q] - d[q]) * t * t + (3 * b[q] - a[q] - 3 * c[q] + d[q]) * t ** 3)) as [number, number]);
    }
  }
  out.push(p[p.length - 1]);
  return out;
}

/** one view of the car: `a` runs along it (or across an end), `z` up (or across the roof), metres */
class View {
  constructor(
    private ctx: Ctx[],
    /** place a point: pixels = origin + a·ka, + z·kz */
    private ox: number,
    private oy: number,
    private ka: number,
    private kz: number,
    readonly seed: number,
  ) {}
  clip(a0: number, a1: number, z0: number, z1: number, f: () => void) {
    for (const c of this.ctx) {
      c.save();
      c.setTransform(this.ka, 0, 0, this.kz, this.ox, this.oy);
      c.beginPath();
      c.rect(a0, z0, a1 - a0, z1 - z0);
      c.clip();
    }
    f();
    for (const c of this.ctx) c.restore();
  }
  private on(m: Mat, f: (c: Ctx) => void) {
    const [C, B, H] = this.ctx;
    const go = (c: Ctx, style: string) => {
      c.setTransform(this.ka, 0, 0, this.kz, this.ox, this.oy);
      c.fillStyle = c.strokeStyle = style;
      f(c);
    };
    if (m.c) go(C, m.c);
    if (m.r !== undefined) go(B, `rgb(${Math.round(m.r * 255)},${Math.round((m.m ?? 0) * 255)},${Math.round((m.g ?? 0) * 255)})`);
    if (m.h !== undefined) go(H, `rgb(${m.h},${m.h},${m.h})`);
  }
  rect(a0: number, a1: number, z0: number, z1: number, m: Mat) {
    this.on(m, (c) => c.fillRect(Math.min(a0, a1), Math.min(z0, z1), Math.abs(a1 - a0), Math.abs(z1 - z0)));
  }
  /** a rounded rectangle about its middle */
  round(a: number, z: number, w: number, h: number, r: number, m: Mat) {
    this.on(m, (c) => {
      c.beginPath();
      c.roundRect(a - w / 2, z - h / 2, w, h, Math.min(r, w / 2, h / 2));
      c.fill();
    });
  }
  poly(p: Pts, m: Mat) {
    this.on(m, (c) => {
      c.beginPath();
      p.forEach(([a, z], i) => (i ? c.lineTo(a, z) : c.moveTo(a, z)));
      c.closePath();
      c.fill();
    });
  }
  /** a smooth line through points; closed to `base` (z) it's filled instead */
  curve(p: Pts, m: Mat, width: number, base?: number) {
    this.on(m, (c) => {
      c.beginPath();
      c.moveTo(p[0][0], p[0][1]);
      for (let i = 0; i < p.length - 1; i++) {
        const [p0, p1, p2, p3] = [p[Math.max(0, i - 1)], p[i], p[i + 1], p[Math.min(p.length - 1, i + 2)]];
        c.bezierCurveTo(p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6, p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6, p2[0], p2[1]);
      }
      if (base !== undefined) {
        c.lineTo(p[p.length - 1][0], base);
        c.lineTo(p[0][0], base);
        c.closePath();
        c.fill();
      } else {
        c.lineWidth = width;
        c.stroke();
      }
    });
  }
  ellipse(a: number, z: number, ra: number, rz: number, m: Mat) {
    this.on(m, (c) => {
      c.beginPath();
      c.ellipse(a, z, ra, rz, 0, 0, 7);
      c.fill();
    });
  }
  /** upright, whichever way the view runs; `h` is the capitals' height */
  text(t: string, a: number, z: number, h: number, m: Mat, o: { bold?: boolean; italic?: boolean; wide?: number; font?: string } = {}) {
    this.on(m, (c) => {
      c.translate(a, z);
      c.scale((Math.sign(this.ka) * h * (o.wide ?? 1)) / 72, (Math.sign(this.kz) * h) / 72);
      c.font = `${o.italic ? 'italic ' : ''}${o.bold ? 'bold ' : ''}100px ${o.font ?? '"Helvetica Neue", Arial, sans-serif'}`;
      c.textAlign = 'center';
      c.textBaseline = 'alphabetic';
      c.fillText(t, 0, 36);
    });
  }
  /** in reading order: right is right */
  get right() {
    return Math.sign(this.ka);
  }

  // ---- parts
  /** corrugated sheet: ribs along the car */
  flutes(a0: number, a1: number, z0: number, z1: number, pitch: number, m: Mat, deep = 44) {
    this.rect(a0, a1, z0, z1, { ...m, h: 128 });
    const n = Math.round(Math.abs(z1 - z0) / pitch), p = (z1 - z0) / n;
    for (let i = 0; i < n; i++) {
      this.rect(a0, a1, z0 + (i + 0.02) * p, z0 + (i + 0.62) * p, { h: 128 + deep });
      this.rect(a0, a1, z0 + (i + 0.72) * p, z0 + (i + 0.98) * p, { c: 'rgba(40,38,34,0.35)' });
    }
  }
  /** a sheet's edge, with its rivets or weld */
  seam(a: number, z0: number, z1: number, dark = 0.4) {
    this.rect(a - 0.008, a + 0.008, z0, z1, { c: `rgba(20,20,22,${dark})`, h: 100 });
  }
  seamAlong(a0: number, a1: number, z: number, dark = 0.4) {
    this.rect(a0, a1, z - 0.008, z + 0.008, { c: `rgba(20,20,22,${dark})`, h: 100 });
  }
  rivets(a0: number, a1: number, z: number, step = 0.12) {
    for (let a = a0; a < a1; a += step) this.ellipse(a, z, 0.013, 0.013, { h: 158 });
  }
  /** a window: its rubber, its (tinted) glass, and the room behind it */
  window(a: number, z: number, w: number, h: number, r = 0.1, o: { frame?: Mat; split?: number; dark?: boolean; lit?: number } = {}) {
    this.round(a, z, w + 0.11, h + 0.11, r + 0.05, o.frame ?? RUBBER);
    const s = this.seed + a * 7.3 + z * 3.1;
    // (the room: a wall with a lighter strip of ceiling, seat backs, now and then a curtain)
    const lit = !o.dark && hash(s) < (o.lit ?? 0.85);
    const glass = { r: 0.05, m: 0, g: 1, h: 108 };
    this.round(a, z, w, h, r, { c: lit ? '#8a6d4a' : '#17181a', ...glass });
    if (lit) {
      this.rect(a - w / 2 + 0.05, a + w / 2 - 0.05, z + h * 0.24, z + h * 0.42, { c: '#c4a273' });
      for (let k = -1; k <= 1; k += 2) this.round(a + k * w * 0.24, z - h * 0.34, w * 0.26, h * 0.36, 0.05, { c: '#2c2f3c' });
      if (hash(s + 5) < 0.3) this.rect(a - w / 2 + 0.03, a - w / 2 + w * (0.2 + 0.5 * hash(s + 9)), z - h * 0.42, z + h * 0.42, { c: '#6a5f52' });
    }
    for (let k = 1; k < (o.split ?? 1); k++) this.rect(a - w / 2 + (w * k) / o.split! - 0.025, a - w / 2 + (w * k) / o.split! + 0.025, z - h / 2, z + h / 2, RUBBER);
  }
  /** a louvred opening */
  grille(a: number, z: number, w: number, h: number, m: Mat, pitch = 0.07, upright = false) {
    this.round(a, z, w + 0.05, h + 0.05, 0.03, { ...m, h: 140 });
    this.rect(a - w / 2, a + w / 2, z - h / 2, z + h / 2, HOLE);
    const n = Math.round((upright ? w : h) / pitch);
    for (let i = 0; i < n; i++) {
      const t = (i + 0.15) / n, u = (i + 0.7) / n;
      if (upright) this.rect(a - w / 2 + w * t, a - w / 2 + w * u, z - h / 2, z + h / 2, { ...m, h: 122 });
      else this.rect(a - w / 2, a + w / 2, z - h / 2 + h * t, z - h / 2 + h * u, { ...m, h: 122 });
    }
  }
  /** a door: its shadow gap, leaf, window, handle and grab irons */
  door(a: number, z0: number, z1: number, w: number, m: Mat, o: { win?: [number, number]; rails?: boolean } = {}) {
    const z = (z0 + z1) / 2, h = z1 - z0;
    this.round(a, z, w + 0.06, h + 0.05, 0.09, { c: '#101214', r: 0.8, m: 0, g: 0, h: 96 });
    this.round(a, z, w, h, 0.07, { ...m, h: 118 });
    const [ww, wh] = o.win ?? [w * 0.52, 0.72];
    this.window(a, z1 - 0.28 - wh / 2, ww, wh, 0.09, { lit: 1 });
    this.round(a + w * 0.36, z0 + h * 0.42, 0.05, 0.16, 0.02, { ...STEEL, h: 150 });
    this.rect(a - w / 2, a + w / 2, z0, z0 + 0.05, { ...BRUSHED, h: 140 });
    if (o.rails) for (const s of [-1, 1]) this.rect(a + s * (w / 2 + 0.11) - 0.018, a + s * (w / 2 + 0.11) + 0.018, z0 + 0.25, z1 - 0.5, { ...STEEL, h: 176 });
  }
  /** the railroad's name over its mark: three rails sweeping away */
  amtrak(a: number, z: number, size: number, m: Mat) {
    const d = this.right, s = size;
    this.text('AMTRAK', a, z + 0.34 * s, 0.17 * s, m, { bold: true, wide: 1.25 });
    const lane = (x0: number, x1: number, t0: number, t1: number) => {
      const top: Pts = [], bot: Pts = [];
      for (let i = 0; i <= 8; i++) {
        const t = i / 8;
        const zz = z + s * (0.2 - 0.62 * t), bow = Math.sin(t * 1.35) * 0.62 * s;
        top.push([a + d * (x0 * s + bow - 0.62 * s * 0.55 + t0 * t * s), zz]);
        bot.push([a + d * (x1 * s + bow - 0.62 * s * 0.55 + t1 * t * s), zz]);
      }
      this.poly([...top, ...bot.reverse()], m);
    };
    // (fanned out: wide apart at the horizon end, together at the near one)
    lane(-0.42, -0.2, 0.32, 0.22);
    lane(-0.13, 0.1, 0.18, 0.08);
    lane(0.17, 0.5, 0.04, -0.14);
  }
}

interface Views {
  s: CarSpec;
  sides: View[];
  roof: View;
  front: View;
  rear: View;
}

/** a metal roof: sheets across the car, a rib or two along it */
function roofSheets(v: Views, m: Mat, step = 1.6, flute = 0) {
  const { s, roof } = v, h = s.L / 2, w = s.W / 2;
  roof.rect(-h, h, -w, w, { ...m, h: 128 });
  if (flute) roof.flutes(-h, h, -w * 0.96, w * 0.96, flute, m, 34);
  for (let a = -h + step; a < h; a += step) roof.seam(a, -w, w, 0.3);
}
function hatch(v: View, a: number, x: number, l: number, w: number, m: Mat, grille = false) {
  v.round(a, x, l + 0.06, w + 0.06, 0.04, { c: '#1b1c1e', h: 104 });
  v.round(a, x, l, w, 0.03, { ...m, h: 146 });
  if (grille) v.grille(a, x, l * 0.86, w * 0.8, m, 0.08, true);
}
/** the end of a coach: its door in the gangway, corner posts */
function coachEnd(v: Views, m: Mat, high = false) {
  const { s } = v;
  for (const e of [v.front, v.rear]) {
    e.rect(-s.W, s.W, 0, 6, { ...m, h: 128 });
    for (const x of [-1, 1]) e.seam(x * s.W * 0.33, s.z0, s.z1, 0.5);
    const lo = high ? s.z0 + 2.25 : s.z0 + 0.12;
    e.rect(-0.72, 0.72, lo, lo + 2.2, HOLE);
    e.door(0, lo + 0.05, lo + 2.1, 0.85, BRUSHED);
  }
}
/** evenly spaced windows between a0 and a1, leaving `gaps` ([middle, half width]) free */
function row(a0: number, a1: number, pitch: number, gaps: [number, number][], f: (a: number, i: number) => void) {
  const n = Math.max(1, Math.round((a1 - a0) / pitch)), p = (a1 - a0) / n;
  for (let i = 0; i < n; i++) {
    const a = a0 + (i + 0.5) * p;
    if (!gaps.some(([g, w]) => Math.abs(a - g) < w)) f(a, i);
  }
}

const PAINTS: Record<string, (v: Views) => void> = {
  // ---- cars
  /** Budd's stainless tube: fluted all over but for the painted band the windows sit in */
  amfleet(v) {
    const { s } = v, h = s.L / 2, b0 = 1.86, b1 = 2.68;
    for (const S of v.sides) {
      S.flutes(-h, h, s.z0 + 0.08, b0 - 0.03, 0.066, STEEL);
      S.flutes(-h, h, b1 + 0.03, s.z1 + 0.05, 0.066, STEEL);
      const D = 11.75;
      S.rect(-h, h, b0, b1, { ...paint('#17305f', 0.26), h: 134 });
      for (const e of [-1, 1]) {
        // the class's colour toward the door, behind a white slash
        const d = e * S.right;
        S.poly([[d * 8.0, b1], [d * 8.35, b1], [d * 10.6, b0], [d * 10.25, b0]], paint('#eef0f0'));
        S.poly([[d * 8.35, b1], [d * D, b1], [d * D, b0], [d * 10.6, b0]], paint('#12935c'));
        S.text('Coach Class', d * 10.6, b1 - 0.15, 0.09, paint('#f2f4f4'), { italic: true });
        S.amtrak(d * 7.35, (b0 + b1) / 2 - 0.02, 0.62, paint('#f2f4f4'));
        S.round(d * 11.0, b0 + 0.33, 0.3, 0.3, 0.15, paint('#122b55'));
      }
      row(-6.75, 6.75, 1.23, [], (a) => S.window(a, (b0 + b1) / 2, 0.92, 0.5, 0.1));
      S.rect(-h, h, s.z0 + 0.03, s.z0 + 0.075, { ...paint('#b3202b'), h: 130 });
      S.rect(-h, h, s.z0 - 0.1, s.z0 + 0.03, { ...paint('#e4e4e0'), h: 130 });
      for (const e of [-1, 1]) {
        S.rect(e * (D - 0.62), e * h, s.z0 + 0.08, b1 + 0.4, { ...STEEL, h: 126 });
        S.door(e * 12.15, s.z0 + 0.06, 3.02, 0.86, STEEL, { rails: true });
      }
      for (let a = -11; a <= 11; a += 1.83) S.seam(a, b1 + 0.03, s.z1, 0.35);
      for (const a of [-9.6, -8.4, 7.9, 9.4]) hatch(S, a, 3.02, 0.55, 0.2, BRUSHED, true);
    }
    roofSheets(v, STEEL, 1.83, 0.075);
    for (const a of [-9.4, 9.4]) hatch(v.roof, a, 0, 1.7, 1.25, BRUSHED, true);
    for (const a of [-5.5, -1.5, 2.5, 6]) hatch(v.roof, a, 0, 0.5, 0.5, BRUSHED);
    coachEnd(v, STEEL);
  },
  /** smooth stainless above, fluted below, two rows of windows */
  viewliner(v) {
    const { s } = v, h = s.L / 2, b0 = 1.98, b1 = 2.92, D = 11.7;
    for (const S of v.sides) {
      S.rect(-h, h, s.z0, 6, { ...STEEL, h: 128 });
      S.flutes(-h, h, s.z0 + 0.14, b0 - 0.05, 0.085, STEEL, 38);
      S.rect(-h, D - 0.7, b0, b1, { ...paint('#1a2747', 0.25), h: 132 });
      S.poly([[7.9, b1], [8.15, b1], [10.6, b0], [10.25, b0]], paint('#eef0f0'));
      S.poly([[8.15, b1], [D - 0.62, b1], [D - 0.62, b0], [10.6, b0]], paint('#c8322c'));
      S.text('First Class Sleeper', 9.95, b1 - 0.14, 0.1, paint('#f4f4f2'), { italic: true });
      S.amtrak(7.35, (b0 + b1) / 2, 0.66, paint('#f2f4f4'));
      S.poly([[-3.3, b1], [-3.1, b1], [-2.5, b0], [-2.7, b0]], paint('#eef0f0'));
      // a sleeper's rooms: pairs of windows, one above the other
      row(-12.1, 6.6, 1.25, [], (a, i) => {
        S.window(a, 2.45, 0.98, 0.6, 0.09, { lit: 0.6 });
        if (i !== 2 && i !== 9) S.window(a, 3.42, 0.98, 0.36, 0.08, { lit: 0.5 });
      });
      S.rivets(-h, h, 3.74, 0.16);
      for (let a = -12; a < 11; a += 2.5) S.seam(a + 0.02, b1, s.z1, 0.25);
      S.seamAlong(-h, h, 3.78, 0.3);
      S.rect(-h, h, s.z0 + 0.03, s.z0 + 0.08, { ...paint('#b3202b'), h: 130 });
      S.rect(-h, h, s.z0 - 0.1, s.z0 + 0.03, { ...paint('#2a2c30', 0.6), h: 130 });
      S.rect(D - 0.6, h, s.z0 + 0.1, 3.5, { ...STEEL, h: 128 });
      S.door(D, s.z0 + 0.06, 3.25, 0.9, STEEL, { rails: true });
      S.rect(D + 0.68, D + 1.0, b0, b1, paint('#c8322c'));
    }
    roofSheets(v, metal('#b3b0aa', 0.42), 2.5);
    for (const a of [-10, 10]) hatch(v.roof, a, 0, 2.2, 1.6, BRUSHED, true);
    for (let a = -6; a <= 6; a += 3) hatch(v.roof, a, 0, 0.6, 0.6, BRUSHED);
    coachEnd(v, STEEL);
  },
  /** two decks: smooth stainless with ribbed panels, the blue band between the decks */
  superliner(v) {
    const { s } = v, h = s.L / 2;
    for (const S of v.sides) {
      S.rect(-h, h, 0, 6, { ...STEEL, h: 128 });
      S.flutes(-h, h, 4.12, 4.5, 0.075, STEEL, 34);
      S.flutes(-h, h, 0.56, 1.18, 0.075, STEEL, 34);
      // Phase IV: a broad blue band edged with red and white
      S.rect(-h, h, 2.42, 2.98, { ...paint('#1c4a8c', 0.28), h: 131 });
      S.rect(-h, h, 2.36, 2.42, paint('#eceeee'));
      S.rect(-h, h, 2.29, 2.36, paint('#c0272d'));
      S.rect(-h, h, 2.98, 3.03, paint('#eceeee'));
      S.amtrak(9.4 * S.right, 2.68, 0.5, paint('#f2f4f4'));
      S.text('AMTRAK', -9.6 * S.right, 2.7, 0.24, paint('#f2f4f4'), { bold: true, wide: 1.5 });
      row(-12.3, 12.3, 1.72, [], (a) => S.window(a, 3.56, 1.36, 0.66, 0.13));
      row(-9.0, 9.0, 1.72, [[0, 1.3]], (a) => S.window(a, 1.72, 1.14, 0.6, 0.12));
      for (let a = -12.3 + 1.72; a < 12.3; a += 3.44) S.seam(a, 3.03, s.z1, 0.3);
      for (const e of [-1, 1]) {
        S.seam(e * 9.3, 0.5, 2.3, 0.45);
        S.grille(e * 10.6, 1.62, 1.5, 0.8, BRUSHED, 0.075);
      }
      S.rivets(-h, h, 4.05, 0.15);
      S.rivets(-h, h, 1.26, 0.15);
      S.door(0, s.z0 + 0.05, 2.25, 1.0, STEEL, { win: [0.5, 0.7], rails: true });
      S.rect(-h, h, s.z0 - 0.1, s.z0 + 0.08, { ...paint('#2b2d30', 0.6), h: 126 });
    }
    roofSheets(v, metal('#aeaba5', 0.46), 1.72);
    v.roof.flutes(-h, h, -1.1, 1.1, 0.12, metal('#aeaba5', 0.44), 24);
    for (const a of [-9.5, 9.5]) hatch(v.roof, a, 0, 2.4, 1.5, BRUSHED, true);
    coachEnd(v, STEEL, true);
  },
  /** painted steel: light grey, a navy window band breaking up into dots, a red stripe */
  venture(v) {
    const { s } = v, h = s.L / 2, D = 11.2;
    const white = paint('#d9d7cf', 0.24), navy = paint('#1f2c55', 0.2), red = paint('#c33434', 0.26);
    for (const S of v.sides) {
      S.rect(-h, h, 0, 6, { ...white, h: 128 });
      S.rect(-h, h, 1.5, 1.86, red);
      S.rect(-h, h, 0, 1.5, paint('#c9c8c2', 0.3));
      S.rect(-9.7, 9.7, 2.02, 2.95, navy);
      for (const e of [-1, 1]) for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) {
        const q = 0.05 * (1 - i / 9.5);
        S.rect(e * (9.75 + i * 0.13) - q, e * (9.75 + i * 0.13) + q, 2.07 + j * 0.1 - q, 2.07 + j * 0.1 + q, navy);
      }
      row(-9.5, 9.5, 1.9, [], (a) => S.window(a, 2.5, 1.45, 0.76, 0.12, { frame: { c: '#15171c', r: 0.12, m: 0, g: 0, h: 124 } }));
      S.amtrak(-8.7 * S.right, 3.42, 0.42, navy);
      S.seamAlong(-h, h, 3.05, 0.2);
      for (const e of [-1, 1]) {
        S.rect(e * (D - 0.72), e * (D + 0.72), s.z0 + 0.06, 3.2, { ...navy, h: 126 });
        S.door(e * D, s.z0 + 0.06, 3.1, 1.05, navy, { win: [0.46, 1.0] });
      }
      S.rect(-h, h, 0, s.z0 + 0.07, paint('#3a3d42', 0.6));
    }
    roofSheets(v, paint('#8f9295', 0.45), 3.2);
    for (const a of [-8, 8]) hatch(v.roof, a, 0, 3.4, 1.7, paint('#7f8386', 0.5), true);
    coachEnd(v, white);
  },
  /** California's double-deckers: ribbed steel above, orange and navy round the lower windows */
  calcar(v) {
    const { s } = v, h = s.L / 2, navy = paint('#1d2b55', 0.25), orange = paint('#e2762b', 0.28);
    for (const S of v.sides) {
      S.rect(-h, h, 0, 6, { ...STEEL, h: 128 });
      S.flutes(-h, h, 2.42, 2.98, 0.075, BRUSHED);
      S.flutes(-h, h, 4.0, s.z1, 0.075, BRUSHED);
      S.flutes(-h, h, 0.55, 1.12, 0.075, BRUSHED);
      S.rect(-h, h, 1.2, 2.3, { ...navy, h: 131 });
      S.rect(-h, h, 2.16, 2.3, orange);
      S.rect(-h, h, 1.2, 1.27, orange);
      row(-12.2, 12.2, 1.62, [], (a) => S.window(a, 3.5, 1.24, 0.74, 0.1));
      row(-12.2, 12.2, 1.62, [[-6.6, 1.35], [6.6, 1.35]], (a) => S.window(a, 1.72, 1.1, 0.62, 0.1));
      for (const e of [-1, 1]) {
        S.rect(e * 6.6 - 0.95, e * 6.6 + 0.95, 0.5, 2.36, { ...orange, h: 124 });
        for (const d of [-0.4, 0.4]) S.door(e * 6.6 + d, 0.5, 2.3, 0.74, STEEL, { win: [0.42, 0.9] });
      }
      S.amtrak(-0.4 * S.right, 2.72, 0.4, navy);
      S.rect(-h, h, 0, 0.52, paint('#2b2d30', 0.6));
    }
    roofSheets(v, metal('#aeaba5', 0.46), 1.62);
    for (const a of [-9.5, 9.5]) hatch(v.roof, a, 0, 2.6, 1.6, BRUSHED, true);
    coachEnd(v, BRUSHED, true);
  },
  /** low aluminium shells in Cascades cream, evergreen and brown */
  talgo(v) {
    const { s } = v, h = s.L / 2;
    const cream = paint('#dcd6c4', 0.24), green = paint('#1d4b41', 0.24), brown = paint('#6a3a2a', 0.3);
    for (const S of v.sides) {
      S.rect(-h, h, 0, 6, { ...cream, h: 128 });
      S.rect(-h, h, 1.55, 2.42, { c: '#14181a', r: 0.1, m: 0, g: 0, h: 130 });
      row(-h + 0.4, h - 0.4, 1.55, [], (a) => S.window(a, 1.98, 1.28, 0.74, 0.1, { frame: { c: '#14181a', r: 0.1, m: 0, g: 0, h: 124 } }));
      S.rect(-h, h, 0, 1.0, brown);
      S.rect(-h, h, 1.0, 1.05, paint('#e8e4d6'));
      S.curve([[-h, 2.55], [-h * 0.4, 2.62], [h * 0.2, 2.8], [h, 3.2]], green, 0, 5);
      S.seamAlong(-h, h, 1.3, 0.25);
      for (const a of [-3.2, 3.2]) S.seam(a, 0.4, 1.5, 0.35);
    }
    roofSheets(v, green, 2.2);
    hatch(v.roof, 0, 0, 3.2, 1.5, paint('#3a4a46', 0.5), true);
    coachEnd(v, cream);
  },
  /** the NextGen Acela's coaches: white, the windows in a blue band, red along the sill */
  aveliaCar(v) {
    const { s } = v, h = s.L / 2;
    const white = paint('#e6e9ec', 0.18), blue = paint('#1b5c86', 0.2), red = paint('#c8303a', 0.22), navy = paint('#173a5c', 0.2);
    for (const S of v.sides) {
      S.rect(-h, h, 0, 6, { ...white, h: 128 });
      S.rect(-h, h, 2.86, 6, blue);
      S.rect(-h, h, 1.0, 1.46, navy);
      S.rect(-h, h, 0, 1.0, red);
      S.seamAlong(-h, h, 1.0, 0.3);
      row(-6.4, 7.6, 1.55, [], (a) => S.window(a, 2.24, 1.2, 0.72, 0.16, { frame: { c: '#1b5c86', r: 0.2, m: 0, g: 0, h: 126 } }));
      const D = -7.7;
      S.rect(D - 0.62, D + 0.62, 0.75, 3.0, { ...red, h: 126 });
      S.door(D, 0.78, 2.92, 0.92, white, { win: [0.44, 1.05] });
      for (let i = 0; i < 60; i++) {
        const a = D + 0.75 + hash(i) * 1.1 * hash(i + 90), z = 1.6 + hash(i + 40) * 1.2;
        S.rect(a, a + 0.05, z, z + 0.05, i % 3 ? navy : red);
      }
      S.text('acela', 8.4, 1.66, 0.13, navy, { font: 'Arial, sans-serif' });
    }
    roofSheets(v, blue, 3.1);
    for (const a of [-5.5, 5.5]) hatch(v.roof, a, 0, 3.4, 1.8, paint('#2b6388', 0.35), true);
    coachEnd(v, white);
  },

  // ---- locomotives
  /** GE's Genesis in Phase V: silver, the blue of the roof waving down over the cab */
  p42(v) {
    const { s } = v, h = s.L / 2;
    const silver = { ...paint('#b9bab8', 0.34), m: 0.35 }, blue = paint('#164a78', 0.26), red = paint('#b8262d', 0.3), dark = paint('#3b3f44', 0.55);
    for (const S of v.sides) {
      S.rect(-h, h, 0, 6, { ...silver, h: 128 });
      const wave: Pts = [[-h, 4.02], [-9.2, 3.92], [-7, 3.98], [-2, 3.94], [2.5, 3.82], [5.2, 3.66], [7.4, 3.3], [8.8, 2.95], [9.7, 2.72], [h, 2.6]];
      S.curve(wave, blue, 0, 6);
      S.curve(wave, paint('#dfe2e2'), 0.035);
      S.rect(-h, h, 1.1, 1.17, red);
      S.rect(-h, h, 0, 1.1, dark);
      // the intakes under the roof, the dynamic brakes' and the radiator's grilles
      for (const a of [5.6, 4.85, 3.6, 2.85, 2.1]) S.grille(a, 3.62, 0.62, 0.42, dark, 0.07);
      S.grille(-3.6, 3.62, 0.9, 0.44, dark, 0.07);
      for (const a of [-4.9, -6.35, -7.6]) S.grille(a, 1.82, a < -7 ? 0.95 : 1.25, 0.72, paint('#6d7073', 0.5), 0.09);
      S.grille(7.55 + 1.2, 1.85, 0.55, 0.42, dark, 0.07);
      S.amtrak(4.55, 2.62, 1.22, blue);
      S.text('41', -2.95, 2.2, 0.62, blue, { bold: true });
      S.text('41', 9.0, 3.45, 0.2, paint('#eceeee'), { bold: true });
      S.window(8.05, 3.42, 0.86, 0.52, 0.06, { lit: 0.6 });
      S.door(7.1, 1.18, 3.3, 0.66, silver, { win: [0.32, 0.46] });
      for (const a of [6.4, 1.2, -4.1, -8.6]) S.seam(a, 1.17, 3.85, 0.35);
      S.seamAlong(-h, 6.4, 3.3, 0.18);
      S.door(-9.6, 1.18, 3.2, 0.62, silver, { win: [0.3, 0.42] });
      S.rect(0.25, 0.62, 1.5, 1.74, HOLE); // the fuel filler
      S.rivets(-h, 8.5, 1.24, 0.25);
    }
    roofSheets(v, blue, 2.3);
    const R = v.roof;
    for (let k = 0; k < 2; k++) R.round(-h + 2.0 + k * 1.75, 0, 1.66, 1.66, 0.83, dark);
    for (const a of [-4.4, 1.5, 4]) hatch(R, a, 0, 1.6, 1.9, blue);
    R.grille(-1.5, 0, 0.9, 1.2, dark, 0.08);
    const f = v.front;
    f.rect(-2, 2, 0, 6, { ...silver, h: 128 });
    f.rect(-2, 2, 2.62, 6, blue);
    f.rect(-2, 2, 2.58, 2.62, paint('#dfe2e2'));
    f.rect(-2, 2, 1.1, 1.17, red);
    f.rect(-2, 2, 0, 1.1, dark);
    for (const x of [-0.56, 0.56]) f.window(x, 3.5, 0.98, 0.74, 0.07, { lit: 0.4 });
    f.round(0, 4.02, 0.8, 0.2, 0.04, { c: '#0c0d0e', r: 0.2, m: 0, g: 0 });
    for (const x of [-0.24, 0.24]) f.text('41', x, 4.02, 0.12, paint('#f6f4e6'), { bold: true });
    f.round(0, 2.45, 0.62, 0.32, 0.12, { c: '#1a1b1d', r: 0.4, m: 0, g: 0, h: 112 });
    f.amtrak(0, 1.92, 0.42, blue);
    for (const x of [-0.85, 0.85]) f.round(x, 1.45, 0.3, 0.3, 0.15, { c: '#1a1b1d', r: 0.4, m: 0, g: 0, h: 110 });
    f.seam(-0.62, 1.2, 2.5, 0.35);
    f.seam(0.62, 1.2, 2.5, 0.35);
    locoRear(v, silver, dark);
  },
  /** Siemens' long-distance Charger: midnight blue, a red arc over the cab */
  alc42(v) {
    const { s } = v, h = s.L / 2;
    const navy = paint('#17294a', 0.2), red = paint('#cf2230', 0.22), white = paint('#dfe3e6', 0.24), silver = paint('#9aa3ad', 0.28);
    for (const S of v.sides) {
      S.rect(-h, h, 0, 6, { ...navy, h: 128 });
      // the arc: from the windscreen back over the cab door and down to the sill
      const arc = (off: number): Pts => [[h, 4.6 + off * 0.2], [9.2 - off, 4.25], [8.2 - off, 3.7], [7.75 - off, 3.0], [7.75 - off * 0.9, 2.25], [8.15 - off * 0.55, 1.42]];
      S.poly([...smooth(arc(0)), ...smooth(arc(1.15)).reverse()], red);
      S.curve(arc(1.2), white, 0.09);
      S.curve([[2.6, 1.35], [1.3, 2.2], [0.5, 3.2], [0.1, 4.4]], silver, 0.24);
      S.curve([[2.2, 1.35], [0.9, 2.2], [0.1, 3.2], [-0.3, 4.4]], white, 0.07);
      S.amtrak(4.35, 2.55, 1.15, white);
      chargerSide(S, h, navy, '331', white, red);
    }
    chargerRoof(v, navy);
    chargerFront(v, navy, navy, '331', (f) => {
      f.curve([[-1.6, 2.35], [-0.9, 2.02], [0, 1.94], [0.9, 2.02], [1.6, 2.35]], white, 0.045);
      f.amtrak(0, 1.98 + 0.2, 0.42, white);
      f.rect(-0.75, 0.75, 1.42, 1.52, red);
    });
    locoRear(v, navy, paint('#2a2d32', 0.55));
  },
  /** the Midwest's Chargers: grey, dotted, with a blue cab and long white curves */
  sc44(v) {
    const { s } = v, h = s.L / 2;
    const grey = { ...paint('#989da1', 0.32), m: 0.25 }, blue = paint('#24447c', 0.2), white = paint('#e3e6e8', 0.24), red = paint('#c33434', 0.25);
    for (const S of v.sides) {
      S.rect(-h, h, 0, 6, { ...grey, h: 128 });
      for (let i = 0; i < 26; i++) for (let j = 0; j < 16; j++) {
        const r = 0.055 * (1 - i / 27);
        S.ellipse(6.5 - i * 0.19 - (j & 1) * 0.095, 1.75 + j * 0.13, r, r, { c: '#6f767c', r: 0.5, m: 0.1, g: 0, h: 118 });
      }
      S.poly([[h, 0], [h, 6], [9.0, 6], [7.7, 3.95], [6.95, 3.0], [6.75, 1.3], [6.75, 0]], blue);
      S.curve([[9.0, 4.6], [7.7, 3.95], [6.95, 3.0], [6.75, 1.4]], white, 0.12);
      S.curve([[6.7, 1.5], [5.2, 2.35], [2.8, 2.62], [-2, 2.62], [-h, 2.62]], white, 0.08);
      S.curve([[7.2, 3.6], [5.2, 3.42], [2, 3.4], [-h, 3.4]], white, 0.06);
      S.amtrak(-2.1, 3.02, 0.55, blue);
      chargerSide(S, h, blue, '4614', white, red);
    }
    chargerRoof(v, paint('#8b9094', 0.4));
    chargerFront(v, paint('#1f2a3e', 0.2), blue, '4614', (f) => {
      f.text('AMTRAK', 0, 2.27, 0.1, white, { bold: true, wide: 1.4 });
      f.text('MIDWEST', 0, 2.13, 0.08, white, { wide: 1.4 });
      f.rect(-0.75, 0.75, 1.42, 1.54, red);
    });
    locoRear(v, grey, paint('#2a2d32', 0.55));
  },
  /** California's: pearl, a navy cab behind a gold arc */
  sc44ca(v) {
    const { s } = v, h = s.L / 2;
    const pearl = { ...paint('#b9bcc0', 0.26), m: 0.2 }, navy = paint('#1f2b66', 0.2), gold = paint('#e0b22e', 0.25), white = paint('#eef0f2', 0.24);
    for (const S of v.sides) {
      S.rect(-h, h, 0, 6, { ...pearl, h: 128 });
      const arc: Pts = [[8.6, 4.8], [6.9, 4.05], [6.0, 3.2], [5.85, 2.4], [6.2, 1.75], [7.0, 1.25]];
      S.poly([[h, 6], ...arc, [7.0, 0], [h, 0]], navy);
      S.curve(arc, gold, 0.16);
      S.rect(-h, 6.6, 1.25, 1.42, navy);
      S.rect(-h, 6.4, 1.42, 1.47, gold);
      S.poly([[4.75, 2.55], [4.35, 2.95], [4.35, 2.15]], paint('#2bb3c0'));
      S.text('Caltrans', 3.35, 2.55, 0.26, paint('#22365f'), { bold: true, italic: true });
      chargerSide(S, h, navy, '2104', white, navy);
    }
    chargerRoof(v, pearl);
    chargerFront(v, navy, pearl, '2104', (f) => {
      f.text('ct', 0, 1.98, 0.24, white, { bold: true, italic: true, wide: 1.5 });
      f.rect(-1.6, 1.6, 1.3, 1.4, white);
    });
    locoRear(v, pearl, paint('#2a2d32', 0.55));
  },
  /** Washington's: cream over brown, an evergreen cab and roof */
  sc44wa(v) {
    const { s } = v, h = s.L / 2;
    const cream = paint('#dcd3bd', 0.24), green = paint('#17443f', 0.2), brown = paint('#67322a', 0.28), blue = paint('#1c4a72', 0.24);
    for (const S of v.sides) {
      S.rect(-h, h, 0, 6, { ...cream, h: 128 });
      S.curve([[-h, 3.92], [2, 3.92], [6.5, 3.86], [8.2, 3.6], [9.3, 2.9], [9.9, 2.2], [h, 1.75]], green, 0, 6);
      S.rect(-h, h, 0, 1.5, brown);
      // the state's oval
      S.ellipse(5.1, 2.75, 0.62, 0.95, blue);
      for (const e of [-1, 1]) S.curve([[5.1 + e * 0.06, 1.95], [5.1 + e * 0.08, 2.75], [5.1 + e * 0.3, 3.05], [5.1 + e * 0.6, 3.1]], cream, 0.07);
      S.text('Amtrak Cascades', -3.4, 3.42, 0.16, green, { italic: true });
      chargerSide(S, h, cream, '1403', paint('#2a2a28'), brown);
    }
    chargerRoof(v, green);
    chargerFront(v, green, cream, '1403', (f) => {
      f.text('WSDOT', 0.1, 1.97, 0.15, paint('#eef0ee'), { bold: true, wide: 1.2 });
      f.rect(-2, 2, 0, 1.55, brown);
    });
    locoRear(v, cream, paint('#2a2d32', 0.55));
  },
  /** the Cities Sprinter: silver, blue round the windscreen, a red chevron */
  acs64(v) {
    const { s } = v, h = s.L / 2;
    const silver = { ...paint('#b4b7bb', 0.28), m: 0.35 }, blue = paint('#29568c', 0.22), red = paint('#c02c34', 0.26), dark = paint('#3a3e44', 0.55);
    for (const S of v.sides) {
      S.rect(-h, h, 0, 6, { ...silver, h: 128 });
      for (const e of [-1, 1]) {
        S.poly([[e * h, 6], [e * h, 2.25], [e * 9.3, 2.45], [e * 7.4, 3.35], [e * 5.4, 3.62], [e * 4.6, 6]], blue);
        S.curve([[e * h, 2.2], [e * 9.3, 2.4], [e * 7.4, 3.3], [e * 5.4, 3.57]], red, 0.05);
        S.window(e * 8.6, 3.0, 0.62, 0.62, 0.06, { lit: 0.5 });
        S.door(e * 7.55, 1.2, 3.2, 0.68, silver, { win: [0.34, 0.5] });
      }
      S.rect(-h, h, 1.12, 1.2, red);
      S.rect(-h, h, 0, 1.12, dark);
      S.amtrak(4.7 * S.right, 2.35, 1.2, blue);
      S.text('603', -5.2 * S.right, 2.15, 0.42, blue, { bold: true });
      row(-4.2, 3.2, 1.45, [], (a) => S.grille(a, 3.3, 1.15, 0.44, dark, 0.075));
      S.grille(-1.0, 1.7, 1.9, 0.6, dark, 0.075);
      for (const a of [-6.6, -2.6, 0.7, 3.6, 6.5]) S.seam(a, 1.2, 3.5, 0.35);
      S.seamAlong(-6.6, 6.6, 2.95, 0.22);
    }
    roofSheets(v, paint('#8d9196', 0.45), 2.0);
    v.roof.rect(-h, h, -0.95, 0.95, { ...dark, h: 112 });
    for (const a of [-7.5, -2.4, 0.2, 7]) hatch(v.roof, a, -0.2, 1.7, 1.1, paint('#767b81', 0.5), a > -5 && a < 5);
    const f = v.front;
    f.rect(-2, 2, 0, 6, { ...silver, h: 128 });
    f.rect(-2, 2, 2.3, 6, blue);
    f.poly([[-1.55, 2.5], [0, 2.02], [1.55, 2.5], [1.55, 2.4], [0, 1.92], [-1.55, 2.4]], red);
    f.poly([[-1.22, 2.62], [1.22, 2.62], [1.08, 3.62], [-1.08, 3.62]], RUBBER);
    f.window(0, 3.12, 2.1, 0.86, 0.08, { lit: 0.4 });
    f.round(0, 3.78, 1.5, 0.2, 0.05, { c: '#0c0d0e', r: 0.15, m: 0, g: 0 });
    for (const x of [-0.5, 0.5]) f.text('603', x, 3.78, 0.12, paint('#f6f4e6'), { bold: true });
    f.amtrak(0, 2.26, 0.34, paint('#eef0f0'));
    for (const e of [-1, 1]) f.poly([[e * 0.72, 1.86], [e * 1.3, 2.08], [e * 1.34, 2.26], [e * 1.0, 2.2], [e * 0.7, 1.96]], { c: '#0d0e10', r: 0.12, m: 0, g: 0, h: 116 });
    f.rect(-2, 2, 1.12, 1.2, red);
    f.rect(-2, 2, 0, 1.12, dark);
    f.seamAlong(-1.4, 1.4, 1.62, 0.3);
    locoRear(v, silver, dark);
  },
  /** the NextGen Acela's power car: white nose, blue back, the red sill */
  avelia(v) {
    const { s } = v, h = s.L / 2;
    const white = paint('#e9ecef', 0.14), blue = paint('#1c5e88', 0.17), red = paint('#c8303a', 0.2), navy = paint('#173a5c', 0.2), dark = paint('#33383f', 0.45);
    const glass: Mat = { c: '#1a1c20', r: 0.05, m: 0, g: 1, h: 126 };
    for (const S of v.sides) {
      S.rect(-h, h, 0, 6, { ...white, h: 128 });
      // the blue of the roof, coming down over the shoulder to the windscreen
      S.curve([[-h, 2.92], [0, 2.92], [3, 3.0], [4.6, 3.1], [6.2, 2.95], [7.6, 2.72], [9, 2.5], [h, 2.45]], blue, 0, 6);
      S.curve([[4.8, 1.2], [6, 1.9], [7.5, 2.2], [h, 2.3]], paint('#ccd2d8', 0.16), 0, 0.9);
      S.rect(-h, 4.2, 0, 1.18, red);
      S.poly([[4.2, 0], [4.2, 1.18], [4.5, 1.1], [4.6, 0]], red);
      S.curve([[4.6, 0.75], [5.6, 1.02], [6.8, 1.05], [8.2, 0.82], [h, 0.7]], dark, 0, 0);
      // specks of navy thickening toward the coaches
      for (let i = 0; i < 520; i++) {
        const t = hash(i) ** 1.7, a = -h + t * 9, z = 1.2 + hash(i + 700) * 0.95 * (1 - t * 0.35), q = 0.035;
        S.rect(a - q, a + q, z - q, z + q, blue);
      }
      const d = S.right, m = 0.2;
      S.text('acela', m - d * 0.35, 1.98, 0.42, navy, { bold: false, font: 'Arial, sans-serif', wide: 1.05 });
      // the feather
      const fx = m + d * 1.35;
      for (let i = 0; i < 3; i++) {
        const z = 1.74 + i * 0.27, q = 1 - i * 0.12;
        const outer: Pts = [[fx - d * 0.3, z + 0.62], [fx + d * 0.18 * q, z + 0.52], [fx + d * 0.42 * q, z + 0.24], [fx + d * 0.3 * q, z]];
        const inner: Pts = [[fx - d * 0.3, z + 0.62], [fx - d * 0.02, z + 0.36], [fx + d * 0.16 * q, z + 0.16], [fx + d * 0.3 * q, z]];
        S.poly([...smooth(outer), ...smooth(inner).reverse()], navy);
      }
      S.door(4.75, 1.16, 2.98, 0.68, white, { win: [0.3, 0.5] });
      S.poly([[6.0, 2.95], [6.0, 2.3], [6.35, 2.22], [7.25, 2.42], [7.1, 2.62], [6.5, 2.92]], { c: '#0f1114', r: 0.1, m: 0, g: 0, h: 124 });
      S.poly([[6.06, 2.9], [6.06, 2.36], [6.36, 2.28], [7.14, 2.45], [7.02, 2.6], [6.46, 2.86]], glass);
      S.round(4.0 - 0.7, 1.75, 0.34, 0.2, 0.01, paint('#b22234'));
      S.rect(3.13, 3.27, 1.77, 1.85, paint('#26366e'));
      for (let a = -8.5; a < 2.5; a += 2.05) S.grille(a + 0.3, 3.42, 1.5, 0.42, blue, 0.075);
      for (const a of [-7, -3.4, 2.6, 5.4]) S.seam(a, 1.18, 2.92, 0.22);
      S.text('2133', -h + 0.75, 3.12, 0.13, white, { bold: true });
    }
    roofSheets(v, blue, 2.4);
    v.roof.rect(-8.6, -2.6, -0.85, 0.85, { ...paint('#8e969e', 0.5), h: 104 });
    for (const a of [-1, 1.2]) hatch(v.roof, a, 0, 1.8, 1.4, blue, true);
    const f = v.front;
    f.rect(-2, 2, 0, 6, { ...white, h: 128 });
    f.rect(-2, 2, 3.72, 6, blue);
    for (const e of [-1, 1]) f.poly([[e * 1.6, 2.45], [e * 1.25, 2.62], [e * 1.12, 3.2], [e * 0.98, 3.8], [e * 1.6, 3.8]], blue);
    // the windscreen, and the black it sits in
    f.poly([[-0.62, 2.38], [0.62, 2.38], [1.12, 2.62], [0.98, 3.55], [0.72, 3.74], [-0.72, 3.74], [-0.98, 3.55], [-1.12, 2.62]], { c: '#0d0f12', r: 0.08, m: 0, g: 0, h: 126 });
    f.poly([[-0.98, 2.74], [0.98, 2.74], [0.86, 3.5], [0.64, 3.64], [-0.64, 3.64], [-0.86, 3.5]], glass);
    f.text('2133', 0, 2.52, 0.12, paint('#e6c23c'), { bold: true });
    // headlights: slanted eyes, lit
    for (const e of [-1, 1]) {
      f.poly([[e * 0.72, 2.0], [e * 1.12, 2.16], [e * 1.36, 2.44], [e * 1.1, 2.4], [e * 0.78, 2.2]], { c: '#15181c', r: 0.06, m: 0, g: 0, h: 122 });
      f.poly([[e * 0.84, 2.07], [e * 1.08, 2.18], [e * 1.2, 2.33], [e * 0.98, 2.28]], { c: '#fff6e0', r: 0.05, m: 0, g: 1, h: 124 });
    }
    f.curve([[-1.4, 1.05], [-1.05, 1.62], [0, 1.78], [1.05, 1.62], [1.4, 1.05]], { c: 'rgba(30,34,40,0.6)', h: 104 }, 0.018);
    f.rect(-2, 2, 0, 0.78, dark);
    for (const e of [-1, 1]) f.poly([[e * 0.02, 2.16], [e * 0.3, 2.24], [e * 0.3, 2.28], [e * 0.02, 2.2]], navy);
    locoRear(v, white, dark);
  },
};

function locoRear(v: Views, m: Mat, dark: Mat) {
  const { s, rear: e } = v;
  e.rect(-2, 2, 0, 6, { ...m, h: 128 });
  e.rect(-2, 2, 0, s.z0 + 0.2, dark);
  e.rect(-0.75, 0.75, s.z0 + 0.1, s.z0 + 2.5, HOLE);
  e.door(0, s.z0 + 0.15, s.z0 + 2.35, 0.8, BRUSHED);
  for (const x of [-1, 1]) e.seam(x * 1.0, s.z0, s.z1, 0.4);
}
/** what every Charger's side has: the cab's window and door, grilles, crossed panels, stripes */
function chargerSide(S: View, h: number, cab: Mat, no: string, ink: Mat, stripe: Mat) {
  const dark = paint('#33373c', 0.55);
  S.rect(-h, h, 1.32, 1.42, stripe);
  S.rect(-h, h, 0, 1.32, paint('#4a4e53', 0.5));
  S.window(8.75, 3.0, 0.66, 0.74, 0.08, { lit: 0.6 });
  S.door(7.95, 1.4, 3.42, 0.7, cab, { win: [0.36, 0.72], rails: true });
  S.text(no, 9.35, 2.02, 0.22, ink, { bold: true });
  S.grille(1.9, 2.95, 0.62, 0.95, dark, 0.08);
  S.grille(-1.1, 2.95, 0.62, 0.95, dark, 0.08);
  // the crossed bracing over the engine room's doors
  for (const a of [0.4, -5.2]) {
    S.round(a, 2.62, 1.0, 1.95, 0.05, { h: 116 });
    for (const e of [-1, 1]) S.poly([[a - 0.42 * e, 1.7], [a - 0.3 * e, 1.7], [a + 0.42 * e, 3.54], [a + 0.3 * e, 3.54]], { c: 'rgba(215,218,220,0.55)', h: 146 });
  }
  S.grille(-7.6, 2.75, 1.9, 1.45, dark, 0.085);
  for (const a of [6.6, 3.4, -3.3, -6.4, -9.2]) S.seam(a, 1.42, 3.7, 0.4);
  S.seamAlong(-h, 6.6, 3.62, 0.3);
  S.rivets(-h, 7, 1.5, 0.3);
}
function chargerRoof(v: Views, m: Mat) {
  roofSheets(v, m, 1.35);
  const h = v.s.L / 2;
  for (const e of [-1, 1]) for (let a = -h; a < 7; a += 0.45) v.roof.round(a, e * 1.12, 0.3, 0.13, 0.03, { h: 148 });
  for (let k = 0; k < 3; k++) v.roof.round(-h + 2.0 + k * 1.75, 0, 1.66, 1.66, 0.83, paint('#33373c', 0.55));
  for (const a of [3.2, 5.4]) hatch(v.roof, a, 0, 1.7, 1.6, m);
  v.roof.grille(0.5, 0, 1.0, 1.0, paint('#33373c', 0.6), 0.08);
}
/** the Chargers' face: one wide windscreen in a black mask, over the coloured nose */
function chargerFront(v: Views, face: Mat, frame: Mat, no: string, more: (f: View) => void) {
  const f = v.front;
  f.rect(-2, 2, 0, 6, { ...frame, h: 128 });
  f.poly([[-1.6, 0], [1.6, 0], [1.6, 1.7], [1.32, 2.5], [1.14, 3.85], [0.9, 4.02], [-0.9, 4.02], [-1.14, 3.85], [-1.32, 2.5], [-1.6, 1.7]], face);
  f.poly([[-1.22, 2.5], [1.22, 2.5], [1.06, 3.82], [0.86, 3.95], [-0.86, 3.95], [-1.06, 3.82]], { c: '#0b0c0e', r: 0.1, m: 0, g: 0, h: 126 });
  f.window(0, 3.2, 2.02, 0.94, 0.1, { frame: { c: '#0b0c0e', r: 0.1, m: 0, g: 0, h: 124 }, split: 2, lit: 0.3 });
  for (const x of [-0.72, 0.72]) f.text(no, x, 3.8, 0.12, paint('#f0eee2'), { bold: true });
  f.round(0, 2.6, 0.95, 0.13, 0.02, { c: '#d9831f', r: 0.1, m: 0, g: 1 }); // the destination sign
  for (const e of [-1, 1]) f.round(e * 1.02, 1.95, 0.44, 0.5, 0.16, { c: '#0f1013', r: 0.12, m: 0, g: 0, h: 114 });
  more(f);
  f.seamAlong(-1.4, 1.4, 1.62, 0.35);
  f.rect(-2, 2, 0, 1.3, paint('#26282c', 0.55));
  for (const e of [-1, 1]) for (const k of [0, 1]) f.round(e * (0.62 + k * 0.34), 1.16, 0.22, 0.2, 0.05, paint(k ? '#b3242c' : '#2d6fb5', 0.4));
}

/** paint a car: its three canvases */
function draw(s: CarSpec, scale: number, make: (w: number, h: number) => OffscreenCanvas): { ctx: Ctx[]; w: number; h: number } {
  const lay = layoutOf(s), k = TEXELS * scale, w = Math.round(lay.w * k), h = Math.round(lay.h * k);
  const ctx = [0, 1, 2].map(() => make(w, h).getContext('2d', { willReadFrequently: true }) as Ctx);
  ctx[2].fillStyle = 'rgb(128,128,128)';
  ctx[2].fillRect(0, 0, w, h);
  const pad = 8 / TEXELS, half = s.L / 2, H = lay.hs;
  let seed = 0;
  for (const ch of s.paint) seed = (seed * 31 + ch.charCodeAt(0)) % 997;
  // (z grows upward, so down the picture it's negative)
  const at = (a0: number, dir: number, top: number, n: number) => new View(ctx, a0 * k, (top + lay.zb + H) * k, dir * k, -k, seed + n);
  const v: Views = {
    s,
    sides: [at(pad + half, 1, lay.y.right, 1), at(pad + half, -1, lay.y.left, 2)],
    roof: new View(ctx, (pad + half) * k, (lay.y.roof + s.W / 2) * k, k, k, seed + 3),
    front: at(pad + s.W / 2, -1, lay.y.ends, 4),
    rear: at(pad * 3 + s.W * 1.5, 1, lay.y.ends, 5),
  };
  // each view stays in its own strip (with a little to spare, for the smaller mip levels)
  const edge = 5 / TEXELS;
  const wrapV = (view: View, a0: number, a1: number, z0: number, z1: number) =>
    new Proxy(view, {
      get(t, p) {
        const f = (t as unknown as Record<string | symbol, unknown>)[p];
        if (typeof f !== 'function') return f;
        return (...args: unknown[]) => t.clip(a0 - edge, a1 + edge, z0 - edge, z1 + edge, () => (f as (...x: unknown[]) => void).apply(t, args));
      },
    });
  v.sides = v.sides.map((x) => wrapV(x, -half, half, lay.zb, lay.zb + H));
  v.roof = wrapV(v.roof, -half, half, -s.W / 2, s.W / 2);
  v.front = wrapV(v.front, -s.W / 2, s.W / 2, lay.zb, lay.zb + H);
  v.rear = wrapV(v.rear, -s.W / 2, s.W / 2, lay.zb, lay.zb + H);
  PAINTS[s.paint](v);
  return { ctx, w, h };
}

/** smooth noise that repeats every 256, four octaves apart ready to look up */
const NOISE = (() => {
  const n = new Float32Array(65536);
  for (let i = 0; i < 65536; i++) n[i] = hash(i * 1.37 + 0.5);
  return n;
})();
const noise = (x: number, y: number) => {
  const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
  const a = NOISE[((yi & 255) << 8) | (xi & 255)], b = NOISE[((yi & 255) << 8) | ((xi + 1) & 255)];
  const c = NOISE[(((yi + 1) & 255) << 8) | (xi & 255)], d = NOISE[(((yi + 1) & 255) << 8) | ((xi + 1) & 255)];
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
};

export function bake(kind: string, scale: number): Skin {
  const s = CARS[kind], lay = layoutOf(s);
  const { ctx, w, h } = draw(s, scale, (a, b) => new OffscreenCanvas(a, b));
  const [C, B, H] = ctx.map((c) => c.getImageData(0, 0, w, h).data);
  const n = w * h, px = TEXELS * scale;
  // per texel: colour ×3, solid; normal ×3, the square of the microfacets' spread, metal
  let col = new Float32Array(n * 4), mat = new Float32Array(n * 5);
  const loco = s.nose ? 1 : 0.55, K = 0.0003 * px;
  for (let y = 0; y < h; y++) {
    const my = y / px;
    // how far up the car: road dirt settles low down, on the sides and ends
    const strip = my < lay.y.left - 0.1 ? lay.y.right : my < lay.y.roof - 0.1 ? lay.y.left : my < lay.y.ends - 0.1 ? -1 : lay.y.ends;
    const up = strip < 0 ? 9 : lay.hs - (my - strip);
    const low = strip < 0 ? 0 : Math.max(0, 1 - up / 1.5);
    const soot = strip < 0 ? 0.4 : 0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x, i4 = i * 4, mx = x / px;
      const hx = H[(i + (x < w - 1 ? 1 : 0)) * 4] - H[(i - (x > 0 ? 1 : 0)) * 4];
      const hy = H[(i + (y < h - 1 ? w : 0)) * 4] - H[(i - (y > 0 ? w : 0)) * 4];
      const glass = B[i4 + 2] / 255, metal = B[i4 + 1] / 255;
      const cloud = noise(mx * 1.1 + 7, my * 1.7), fine = noise(mx * 9, my * 14), streak = noise(mx * 11 + 31, my * 0.8);
      // sheet metal is never quite flat: long, shallow dents that bend reflections
      const wob = metal > 0.5 ? 0.011 : 0.005;
      const bx = (noise(mx * 1.6 + 40, my * 2.3) - 0.5) * wob, by = (noise(mx * 1.1 + 90, my * 2.9 + 13) - 0.5) * wob * 1.6;
      let nx = -hx * 0.5 * K + bx, ny = -hy * 0.5 * K + by;
      const l = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      nx *= l;
      ny *= l;
      // grime: brake dust low down, streaks from the roof, soot on top
      let dirt = loco * (low * low * (0.35 + 0.5 * cloud) + 0.16 * Math.max(0, streak - 0.55) * 2 + soot * cloud * 0.55 + 0.05);
      // and it stays in the grooves
      const hc = H[i4], ho = (H[Math.max(0, i - w) * 4] + H[Math.min(n - 1, i + w) * 4]) / 2;
      if (ho > hc) dirt += Math.min(0.3, (ho - hc) * 0.008);
      dirt = Math.min(0.7, dirt) * (1 - glass);
      const tone = 1 + (cloud - 0.5) * 0.06 + (fine - 0.5) * 0.04;
      col[i4] = C[i4] * tone * (1 - dirt) + 74 * dirt;
      col[i4 + 1] = C[i4 + 1] * tone * (1 - dirt) + 66 * dirt;
      col[i4 + 2] = C[i4 + 2] * tone * (1 - dirt) + 57 * dirt;
      col[i4 + 3] = 255 * (1 - glass);
      const r = Math.min(1, Math.max(0.04, B[i4] / 255 + (1 - glass) * ((fine - 0.5) * 0.1 + (cloud - 0.5) * 0.1 + dirt * 0.55)));
      const q = i * 5;
      mat[q] = nx;
      mat[q + 1] = ny;
      mat[q + 2] = l;
      mat[q + 3] = r ** 4;
      mat[q + 4] = metal * (1 - dirt * 0.5);
    }
  }
  const out: Skin = { w, h, colour: [], matter: [] };
  let lw = w, lh = h;
  for (;;) {
    const m = lw * lh, a = new Uint8Array(m * 4), b = new Uint8Array(m * 4);
    for (let i = 0; i < m; i++) {
      for (let k = 0; k < 4; k++) a[i * 4 + k] = Math.min(255, Math.max(0, col[i * 4 + k] + 0.5));
      const q = i * 5, len = Math.min(1, Math.hypot(mat[q], mat[q + 1], mat[q + 2])) || 1;
      // detail too small to see still scatters: what the normals lose in averaging, the
      // roughness gains (fluted steel far away gleams like rough steel, and doesn't sparkle)
      const spread = (2 * (1 - len)) / len;
      b[i * 4] = Math.round((mat[q] / len) * 127 + 128);
      b[i * 4 + 1] = Math.round((mat[q + 1] / len) * 127 + 128);
      b[i * 4 + 2] = Math.round(Math.min(1, (mat[q + 3] + spread) ** 0.25) * 255);
      b[i * 4 + 3] = Math.round(mat[q + 4] * 255);
    }
    out.colour.push(a);
    out.matter.push(b);
    if (lw === 1 && lh === 1) break;
    const nw = Math.max(1, lw >> 1), nh = Math.max(1, lh >> 1);
    const nc = new Float32Array(nw * nh * 4), nm = new Float32Array(nw * nh * 5);
    for (let y = 0; y < nh; y++)
      for (let x = 0; x < nw; x++) {
        const x0 = Math.min(lw - 1, x * 2), x1 = Math.min(lw - 1, x * 2 + 1), y0 = Math.min(lh - 1, y * 2) * lw, y1 = Math.min(lh - 1, y * 2 + 1) * lw;
        const o = y * nw + x;
        for (let k = 0; k < 4; k++) nc[o * 4 + k] = (col[(y0 + x0) * 4 + k] + col[(y0 + x1) * 4 + k] + col[(y1 + x0) * 4 + k] + col[(y1 + x1) * 4 + k]) / 4;
        for (let k = 0; k < 5; k++) nm[o * 5 + k] = (mat[(y0 + x0) * 5 + k] + mat[(y0 + x1) * 5 + k] + mat[(y1 + x0) * 5 + k] + mat[(y1 + x1) * 5 + k]) / 4;
      }
    col = nc;
    mat = nm;
    lw = nw;
    lh = nh;
  }
  return out;
}
