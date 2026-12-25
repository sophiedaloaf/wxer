// Finds supercells in a Level II volume, and what their rotation looks like near the ground.
//
// What's found is what radar shows, not what anyone saw:
//  1. unfold  each tilt's velocities (radar can't tell +30 from −26 m/s when it tops out at 28)
//  2. look    for places where wind toward the radar sits beside wind away from it
//  3. stack   those up through the tilts: a deep column of them, in a tall strong storm, is a
//             mesocyclone, which makes the storm a supercell
//  4. low     down, a sharp change from one beam to the next is a tight couplet; with low
//             correlation in strong echo on top of it (things that aren't rain), it's lofted
//             debris: the signature of a tornado on the ground
//
//  5. judge   with what people saw: under a warning for an observed tornado the couplet alone is
//             enough, for as long as there is one (see judge)
//
// Thresholds follow common National Weather Service practice, set a little on the strict side.

import { GATE0_KM, GATE_KM, RE_KM, ROWS } from './parse.ts';
import { polarToLocal, type Site } from './prep.ts';

const DEG = Math.PI / 180;

export interface StormCell {
  /** middle of the rotation, km east and north of the radar (as the clouds' grid has it) */
  x: number;
  y: number;
  /** radius of the mesocyclone, km */
  r: number;
  /** 1: counter-clockwise from above, −1: clockwise */
  spin: 1 | -1;
  /** rotational velocity, m/s: half the difference between its two sides */
  vrot: number;
  /** strongest change from beam to beam near the ground, m/s */
  delta: number;
  /** height of its 30 dBZ echo top, km above sea level */
  top: number;
  tight: boolean;
  debris: boolean;
  /**
   * How big a tornado is likely to be, 0 (a rope) … 1 (a wedge). Radar can't see the funnel:
   * this goes by how much debris there is, how high it's thrown and how violent the couplet is,
   * which all go with size, loosely.
   */
  size: number;
  /** a supercell in its own right; false: a whirl in a squall line or a small storm, of interest only under a warning */
  lone: boolean;
  /** how much of a tornado to show: 1 on the ground, less: lifted and thinning, 0 none */
  torn: number;
  /** it's under a warning for an observed tornado */
  seen: boolean;
}

/** A tornado warning in force that says the tornado was observed. */
export interface Observed {
  /** its outlines, longitude and latitude */
  rings: [number, number][][];
  /** what damage it warns of: 0 not said, 1 considerable, 2 catastrophic */
  damage: 0 | 1 | 2;
}

/** What a tornado of that size usually looks like. */
export const shapeOf = (size: number) => (size < 0.25 ? 'rope' : size < 0.5 ? 'cone' : size < 0.72 ? 'stovepipe' : 'wedge');

export interface StormInput {
  ref: Uint8Array;
  refW: number;
  vel: Uint8Array;
  velW: number;
  /** highest speed each tilt can tell, m/s (0: unknown) */
  nyq: number[];
  rho?: Uint8Array;
  rhoW: number;
  tilts: number[];
  antKm: number;
  site: Site;
}

const MAX_KM = 150; // beyond, the lowest beam is too high and too wide to say
const MAX_CELLS = 4, MAX_OTHERS = 6;
const NONE = -999;

/** One tilt's velocities in m/s, unfolded; NONE where there's no echo to speak of. */
function unfold(inp: StormInput, t: number, G: number): Float32Array {
  const { vel, velW, ref, refW } = inp;
  const n = ROWS * G;
  const out = new Float32Array(n).fill(NONE);
  for (let r = 0; r < ROWS; r++) {
    const a = (t * ROWS + r) * velW, b = (t * ROWS + r) * refW;
    for (let g = 0; g < G; g++) {
      const c = vel[a + g];
      if (c >= 2 && ref[b + g] >= 86) out[r * G + g] = (c - 129) / 2; // (10 dBZ and up)
    }
  }
  const ny = inp.nyq[t];
  if (!(ny > 5)) return out;
  // patches of like velocity: connected cells in the same third of what the tilt can tell
  const id = new Int32Array(n).fill(-1);
  const third = (v: number) => Math.max(0, Math.min(2, Math.floor(((v + ny) / (2 * ny)) * 3)));
  const stack = new Int32Array(n);
  let count = 0;
  for (let s = 0; s < n; s++) {
    if (out[s] === NONE || id[s] >= 0) continue;
    const k = third(out[s]);
    let top = 0;
    stack[top++] = s;
    id[s] = count;
    while (top) {
      const c = stack[--top], g = c % G, r = (c - g) / G;
      const near = [g ? c - 1 : -1, g < G - 1 ? c + 1 : -1, ((r + 1) % ROWS) * G + g, ((r + ROWS - 1) % ROWS) * G + g];
      for (const q of near)
        if (q >= 0 && id[q] < 0 && out[q] !== NONE && third(out[q]) === k) {
          id[q] = count;
          stack[top++] = q;
        }
    }
    count++;
  }
  // how patches differ along their borders; the longest borders are trusted first
  const edges = new Map<number, [n: number, sum: number]>();
  const meet = (a: number, b: number) => {
    if (id[a] < 0 || id[b] < 0 || id[a] === id[b]) return;
    const flip = id[a] > id[b];
    const key = flip ? id[b] * count + id[a] : id[a] * count + id[b];
    let e = edges.get(key);
    if (!e) edges.set(key, (e = [0, 0]));
    e[0]++;
    e[1] += flip ? out[a] - out[b] : out[b] - out[a];
  };
  for (let r = 0; r < ROWS; r++)
    for (let g = 0; g < G; g++) {
      const c = r * G + g;
      if (id[c] < 0) continue;
      if (g < G - 1) meet(c, c + 1);
      meet(c, ((r + 1) % ROWS) * G + g);
    }
  const parent = Int32Array.from({ length: count }, (_, i) => i), folds = new Int32Array(count);
  const find = (i: number): [root: number, folds: number] => {
    let f = 0;
    while (parent[i] !== i) {
      f += folds[i];
      i = parent[i];
    }
    return [i, f];
  };
  const size = new Int32Array(count);
  for (let c = 0; c < n; c++) if (id[c] >= 0) size[id[c]]++;
  for (const [key, [m, sum]] of [...edges].sort((a, b) => b[1][0] - a[1][0])) {
    const b = key % count, a = (key - b) / count;
    const [ra, fa] = find(a), [rb, fb] = find(b);
    if (ra === rb) continue;
    // b must come down by this many folds to match a
    const d = -Math.round(sum / m / (2 * ny)) + fa - fb;
    const [root, kid, f] = size[ra] >= size[rb] ? [ra, rb, d] : [rb, ra, -d];
    parent[kid] = root;
    folds[kid] = f;
    size[root] += size[kid];
  }
  for (let c = 0; c < n; c++) if (id[c] >= 0) out[c] += find(id[c])[1] * 2 * ny;
  return out;
}

interface Feature {
  t: number;
  x: number;
  y: number;
  /** height above the radar, km */
  h: number;
  range: number;
  row: number;
  gate: number;
  spin: 1 | -1;
  vrot: number;
  /** distance from its strongest inbound to its strongest outbound, km */
  wide: number;
  delta: number;
  dRow: number;
  dGate: number;
}

const wrap = (r: number) => ((r % ROWS) + ROWS) % ROWS;

/**
 * Is it a whirl, rather than part of a line? Along a gust front (or where unfolding went
 * wrong) the same change goes on for miles; around a whirl it's gone a few km away.
 */
function compact(V: Float32Array, G: number, row: number, gate: number, d: number): boolean {
  const rowKm = (GATE0_KM + gate * GATE_KM) * 0.5 * DEG;
  const step = Math.max(2, Math.round(1.4 / rowKm));
  let on = 0;
  for (let k = 0; k < 16; k++) {
    const a = (k / 16) * 2 * Math.PI;
    const r = row + Math.round((5.5 * Math.sin(a)) / rowKm), g = gate + Math.round((5.5 * Math.cos(a)) / GATE_KM);
    if (g < 0 || g >= G) continue;
    // (the most of a few places thereabouts: a line needn't run quite straight)
    let most = 0;
    for (let j = -1; j <= 1; j++) {
      const p = V[wrap(r + step + j) * G + g], q = V[wrap(r - step + j) * G + g];
      if (p !== NONE && q !== NONE) most = Math.max(most, (p - q) * Math.sign(d));
    }
    if (most > 0.55 * Math.abs(d)) on++;
  }
  return on < 3;
}

/** Where winds in opposite directions sit side by side in one tilt. */
function features(inp: StormInput, t: number, V: Float32Array, G: number): Feature[] {
  const el = inp.tilts[t] * DEG;
  const found: { c: number; d: number }[] = [];
  const at = (r: number, g: number) => V[wrap(r) * G + g];
  for (let g = 12; g < G - 2; g++) {
    const range = GATE0_KM + g * GATE_KM;
    const step = Math.max(2, Math.round(1.4 / (range * 0.5 * DEG))); // rows either side: ~1.4 km
    if (step > 40) continue;
    for (let r = 0; r < ROWS; r++) {
      if (at(r, g) === NONE) continue;
      let a = 0, b = 0, na = 0, nb = 0;
      for (let k = -1; k <= 1; k++) {
        const p = at(r + step, g + k), q = at(r - step, g + k);
        if (p !== NONE) (a += p), na++;
        if (q !== NONE) (b += q), nb++;
      }
      if (na < 2 || nb < 2) continue;
      const d = a / na - b / nb;
      if (Math.abs(d) >= 16) found.push({ c: r * G + g, d });
    }
  }
  found.sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
  const out: Feature[] = [];
  for (const { c, d } of found) {
    const gate = c % G, row = (c - gate) / G, range = GATE0_KM + gate * GATE_KM;
    const rowKm = range * 0.5 * DEG;
    const h = Math.sqrt(range * range + RE_KM * RE_KM + 2 * range * RE_KM * Math.sin(el)) - RE_KM;
    if (out.some((f) => Math.hypot(f.gate * GATE_KM - gate * GATE_KM, (((f.row - row + ROWS * 1.5) % ROWS) - ROWS / 2) * rowKm) < 7)) continue;
    const spin = d > 0 ? 1 : -1;
    if (!compact(V, G, row, gate, d)) continue;
    // its two sides: the strongest wind each way within 5 km (a few cells' worth, not one)
    const hi: [number, number, number][] = [], lo: [number, number, number][] = [];
    const R = Math.min(60, Math.ceil(4 / rowKm)), S = Math.ceil(2.5 / GATE_KM);
    let seen = 0, all = 0;
    for (let j = -R; j <= R; j++)
      for (let i = -S; i <= S; i++) {
        const g = gate + i;
        if (g < 0 || g >= G) continue;
        all++;
        const v = at(row + j, g);
        if (v === NONE) continue;
        seen++;
        if (j) (j * spin > 0 ? hi : lo).push([v, j, i]);
      }
    if (seen < all * 0.4 || hi.length < 8 || lo.length < 8) continue;
    hi.sort((a, b) => b[0] - a[0]);
    lo.sort((a, b) => a[0] - b[0]);
    const P = hi[Math.floor(hi.length * 0.06)], Q = lo[Math.floor(lo.length * 0.06)];
    const vrot = (P[0] - Q[0]) / 2;
    if (vrot < 10) continue;
    // from one beam to the next, over two gates in a row
    let delta = 0, dRow = row, dGate = gate;
    const near = Math.ceil(2.5 / rowKm);
    for (let j = -near; j <= near; j++)
      for (let i = -8; i <= 8; i++) {
        const g = gate + i;
        if (g < 0 || g + 1 >= G) continue;
        let w = Infinity;
        for (let k = 0; k < 2; k++) {
          const a = at(row + j + 1, g + k), b = at(row + j - 1, g + k);
          w = Math.min(w, a === NONE || b === NONE ? 0 : (a - b) * spin);
        }
        if (w > delta) (delta = w), (dRow = row + j), (dGate = g);
      }
    const s = RE_KM * Math.asin((range * Math.cos(el)) / (RE_KM + h));
    const [x, y] = polarToLocal(inp.site, s, (row + 0.5) * 0.5 * DEG);
    out.push({ t, x, y, h, range, row, gate, spin, vrot, wide: Math.hypot((P[1] - Q[1]) * rowKm, (P[2] - Q[2]) * GATE_KM), delta, dRow: wrap(dRow), dGate });
    if (out.length >= 40) break;
  }
  return out;
}

/**
 * How long the band of strong echo a place belongs to is, km. Supercells stand on their own;
 * a squall line runs for a hundred km and more, and is full of little whirls that come and go.
 */
function bandKm(inp: StormInput, t: number, row: number, gate: number): number {
  const { ref, refW } = inp, STEP = 1.5, H = 80, N = 2 * H + 1;
  const range = GATE0_KM + gate * GATE_KM, az = (row + 0.5) * 0.5 * DEG;
  const cx = range * Math.sin(az), cy = range * Math.cos(az);
  const on = (i: number, j: number) => {
    const x = cx + (i - H) * STEP, y = cy + (j - H) * STEP;
    const g = Math.round((Math.hypot(x, y) - GATE0_KM) / GATE_KM);
    return g >= 0 && g < refW && ref[(t * ROWS + wrap(Math.floor(Math.atan2(x, y) / DEG / 0.5))) * refW + g] >= 66 + 2 * 45;
  };
  const seen = new Uint8Array(N * N);
  const todo: number[] = [];
  for (let j = -5; j <= 5; j++) for (let i = -5; i <= 5; i++) if (on(H + i, H + j)) todo.push((H + j) * N + H + i);
  for (const c of todo) seen[c] = 1;
  let n = 0, sx = 0, sy = 0, xx = 0, yy = 0, xy = 0;
  while (todo.length) {
    const c = todo.pop()!, i = c % N, j = (c - i) / N;
    n++, (sx += i), (sy += j), (xx += i * i), (yy += j * j), (xy += i * j);
    for (const [a, b] of [[i + 1, j], [i - 1, j], [i, j + 1], [i, j - 1]])
      if (a >= 0 && a < N && b >= 0 && b < N && !seen[b * N + a] && on(a, b)) (seen[b * N + a] = 1), todo.push(b * N + a);
  }
  if (n < 3) return 0;
  const a = xx / n - (sx / n) ** 2, b = yy / n - (sy / n) ** 2, c = xy / n - (sx * sy) / n / n;
  // (an even line's length is √12 times its spread)
  return STEP * Math.sqrt(12 * ((a + b) / 2 + Math.sqrt(((a - b) / 2) ** 2 + c * c)));
}

export function findStorms(inp: StormInput): StormCell[] {
  const G = Math.min(inp.velW, inp.refW, Math.floor((MAX_KM - GATE0_KM) / GATE_KM));
  const { ref, refW, rho, rhoW, tilts } = inp;
  const all: Feature[] = [];
  for (let t = 0; t < tilts.length; t++) {
    const el = tilts[t] * DEG;
    // (nothing above 10 km matters here)
    const g = Math.min(G, Math.floor((10 / Math.sin(Math.max(el, 0.005)) - GATE0_KM) / GATE_KM));
    if (g > 40) all.push(...features(inp, t, unfold(inp, t, g), g));
  }
  // columns: from the strongest, everything spinning the same way close above and below
  all.sort((a, b) => b.vrot - a.vrot);
  const used = new Set<Feature>();
  const out: (StormCell & { score: number })[] = [];
  for (const f of all) {
    if (used.has(f)) continue;
    const col = [f];
    for (const dir of [1, -1]) {
      let at = f, missed = 0;
      for (let t = f.t + dir; t >= 0 && t < tilts.length && missed < 2; t += dir) {
        let best: Feature | null = null, bd = 5;
        for (const q of all) {
          if (q.t !== t || q.spin !== f.spin || used.has(q)) continue;
          const d = Math.hypot(q.x - at.x, q.y - at.y);
          if (d < bd) (bd = d), (best = q);
        }
        if (best) (at = best), (missed = 0), col.push(best);
        else missed++;
      }
    }
    for (const q of col) used.add(q);
    col.sort((a, b) => a.h - b.h);
    const strong = col.filter((q) => q.vrot >= 14);
    if (col.length < 2) continue;
    // deep, and reaching up into the middle of the storm
    const hs = strong.map((q) => q.h), highest = hs[hs.length - 1] ?? 0;
    let lone = strong.length > 1 && highest - hs[0] >= 1.8 && highest >= 3;

    // in a tall, strong storm: the echo over a 10 km circle around it
    const low = col[0];
    let top = 0, core = 0;
    for (let t = 0; t < tilts.length; t++) {
      const el = tilts[t] * DEG;
      const ground = low.range * Math.cos(tilts[low.t] * DEG);
      const g0 = Math.round((ground / Math.cos(el) - GATE0_KM) / GATE_KM), dg = Math.round(9 / GATE_KM);
      const dr = Math.min(90, Math.ceil(9 / (low.range * 0.5 * DEG)));
      let tall = 0;
      for (let j = -dr; j <= dr; j++)
        for (let g = Math.max(0, g0 - dg); g <= Math.min(refW - 1, g0 + dg); g += 2) {
          const c = ref[(t * ROWS + wrap(low.row + j)) * refW + g];
          if (c >= 126) tall++;
          if (c >= 66 + 100) core++;
        }
      const range = GATE0_KM + g0 * GATE_KM;
      if (tall >= 12) top = Math.max(top, Math.sqrt(range * range + RE_KM * RE_KM + 2 * range * RE_KM * Math.sin(el)) - RE_KM);
    }
    // (close in, the radar doesn't look that high)
    if (core < 20) continue;
    if (top < Math.min(7, 0.7 * low.range * Math.tan(tilts[tilts.length - 1] * DEG))) lone = false;

    // near the ground
    const near = col.filter((q) => q.h < 3);
    const sharp = near.reduce<Feature | null>((m, q) => (!m || q.delta > m.delta ? q : m), null);
    const delta = sharp?.delta ?? 0;
    // (a jump of just what unfolding adds is taken for real only if another tilt has it too)
    const folded = !!sharp && Math.abs(delta - 2 * inp.nyq[sharp.t]) < 5 && !near.some((q) => q !== sharp && q.delta >= 20);
    const tight = !!sharp && delta >= 25 && sharp.vrot >= 15 && !folded;
    let debris = false, area = 0, lofted = 0;
    if (lone && tight && rho)
      for (const q of col) {
        if (q.h > 6 || (q.h < 3 ? q.delta < 20 : !debris)) continue;
        const range = GATE0_KM + q.dGate * GATE_KM, rowKm = range * 0.5 * DEG;
        const dr = Math.ceil(3 / rowKm), dg = Math.ceil(3 / GATE_KM);
        let km2 = 0, all = 0;
        for (let j = -dr; j <= dr; j++)
          for (let i = -dg; i <= dg; i++) {
            const g = q.dGate + i;
            const far = Math.hypot(j * rowKm, i * GATE_KM);
            if (g < 0 || g >= rhoW || g >= refW || far > 3) continue;
            const row = (q.t * ROWS + wrap(q.dRow + j));
            const c = rho[row * rhoW + g];
            // correlation 0.2 … 0.80 in 35 dBZ and more
            if (c >= 2 && c <= 179 && ref[row * refW + g] >= 136) {
              all += rowKm * GATE_KM;
              if (far <= 1.6) km2 += rowKm * GATE_KM;
            }
          }
        if (km2 < 1) continue;
        if (q.h < 3) debris = true;
        // (a wide beam far out smears the debris wider than it is)
        area = Math.max(area, all - (range * DEG) ** 2);
        lofted = Math.max(lofted, q.h);
      }
    // squall lines are full of whirls, but they aren't supercells
    if (!debris && bandKm(inp, low.t, low.row, low.gate) > 85) lone = false;
    const turning = !!sharp && delta >= WEAK && sharp.vrot >= 10;
    if (!lone && !turning) continue;
    // where it's drawn: over the sharpest part, if there's one, else the middle of the column
    const on = tight || turning, at = on ? sharp! : low;
    const range = GATE0_KM + (on ? at.dGate : at.gate) * GATE_KM, el = tilts[at.t] * DEG;
    const s = RE_KM * Math.asin((range * Math.cos(el)) / (RE_KM + at.h));
    const [x, y] = polarToLocal(inp.site, s, ((on ? at.dRow : at.row) + 0.5) * 0.5 * DEG);
    const vrot = f.vrot;
    const size = debris ? 0.4 * part(area, 1, 12) + 0.35 * part(delta, 28, 75) + 0.25 * part(lofted, 0.8, 4.5) : 0;
    const wides = (strong.length ? strong : col).map((q) => q.wide).sort((a, b) => a - b);
    out.push({ x, y, r: Math.max(2, Math.min(5, wides[wides.length >> 1] / 2)), spin: f.spin, vrot, delta, top: top + inp.antKm, tight, debris, size, lone, torn: +debris, seen: false, score: vrot + (tight ? 10 : 0) + (debris ? 100 : 0) - (f.spin < 0 ? 15 : 0) });
  }
  out.sort((a, b) => b.score - a.score);
  // (beside a strong whirl the air turns the other way: that's the same storm)
  const kept: StormCell[] = [];
  for (const lone of [true, false])
    for (const { score: _, ...c } of out)
      if (c.lone === lone && kept.length < (lone ? MAX_CELLS : MAX_CELLS + MAX_OTHERS) && kept.every((k) => Math.hypot(k.x - c.x, k.y - c.y) > (k.spin === c.spin ? 9 : 20))) kept.push(c);
  return kept;
}

const part = (v: number, a: number, b: number) => Math.max(0, Math.min(1, (v - a) / (b - a)));
/** m/s from beam to beam near the ground: any less isn't turning to speak of */
const WEAK = 14;

/**
 * What to show, given the warnings in force. A debris signature is enough on its own. Without
 * one, a warning for an observed tornado is too, but only along with a couplet: warnings stay up
 * long after the tornado has gone. As the couplet weakens the tornado lifts and thins, and with
 * none left there's none, whatever the warning says.
 */
export function judge(found: StormCell[], warned: Observed[], site: Site): StormCell[] {
  const cells = found.map((c) => ({ ...c }));
  for (const w of warned) {
    // (a warning is for one tornado: the sharpest whirl in it)
    let best: StormCell | null = null;
    const rank = (c: StormCell) => c.delta + (c.debris ? 100 : 0) + (c.spin > 0 ? 8 : 0);
    for (const c of cells) if (c.delta >= WEAK && within(w, c, site) && (!best || rank(c) > rank(best))) best = c;
    if (!best) continue;
    const size = 0.1 + 0.45 * part(best.delta, 24, 75) + 0.15 * w.damage;
    // (farther out the beam is wider, and smooths a couplet down)
    const full = 25 - 5 * part(Math.hypot(best.x, best.y), 60, 120);
    const down = best.debris || (best.delta >= full && best.vrot >= 13);
    // (squall lines and small storms are full of weak whirls that were never tornadoes)
    if (!down && !best.lone) continue;
    best.seen = true;
    if (best.debris) {
      best.size = Math.max(best.size, Math.min(size, 0.75));
      continue;
    }
    best.torn = down ? 1 : 0.25 + 0.5 * part(best.delta, WEAK, full);
    best.size = down ? size : size * 0.4;
    best.tight ||= down;
  }
  return cells
    .filter((c) => c.lone || c.torn > 0)
    .sort((a, b) => b.torn - a.torn)
    .slice(0, MAX_CELLS);
}

/** is it inside the warning, or a couple of km off its edge? */
function within(w: Observed, c: StormCell, site: Site): boolean {
  const k = 6378.137 * Math.cos(site.lat * DEG), my = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * DEG) / 2));
  return w.rings.some((ring) => {
    let inside = false, near = Infinity;
    const P = ring.map(([lon, lat]) => [(lon - site.lon) * DEG * k - c.x, (my(lat) - my(site.lat)) * k - c.y]);
    for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
      const [ax, ay] = P[j], [bx, by] = P[i];
      if (ay > 0 !== by > 0 && ax + ((bx - ax) * -ay) / (by - ay) > 0) inside = !inside;
      const L = (bx - ax) ** 2 + (by - ay) ** 2, t = L ? Math.max(0, Math.min(1, -(ax * (bx - ax) + ay * (by - ay)) / L)) : 0;
      near = Math.min(near, Math.hypot(ax + t * (bx - ax), ay + t * (by - ay)));
    }
    return inside || near < 2.5;
  });
}
