// How supercells look in the Clouds product (found by src/level2/storms.ts): shared by the
// live clouds (VolumeLayer) and the ray tracer (CloudTracer).
//
//  - every supercell: an updraft tower (built into the grid, prep.ts), banded like a barber
//    pole, over a cloud base that hangs lower under it
//  - a tight couplet: its clouds turn, the way the radar says
//  - and debris lofted there, or a couplet where a tornado was observed (storms.ts, judge): a funnel down to the ground, in a skirt of dust. Thin and kinked
//    (a rope), tapering (a cone), a column (a stovepipe) or wider than it's tall (a wedge),
//    by how big radar suggests it is; anything between is a blend
//
// Sizes are roughly true; the turning is much faster than life (a real mesocyclone takes a
// quarter of an hour to go round once, too slow to see).

import type { StormCell } from '../level2/storms.ts';
import type { Slot } from './VolumeLayer.ts';

export const MAX_STORMS = 4;
/** seconds the clouds take to go round once; a funnel is up to four times as quick (see twister) */
const ROUND = 60;

export interface ShownStorm {
  x: number;
  y: number;
  r: number;
  top: number;
  spin: number;
  /** 0…1: how much of it there is, is turning, is a tornado (between scans, in between) */
  k: number;
  tight: number;
  torn: number;
  /** 0 a rope … 1 a wedge */
  size: number;
}

/** The storms of what's on screen, carried along with the clouds. w: how far from the first scan to the second. */
export function stormsNow(slots: Slot[], w: number): ShownStorm[] {
  const lists = slots.map(({ cells, motion: m, dtMin }) =>
    (cells ?? []).map((c: StormCell): ShownStorm => {
      let { x, y } = c;
      if (m && dtMin) {
        const at = (v: number) => Math.max(0, Math.min(m.m - 1, Math.floor(((v + m.rKm) / (2 * m.rKm)) * m.m)));
        const o = (at(c.y) * m.m + at(c.x)) * 2;
        x += m.field[o] * dtMin;
        y += m.field[o + 1] * dtMin;
      }
      return { x, y, r: c.r, top: c.top, spin: c.spin, k: 1, tight: +c.tight, torn: c.torn, size: c.size };
    }),
  );
  if (lists.length < 2) return (lists[0] ?? []).slice(0, MAX_STORMS);
  w = Math.max(0, Math.min(1, w));
  // (one that's forming or dying out is a rope, however big it is at its height)
  const ROPE = (s: ShownStorm) => Math.min(s.size, 0.08);
  const [a, b] = lists, left = new Set(b), out: ShownStorm[] = [];
  for (const p of a) {
    let q: ShownStorm | null = null, d = 12;
    for (const c of left) {
      const e = Math.hypot(c.x - p.x, c.y - p.y);
      if (c.spin === p.spin && e < d) (d = e), (q = c);
    }
    if (q) {
      left.delete(q);
      const f = (u: number, v: number) => u + (v - u) * w;
      out.push({ x: f(p.x, q.x), y: f(p.y, q.y), r: f(p.r, q.r), top: f(p.top, q.top), spin: p.spin, k: 1, tight: f(p.tight, q.tight), torn: f(p.torn, q.torn), size: f(p.torn ? p.size : ROPE(q), q.torn ? q.size : ROPE(p)) });
    } else out.push({ ...p, k: 1 - w });
  }
  for (const c of left) out.push({ ...c, k: w });
  return out
    .filter((c) => c.k > 0.01)
    .sort((p, q) => q.k * (1 + q.tight + 2 * q.torn) - p.k * (1 + p.tight + 2 * p.torn))
    .slice(0, MAX_STORMS);
}

/** Hand them to a program that has GLSL_STORMS in it. */
export function setStorms(g: WebGL2RenderingContext, L: (n: string) => WebGLUniformLocation | null, storms: ShownStorm[], time: number) {
  g.uniform1i(L('u_nStorm'), storms.length);
  if (!storms.length) return;
  const a = new Float32Array(MAX_STORMS * 4), b = new Float32Array(MAX_STORMS * 4);
  const turn = ((time / ROUND) % 1) * 2 * Math.PI;
  storms.forEach((s, i) => {
    a.set([s.x, s.y, s.r, s.k], i * 4);
    b.set([s.spin * turn, s.k * s.tight, s.k * s.torn, s.spin], i * 4);
  });
  g.uniform4fv(L('u_storm'), a);
  g.uniform4fv(L('u_stormB'), b);
  g.uniform1fv(L('u_stormSize'), Float32Array.from({ length: MAX_STORMS }, (_, i) => storms[i]?.size ?? 0));
}

/** (needs u_base, u_ground, u_sun and u_exag declared before it, and STORM_NOISE(p, lod): noise that repeats every 1, of
 * STORM_TEXELS a side; STORM_DARK leaves the light out, and needs rnd()) */
export const GLSL_STORMS = `
uniform int u_nStorm;
uniform vec4 u_storm[${MAX_STORMS}];   // x, y, radius, how much of it there is
uniform vec4 u_stormB[${MAX_STORMS}];  // how far it has turned, how much it turns, how much of a tornado, which way
uniform float u_stormSize[${MAX_STORMS}]; // 0 a rope ... 1 a wedge
// what goes with size, at a rope, a cone, a stovepipe and a wedge
float bySize(float s, vec4 v) { return s < 0.35 ? mix(v.x, v.y, s / 0.35) : s < 0.62 ? mix(v.y, v.z, (s - 0.35) / 0.27) : mix(v.z, v.w, min((s - 0.62) / 0.2, 1.0)); }
const float LOW_R = 3.2;               // km: what hangs under a storm is within this
const float LOW_SIGMA = 20.0;          // its extinction per km, at most
vec2 turnBack(vec2 d, float a) { float c = cos(a), s = sin(a); return vec2(c * d.x + s * d.y, c * d.y - s * d.x); }
// Is p in a storm's updraft? at: the place turned back to where that bit of cloud started;
// x: how much it turns, y: how strongly it's banded.
vec2 whirl(vec3 p, out vec3 at) {
  vec2 best = vec2(0.0);
  at = p;
  for (int i = 0; i < u_nStorm; i++) {
    vec2 d = p.xy - u_storm[i].xy;
    float r = length(d) / u_storm[i].z;
    if (r > 2.2) continue;
    float w = 1.0 - smoothstep(1.4, 2.2, r);
    if (w * u_storm[i].w <= best.y) continue;
    best = vec2(w * u_stormB[i].y, w * u_storm[i].w);
    at.xy = turnBack(d, u_stormB[i].x);
  }
  return best;
}
// bands winding up around the tower
float bands(vec3 at, float stretch) {
  float r = length(at.xy);
  return sin(2.0 * atan(at.y, at.x + 1e-5) + at.z * stretch * 0.9 + r * 0.8) * smoothstep(0.3, 1.5, r);
}
// how much of the rain and of the radar's own lump of debris is left around a tornado
float cleared(vec3 p) {
  float k = 1.0;
  for (int i = 0; i < u_nStorm; i++) {
    float r = length(p.xy - u_storm[i].xy);
    // (and most of the rain for some way round: many are wrapped in so much that nobody would see them)
    k *= (1.0 - 0.92 * u_stormB[i].z * (1.0 - smoothstep(1.7, LOW_R, r))) * (1.0 - 0.88 * u_stormB[i].z * (1.0 - smoothstep(6.0, 13.0, r)));
  }
  return mix(k, 1.0, smoothstep(u_base - 0.2, u_base + 0.2, p.z));
}
// noise that repeats every 'size' km, no finer than a pixel can show
vec3 grainAt(vec3 p, float size, float foot) { return STORM_NOISE(p / size, max(log2(max(foot, 1e-4) * STORM_TEXELS / size), 0.0)); }

// One tornado's density at p (0...1). dust: how much of that is dirt rather than droplets.
// Nothing about it is round or even: the axis wanders, the walls are torn by streaks that
// wind up round them, and what's further out goes round more slowly.
float twister(vec3 p, int i, float time, float foot, int fine, out float dust) {
  dust = 0.0;
  vec4 S = u_storm[i], B = u_stormB[i];
  float H = u_base - u_ground, h = (u_base - p.z) / H;
  if (B.z < 0.01 || h < -0.1 || h > 1.02) return 0.0;
  vec2 d = p.xy - S.xy;
  float sz = u_stormSize[i], big = bySize(sz, vec4(0.3, 0.52, 0.68, 1.15));  // (big: how far its dust spreads)
  if (dot(d, d) > 9.6) return 0.0;
  float up = (1.0 - h) * H, z = up * u_exag, hc = clamp(h, 0.0, 1.0), seed = float(i) * 0.37;
  // the axis: a lean, a slow wander, a kink or two
  vec2 wa = STORM_NOISE(vec3(hc * 0.21 + seed, time * 0.0045, 0.13 + seed), 0.0).rg - 0.5;
  vec2 wb = STORM_NOISE(vec3(0.71, hc * 0.6 + seed, time * 0.011), 0.0).gr - 0.5;
  // (a rope leans and snakes the most; a wedge hardly moves)
  float bend = bySize(sz, vec4(1.5, 0.75, 0.55, 0.4));
  vec2 q = d - bend * (vec2(0.3, -0.16) * hc * hc + wa * 1.1 * hc + wb * mix(0.55, 0.2, min(sz * 3.0, 1.0)) * hc);
  float r = length(q);
  if (r > 2.4 * max(big, 0.8)) return 0.0;

  // ---- the funnel
  float rf = mix(bySize(sz, vec4(0.13, 0.36, 0.34, 0.95)), bySize(sz, vec4(0.03, 0.06, 0.17, 0.55)), pow(hc, bySize(sz, vec4(0.22, 0.4, 0.4, 0.6)))), body = 0.0;
  if (r < rf * 2.4) {
    // (streaks: the noise is drawn out along a line that winds round as it climbs)
    // (whole turns, or it would jump when the clock comes round; a wide one is slower to go round)
    vec2 f = turnBack(q, B.x * (sz < 0.5 ? 4.0 : sz < 0.72 ? 3.0 : 2.0) - B.w * (h * 4.2 + r * 1.6) * bySize(sz, vec4(1.2, 1.0, 0.6, 0.16)));
    vec3 s = vec3(f, z * 0.42 - time * 0.035);
    // (its creases are in proportion to it)
    float g = clamp(big, 0.45, 1.0);
    s /= g;
    float ft = foot / g;
    vec3 n1 = grainAt(s, 1.7, ft), n2 = grainAt(s + n1 * 0.09, 0.56, ft);
    // (the noise bites as deep in km, not in proportion: a rope isn't torn apart by it)
    float bite = clamp(0.18 / rf, 0.3, 0.8) * smoothstep(0.0, 0.16, rf);
    float rag = (n1.g - 0.5) * 0.85 + (n2.b - 0.5) * 0.5, skin = 0.5;
    if (fine > 0) {
      skin = grainAt(s * vec3(1.0, 1.0, 0.8) + n2 * 0.03, 0.19, ft).g;
      rag += (skin - 0.5) * 0.28;
    }
    if (fine > 1) {
      float s4 = grainAt(vec3(f, z * 0.6 - time * 0.05) / g + n2.gbr * 0.02, 0.067, ft).b;
      rag += (s4 - 0.5) * 0.15;
      skin = skin * 0.65 + s4 * 0.35;
    }
    float edge = 1.0 + rag * bite - r / rf;
    body = smoothstep(0.0, 0.55, edge) * (0.5 + 0.6 * skin);
    // shreds of cloud hanging off it, a little behind in the turn
    vec2 o = turnBack(q, B.x * (sz < 0.72 ? 2.0 : 1.0) - B.w * h * 2.6 * bySize(sz, vec4(1.2, 1.0, 0.6, 0.16)));
    float sh = grainAt(vec3(o, z * 0.5 - time * 0.02), 0.83, foot).g * 0.6 + n2.g * 0.4;
    body = max(body, smoothstep(-1.15, -0.1, edge) * smoothstep(0.56, 0.86, sh) * 0.22);
    // toward the ground the droplets come and go
    body *= mix(1.0, smoothstep(0.3, 0.62, n1.g * 0.55 + n2.g * 0.45), 0.75 * smoothstep(0.6, 1.0, h) * smoothstep(0.1, 0.4, sz));
    float reach = B.z * 1.2 + (n1.r - 0.5) * 0.25;
    body *= 1.0 - smoothstep(reach - 0.16, reach, h);
  }

  // ---- dirt and wreckage
  float dirt = 0.0, full = smoothstep(0.75, 1.0, B.z);
  float rr = r;
  r /= big * 1.45; up /= mix(0.45, 1.05, sz);  // (from here on, in units of its own size)
  if (full > 0.0 && up < 1.0 && r > 0.02) {
    // it goes round in rings, slower outward: each blends into the next
    float out_ = smoothstep(0.45, 0.85, r);
    vec2 fi = turnBack(q, B.x * (sz < 0.72 ? 3.0 : 2.0) - B.w * 1.8 * log(rr + 0.12)), fo = turnBack(q, B.x - B.w * 2.6 * log(rr + 0.12));
    vec3 a = vec3(fi, z - time * 0.06), b = vec3(fo, z - time * 0.03) + 0.4;
#ifdef STORM_DARK
    // (the ray tracer averages many looks anyway: one or the other each time)
    if (rnd() < out_) a = b;
    #define RINGS(k, size) grainAt(a * k, size, foot)
#else
    #define RINGS(k, size) mix(out_ < 0.999 ? grainAt(a * k, size, foot) : vec3(0.0), out_ > 0.001 ? grainAt(b * k, size, foot) : vec3(0.0), out_)
#endif
    vec3 m1 = RINGS(1.0, 2.1);
    a += (m1 - 0.5) * 0.25; b += (m1 - 0.5) * 0.25;
    vec3 m2 = RINGS(1.0, 0.71);
    float puff = m1.g * 0.42 + m2.b * 0.33, share = 0.75;
    vec3 m3 = vec3(0.5), m4 = vec3(0.5);
    if (fine > 0) { a += (m2 - 0.5) * 0.08; b += (m2 - 0.5) * 0.08; m3 = RINGS(1.0, 0.24); puff += m3.g * 0.25; share += 0.25; }
    if (fine > 1) { a += (m3 - 0.5) * 0.03; b += (m3 - 0.5) * 0.03; m4 = RINGS(1.0, 0.083); vec3 m5 = RINGS(1.0, 0.031); puff += m4.b * 0.2 + m5.g * 0.12; share += 0.32; }
    puff /= share;
    // a column of it round the funnel, a skirt that bulges and shoots out, a thin sheet along the ground
    float col = exp(-r * r / (0.09 + 0.1 * m1.r)) * exp(-up * (1.0 + 2.2 * m1.b)) * 0.95;
    float wide = 0.55 + 0.75 * m1.g;
    float skirt = exp(-pow(r / wide, 2.4) * 1.5) * exp(-up * (4.4 + 4.0 * m1.r));
    float sheet = exp(-r * 1.1) * exp(-up * 15.0) * 0.72;
    float there = max(max(col, skirt), sheet);
    // eaten away by the noise, more where there's less of it
    puff = clamp((puff - 0.5) * 1.35 + 0.5, 0.0, 1.0);
    dirt = smoothstep(0.0, 0.42, there * 1.25 - (1.0 - puff) * 0.95) * (0.2 + 0.85 * puff * puff);
    // and a thin haze of the finest of it, spread wider
    dirt = max(dirt, 0.05 * puff * smoothstep(0.02, 0.3, exp(-r * 1.3 - up * 2.4) - 0.12 * m2.r));
    if (fine > 1) {
      // bits big enough to see, tumbling round in it
      float bit = grainAt(vec3(fi, z * 0.9 - time * 0.11) + m2 * 0.1, 0.05, foot).g;
      dirt = max(dirt, smoothstep(0.84, 0.93, bit) * smoothstep(0.12, 0.4, there) * 0.5);
    }
    dirt *= full;
  }
  float all_ = max(body, dirt);
  dust = all_ > 0.0 ? clamp(dirt / (dirt + body * (1.0 - 0.75 * smoothstep(0.45, 1.0, h)) + 1e-4), 0.0, 1.0) : 0.0;
  return all_;
}

// What hangs under the storms: extinction (0...1), how much of it is dirt, and how lit it is.
// lit: work that out too (light gets in sideways, under the edge of the storm).
vec3 under(vec3 p, float time, float foot, int fine, bool lit) {
  float H = u_base - u_ground, h = (u_base - p.z) / H;  // 0 at the cloud base, 1 on the ground
  vec3 best = vec3(0.0);
  if (H < 0.1 || h < -0.35 || h > 1.02) return best;
  // (only the nearest storm: working out each of them makes the program take ages to build)
  int i = -1;
  float r = LOW_R;
  for (int k = 0; k < u_nStorm; k++) {
    float e = length(p.xy - u_storm[k].xy);
    if (e < r) { r = e; i = k; }
  }
  if (i < 0) return best;
  vec4 S = u_storm[i], B = u_stormB[i];
  vec2 d = p.xy - S.xy;
  // the wall cloud: a ragged step down from the base, lopsided, with scud under it
  if (h < 0.62) {
    vec3 e = vec3(turnBack(d, B.x), p.z * u_exag);
    vec3 n = grainAt(e, 3.1, foot), m = grainAt(e + n * 0.2, 0.93, foot);
    float rag = n.g * 0.6 + m.b * 0.4;
    if (fine > 0) rag = rag * 0.82 + grainAt(e + m * 0.08, 0.31, foot).g * 0.18;
    if (fine > 1) rag = rag * 0.9 + grainAt(e, 0.11, foot).b * 0.1;
    float wide = max(clamp(S.z * 0.6, 1.3, 2.1), B.z * bySize(u_stormSize[i], vec4(1.0, 1.2, 1.3, 1.9))), deep = mix(0.12, 0.3, B.y);
    float fall = max(h, 0.0) / deep;
    float wall = 1.15 - (r + 0.25 * n.r) / wide - 0.42 * fall + (rag - 0.5) * 1.5;
    wall = smoothstep(0.0, 0.4, wall) * smoothstep(-0.35, 0.05, h) * (1.0 - smoothstep(0.9, 1.9, fall)) * 0.8 * S.w;
    if (wall > best.x) best = vec3(wall, 0.0, 0.03 + 0.12 * rag);
  }
  float dust, t = twister(p, i, time, foot, fine, dust);
  if (t <= best.x) return best;
  best = vec3(t, dust, 0.3);
#ifndef STORM_DARK
  if (!lit) return best;
  vec3 L = normalize(vec3(normalize(u_sun.xy + 1e-4), 0.42 / u_exag));
  float od = 0.0, st = fine > 1 ? 0.022 : 0.05, at = 0.0, skip;
  for (int k = 0; k < (fine > 1 ? 5 : fine > 0 ? 4 : 2); k++) {
    od += twister(p + L * (at + st * 0.6), i, time, max(foot, st * 0.4), k > 1 ? 0 : fine, skip) * st;
    at += st;
    st *= 1.9;
  }
  od *= LOW_SIGMA;
  // (it's in the storm's own shade: only what light comes in under the edge, already soft)
  best.z = 0.06 + 0.15 * exp(-od * 0.8) + 0.11 * exp(-od * 0.14);
  // (darker up under the cloud, and a big one is darker altogether)
  // (pale dust out in the open catches a little more)
  best.z *= (1.0 + 0.55 * dust) * mix(0.45, 1.0, smoothstep(-0.05, 0.6, h)) * bySize(u_stormSize[i], vec4(1.0, 1.0, 0.85, 0.55));
#endif
  return best;
}
// how far a ray may go at a time there, km
float lowStride(vec3 p, float foot, int fine) {
  float st = 0.16;
  for (int i = 0; i < u_nStorm; i++) {
    if (u_stormB[i].z < 0.01) continue;
    float r = length(p.xy - u_storm[i].xy) - 1.5 * bySize(u_stormSize[i], vec4(0.55, 0.8, 1.0, 1.5));  // (all but its thinnest dust is within that)
    st = min(st, clamp(r * 0.5, clamp(foot * 1.2, fine > 1 ? 0.012 : fine > 0 ? 0.026 : 0.055, 0.1), 0.16));
  }
  return st;
}
`;
