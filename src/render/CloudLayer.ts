// Real clouds in 3D, from GOES (see src/clouds/goesClouds.ts).
//
// The data is cloud fraction in five height layers on a ~10–20 km grid, plus the cloud
// top height. That fixes how much of each layer is cloud; a tiling 3D noise decides
// where inside it: the noise above (1 − fraction) is cloud, so 30 % cover is scattered
// puffs and 100 % a solid deck. Each pixel's ray is marched through the cloud shell (the
// globe) or slab (the flat map) at a fraction of the screen resolution: extinction per
// layer, light toward the real sun through a few steps, a forward-scattering lobe,
// warm light near the terminator and a faint moonlit ambient at night. Ground the ray
// meets is shadowed by the clouds between it and the sun. A full-resolution pass then
// composites it, depth-tested on the flat map so terrain hides the clouds behind it.
//
// Zoomed out the heights are exaggerated (×3) so the deck reads as 3D from orbit; zoomed
// in they're real. With the radar's own 3D storm clouds on, these fade out as you zoom
// in so the storm stays on its own; otherwise they stay all the way to the ground.

import type { CustomLayerInterface, CustomRenderMethodInput, Map as MlMap } from 'maplibre-gl';
import * as maplibregl from 'maplibre-gl';
import { GLOBE_MODE_T, GLSL_UNMORPH, globeView, invert, mul, setMorph } from './globe.ts';
import { sunEcef, sunLocal } from '../sun.ts';
import { GoesClouds, GRID_H, GRID_W, type CloudField } from '../clouds/goesClouds.ts';

/**
 * The sky seen from the ground, for a view direction v and the sun s (both local east,
 * north, up): a blue zenith over a pale horizon (dark at night), the horizon toward the
 * sun turning orange through twilight, a glow around the sun and its disc. Below the
 * true horizon (between the map's edge and it) it's the horizon's haze.
 */
export const GLSL_SKY = `
vec3 skyColor(vec3 v, vec3 s, bool disc) {
  float day = smoothstep(-0.12, 0.08, s.z);
  float e = max(v.z, 0.0);
  vec3 zen = mix(vec3(0.006, 0.009, 0.02), vec3(0.16, 0.36, 0.72), day);
  vec3 hor = mix(vec3(0.03, 0.04, 0.06), vec3(0.66, 0.76, 0.86), day);
  float tw = smoothstep(0.16, 0.0, abs(s.z + 0.03));
  vec2 vh = normalize(v.xy + vec2(1e-5)), sh = normalize(s.xy + vec2(1e-5));
  float toward = pow(max(dot(vh, sh), 0.0), 2.0);
  hor = mix(hor, vec3(1.0, 0.52, 0.24), tw * (0.15 + 0.85 * toward));
  zen = mix(zen, vec3(0.2, 0.24, 0.42), tw * 0.3);
  vec3 c = v.z < 0.0 ? hor : mix(zen, hor, pow(1.0 - e, 5.0));
  float mu = max(dot(v, s), 0.0);
  vec3 sunC = mix(vec3(1.0, 0.42, 0.12), vec3(1.0, 0.95, 0.86), smoothstep(-0.02, 0.3, s.z));
  float up = smoothstep(-0.03, 0.01, s.z);
  c += sunC * (pow(mu, 600.0) * 0.5 + pow(mu, 40.0) * 0.25 + pow(mu, 6.0) * 0.08) * up * (0.4 + 0.6 * day);
  if (disc) c += sunC * smoothstep(0.99996, 0.99999, mu) * 4.0 * up;
  return c;
}`;

/** The zenith and horizon colours of GLSL_SKY (no sun glow), for MapLibre's own sky and fog. */
export function skyColors(sun: [number, number, number]): { zenith: string; horizon: string } {
  const sm = (a: number, b: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const day = sm(-0.12, 0.08, sun[2]);
  const tw = sm(0.16, 0, Math.abs(sun[2] + 0.03));
  const mix = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t);
  let zen = mix([0.006, 0.009, 0.02], [0.16, 0.36, 0.72], day);
  let hor = mix([0.03, 0.04, 0.06], [0.66, 0.76, 0.86], day);
  hor = mix(hor, [1.0, 0.52, 0.24], tw * 0.4); // (averaged around the horizon)
  zen = mix(zen, [0.2, 0.24, 0.42], tw * 0.3);
  const css = (c: number[]) => `rgb(${c.map((v) => Math.round(Math.min(1, v) * 255)).join(',')})`;
  return { zenith: css(zen), horizon: css(hor) };
}

const VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const MARCH = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 v_uv;
uniform sampler2D u_A;      // cloud fraction, layers 1–4
uniform sampler2D u_B;      // layer 5, top height (/18 km), data mask
uniform sampler3D u_noise;
uniform int u_mode;         // 1 globe (unit sphere), 0 flat (local km: x east, y north, z up)
uniform mat4 u_inv;         // clip → that frame
uniform mat4 u_vp;          // flat: frame → clip (the clouds' front depth)
uniform vec3 u_eye;         // globe: the camera
uniform vec3 u_geoK;        // flat: origin mercator x, y; mercator units per km
uniform float u_exag;       // vertical exaggeration
uniform vec3 u_sunS;        // toward the sun, planet frame
uniform vec3 u_sunL;        // toward the sun, local frame (flat)
uniform vec3 u_lod;         // texture LODs: data, noise, detail noise
uniform int u_steps;
uniform float u_maxDist;    // flat: how far to march (km)
uniform float u_cloudFade;  // the clouds' share
uniform float u_edge;       // flat map: clip y where it ends
uniform float u_flat2d;     // share of the 2D cloud sheet (1: the sheet only, no march)
uniform int u_sunSteps;     // light-march steps toward the sun (4; 2 in the lite volume)
uniform int u_detail;       // the detail noise octave in the march (0 in the lite volume)
uniform float u_close;      // close in: cumulus with real edges in place of billows (0…1)
uniform float u_base;       // flat: the frame's zero is this high (km)
uniform float u_free;       // close in: no cloud nearer than this (km), or it would hide what's looked at
uniform float u_angle;      // a pixel's width, a unit away
uniform float u_turn;       // averaged over frames: which one this is
uniform highp sampler2D u_scene;  // how far off what's on screen is (m)
uniform int u_hasScene;
uniform vec3 u_eyeL;        // flat: the camera
layout(location = 0) out vec4 o_col;
layout(location = 1) out vec4 o_dep;

const float RE = 6371.0088;
const float PI = 3.14159265;
const float TOP = 16.0;     // km: the slab's top (real)
const float NOISE_A = 140.0; // km per tile of the noise: billows of ~25 km
const float NOISE_B = 33.0;  // and its detail octave

// a point in the frame → unit direction from the Earth's centre, real height (km), and an
// Earth-fixed position (km) for the noise, the same on the globe and the flat map
void geo(vec3 p, out vec3 S, out float h, out vec3 q) {
  if (u_mode == 1) {
    float r = length(p);
    S = p / r;
    h = (r - 1.0) * RE / u_exag;
  } else {
    float mx = u_geoK.x + p.x * u_geoK.z;
    float my = u_geoK.y - p.y * u_geoK.z;
    float lon = (mx - 0.5) * 2.0 * PI;
    float lat = atan(sinh(PI * (1.0 - 2.0 * my)));
    float cl = cos(lat);
    S = vec3(sin(lon) * cl, sin(lat), cos(lon) * cl);
    h = p.z / u_exag + u_base;
  }
  q = S * (RE + h);
}

float bump(float h, float lo, float hi) {
  float th = hi - lo;
  return smoothstep(lo, lo + 0.3 * th, h) * (1.0 - smoothstep(hi - 0.35 * th, hi, h));
}

float g_foot = 0.0; // a pixel's width where the march is (km)
// extinction (per km) at a point
float density(vec3 p, bool detail) {
  if (u_cloudFade <= 0.0) return 0.0;
  vec3 S, q;
  float h;
  geo(p, S, h, q);
  if (h < 0.0 || h > TOP) return 0.0;
  vec2 uv = vec2(atan(S.x, S.z) / (2.0 * PI) + 0.5, acos(clamp(S.y, -1.0, 1.0)) / PI);
  // far out: the satellite's per-pixel cloud fractions are speckled; read a coarser mip
  // and widen the coverage threshold so the speckle doesn't turn into a dot pattern
  float far = smoothstep(1.0, 3.0, u_lod.y);
  vec4 b = textureLod(u_B, uv, u_lod.x + far * 1.5);
  if (b.b < 0.02) return 0.0;
  vec4 a = textureLod(u_A, uv, u_lod.x + far * 1.5);
  if (max(max(max(a.r, a.g), max(a.b, a.a)), b.r) < 0.02) return 0.0;
  float top = b.g * 18.0;
  float n = textureLod(u_noise, q / NOISE_A, u_lod.y).r * 0.62;
  n += detail ? textureLod(u_noise, q / NOISE_B, u_lod.z).r * 0.38 : 0.19;
  // far out the noise's coarse mip levels are a few voxels: blocky edges. As the billows
  // shrink under a pixel, let the (smooth) coverage shape the clouds instead
  n = mix(n, 0.62, far);
  // coverage → cloud: noise above (1 − fraction), softened
  float wd = mix(0.2, 0.55, far);
  if (u_close > 0.0) {
    // heaps a few km wide on the billows, and what the wind makes of their edges
    vec3 w = q + vec3(0.0, 0.0, h * 0.4);
    float m = n * 0.45 + 0.55 * textureLod(u_noise, w / 13.0, max(0.0, log2(g_foot * 4.9 + 1e-4))).r;
    m = 0.5 + (m - 0.5) * 1.45;
    if (detail) {
      float f = 0.0, l1 = log2(g_foot * 20.0 + 1e-4), l2 = log2(g_foot * 88.0 + 1e-4), l3 = log2(g_foot * 330.0 + 1e-4);
      if (l1 < 4.0) f += (textureLod(u_noise, w.yzx / 3.2, max(l1, 0.0)).r - 0.5) * 0.3 * (1.0 - max(l1, 0.0) * 0.25);
      if (l2 < 4.0) f += (textureLod(u_noise, w.zxy / 0.73, max(l2, 0.0)).r - 0.5) * 0.15 * (1.0 - max(l2, 0.0) * 0.25);
      if (l3 < 4.0) f += (textureLod(u_noise, w / 0.19, max(l3, 0.0)).r - 0.5) * 0.07 * (1.0 - max(l3, 0.0) * 0.25);
      m += f;
    }
    n = mix(n, m, u_close);
    wd = mix(wd, 0.1, u_close);
  }
  vec4 e = clamp((n - (1.0 - a)) / wd, 0.0, 1.0) * smoothstep(0.0, 0.08, a);
  float e5 = clamp((n - (1.0 - b.r)) / wd, 0.0, 1.0) * smoothstep(0.0, 0.08, b.r);
  vec4 bl = vec4(bump(h, 0.3, 1.524), bump(h, 1.524, 3.048), bump(h, 3.048, 5.486), bump(h, 5.486, 7.315));
  float hi5 = top > 7.8 ? top : 10.5;
  float d = dot(e * bl, vec4(2.4, 2.0, 1.6, 1.1)) + e5 * bump(h, 7.315, hi5) * 0.5;
  // nothing above the measured cloud top
  if (top > 0.4) d *= 1.0 - smoothstep(top + 0.2, top + 1.0, h);
  // (what's seen from orbit is thinned to let the map through)
  return d * b.b * mix(1.0, 5.0, u_close);
}

// optical depth from p toward the sun, over a few growing steps (km of path)
float sunDepth(vec3 p, vec3 sd, float kmU, float s0) {
  float tau = 0.0;
  float s = s0;
  float at = 0.0;
  // (fewer, longer steps in the lite volume: the same reach)
  float grow = u_sunSteps < 4 ? 4.8 : 2.2;
  for (int i = 0; i < 4; i++) {
    if (i >= u_sunSteps) break;
    at += s;
    tau += density(p + sd * (at / kmU), false) * s;
    s *= grow;
  }
  return tau;
}

${GLSL_SKY}
${GLSL_UNMORPH}

float ign(vec2 xy) { return fract(52.9829189 * fract(dot(xy, vec2(0.06711056, 0.00583715)))); }

vec3 packDepth(float d) {
  vec3 e = fract(d * vec3(1.0, 255.0, 65025.0));
  e -= e.yzz * vec3(1.0 / 255.0, 1.0 / 255.0, 0.0);
  return e;
}

// ---- the 2D cloud sheet (Performance graphics, zoomed out) ----
// The same data and noise as the volume, read once on a sheet at mid-cloud height
// instead of marched: coverage of all five layers → opacity, the noise breaking it into
// the same billows, thickness → how opaque and bright. Relief comes from the sheet
// itself: sampled again a step toward the sun, thicker cloud there means this point is
// on the shadowed side. The ground under it is shadowed by the sheet toward the sun.
// A few texture reads per pixel against the march's hundreds.
const float SHEET_H = 4.5;  // km (real)

// cloud amount (0…1) and thickness on the sheet at the unit direction S
float sheet(vec3 S, out float thick, out float topKm) {
  thick = 0.0;
  topKm = 0.0;
  vec2 uv = vec2(atan(S.x, S.z) / (2.0 * PI) + 0.5, acos(clamp(S.y, -1.0, 1.0)) / PI);
  float far = smoothstep(1.0, 3.0, u_lod.y);
  vec4 b = textureLod(u_B, uv, u_lod.x + far * 1.5);
  if (b.b < 0.02) return 0.0;
  vec4 a = textureLod(u_A, uv, u_lod.x + far * 1.5);
  float cov = 1.0 - (1.0 - a.r) * (1.0 - a.g) * (1.0 - a.b) * (1.0 - a.a) * (1.0 - 0.7 * b.r);
  if (cov < 0.01) return 0.0;
  thick = dot(a, vec4(2.4, 2.0, 1.6, 1.1)) * 0.5 + b.r * 0.35;
  topKm = b.g * 18.0;
  vec3 q = S * RE;
  float n = textureLod(u_noise, q / NOISE_A, u_lod.y).r * 0.62 + 0.19;
  n = mix(n, 0.62, far);
  float wd = mix(0.22, 0.55, far);
  float c = clamp((n - (1.0 - cov)) / wd, 0.0, 1.0) * smoothstep(0.0, 0.08, cov);
  return c * b.b;
}

// S moved d km along the ground toward the sun
vec3 towardSun(vec3 S, float d) {
  vec3 t = u_sunS - S * dot(S, u_sunS);
  float l = length(t);
  return l < 1e-5 ? S : normalize(S + t / l * (d / RE));
}

void flatClouds(vec3 ro, vec3 rd, float kmU, float t0, float tg, vec3 haze, out vec3 col, out float A, out float sh, out float tF) {
  col = vec3(0.0);
  A = 0.0;
  sh = 1.0;
  tF = -1.0;
  // the ray meets the sheet
  float ts = -1.0;
  float hs = SHEET_H * u_exag;
  if (u_mode == 1) {
    float Rm = 1.0 + hs / RE;
    float b = dot(ro, rd);
    float c = dot(ro, ro) - Rm * Rm;
    float hh = b * b - c;
    if (hh > 0.0) {
      float r = sqrt(hh);
      ts = -b - r > 0.0 ? -b - r : -b + r;
    }
  } else if (abs(rd.z) > 1e-6) {
    ts = (hs - ro.z) / rd.z;
  }
  // (not behind the ground the ray meets first)
  if (ts > 0.0 && (tg < 0.0 || ts < tg + 1e-6)) {
    vec3 S, q;
    float h;
    geo(ro + rd * ts, S, h, q);
    float thick, top;
    float c = sheet(S, thick, top);
    if (c > 0.002) {
      float mu = dot(S, u_sunS);
      float day = smoothstep(-0.12, 0.05, mu);
      // relief: thicker cloud ~25 km toward the sun shades this side of it
      float t2, top2;
      float c2 = sheet(towardSun(S, 25.0), t2, top2);
      float hgt = c * (0.4 + 0.6 * clamp(thick, 0.0, 1.5));
      float hgt2 = c2 * (0.4 + 0.6 * clamp(t2, 0.0, 1.5));
      float lit = clamp(0.82 + 1.4 * (hgt - hgt2), 0.35, 1.12);
      // low sun: the relief shows more, as long shadows do
      lit = mix(1.0, lit, 0.55 + 0.45 * (1.0 - smoothstep(0.1, 0.6, mu)));
      // a low sun's light crosses a long way through cloud before it scatters out (the
      // march's light steps): the deck dims and reddens toward the terminator rather
      // than glowing
      float path = smoothstep(-0.02, 0.45, mu);
      vec3 sunC = mix(vec3(1.0, 0.5, 0.26), vec3(1.0, 0.97, 0.93), smoothstep(0.02, 0.22, mu)) * day * mix(0.32, 1.0, path);
      float hf = clamp(max(top, 2.0) / 10.0, 0.0, 1.0);
      vec3 amb = mix(vec3(0.02, 0.024, 0.034), mix(vec3(0.36, 0.42, 0.52), vec3(0.58, 0.64, 0.74), hf), smoothstep(-0.15, 0.15, mu));
      // thin cloud lets the ground through, a deck is opaque; light as the march's
      float op = c * mix(0.45, 0.92, smoothstep(0.15, 1.3, thick));
      vec3 L = (sunC * lit + amb * 0.6) * 0.56;
      if (u_mode == 0) L = mix(L, haze, (1.0 - exp(-max(ts - t0, 0.0) / 140.0)) * 0.85);
      col = L * op;
      A = op;
      if (op > 0.1) tF = ts;
    }
  }
  // the ground's shadow: the sheet above it, offset toward the sun by the cloud's height
  if (tg > 0.0 && A < 0.98) {
    vec3 S, q;
    float h;
    geo(ro + rd * tg, S, h, q);
    float mu = dot(S, u_sunS);
    if (mu > 0.0) {
      float off = min(SHEET_H * sqrt(max(1.0 - mu * mu, 0.0)) / max(mu, 0.08), 60.0);
      float th, tp;
      float c = sheet(towardSun(S, off), th, tp);
      float op = c * mix(0.5, 0.97, smoothstep(0.15, 1.3, th));
      sh = mix(1.0, 1.0 - 0.55 * op, smoothstep(0.0, 0.12, mu) * u_cloudFade);
    }
  }
  col *= u_cloudFade;
  A *= u_cloudFade;
}

void main() {
  vec2 ndc = v_uv * 2.0 - 1.0;
  vec3 ro, rd;
  float t0 = 0.0, t1 = -1.0, tg = -1.0;
  float kmU; // km per frame unit
  bool offMap = false;
  if (u_mode == 1) {
    vec4 f4 = u_inv * vec4(ndc, 1.0, 1.0);
    ro = u_eye;
    rd = normalize(f4.xyz / f4.w - ro);
    kmU = RE;
    float Rt = 1.0 + TOP * u_exag / RE;
    float b = dot(ro, rd);
    float c = dot(ro, ro) - Rt * Rt;
    float hh = b * b - c;
    if (hh > 0.0) {
      t0 = max(0.0, -b - sqrt(hh));
      t1 = -b + sqrt(hh);
    }
    float cp = dot(ro, ro) - 1.0;
    float hp = b * b - cp;
    if (hp > 0.0 && -b - sqrt(hp) > 0.0) {
      tg = -b - sqrt(hp);
      t1 = min(t1, tg);
    }
  } else {
    // (while the map morphs from the globe: the flat-scene pixel of the same ground point)
    bool onMap;
    vec2 q = unmorph(ndc, u_inv, u_geoK, onMap);
    vec4 n4 = u_inv * vec4(q, -1.0, 1.0);
    vec4 f4 = u_inv * vec4(q, 1.0, 1.0);
    ro = n4.xyz / n4.w;
    rd = normalize(f4.xyz / f4.w - ro);
    kmU = 1.0;
    float zt = (TOP - u_base) * u_exag, zb = -max(u_base, 0.0) * u_exag;
    if (abs(rd.z) > 1e-6) {
      float ta = (zb - ro.z) / rd.z, tb = (zt - ro.z) / rd.z;
      t0 = max(0.0, min(ta, tb));
      t1 = max(ta, tb);
      if (rd.z < 0.0 && ro.z > 0.0) tg = -ro.z / rd.z;
    } else if (ro.z > zb && ro.z < zt) {
      t1 = u_maxDist;
    }
    // how far to march past where the ray enters the clouds (the camera can be far above)
    t1 = min(t1, t0 + u_maxDist);
    if (u_close > 0.0) t0 = max(t0, u_free);
    if (u_hasScene == 1) {
      // (they stop at the hill or tower in them)
      vec4 g = texture(u_scene, v_uv);
      if (g.w > 0.5) { t1 = min(t1, g.x * 0.001 - length(ro - u_eyeL)); tg = t1; } else tg = -1.0;
    }
    if (!onMap) {
      t1 = -1.0; // space beyond the morphing globe's limb
      tg = -1.0;
      offMap = true;
    }
  }

  vec3 sd = u_mode == 1 ? u_sunS : u_sunL;
  float T = 1.0;
  vec3 col = vec3(0.0);
  float tFront = -1.0;
  bool vol = u_flat2d < 0.999 && u_cloudFade > 0.0;
  if (vol && t1 > t0) {
    float dt = (t1 - t0) / float(u_steps);
    float j = fract(ign(gl_FragCoord.xy + 5.588238 * u_turn) + u_turn * 0.61803);
    // (close in, steps grow with distance: as fine as can be seen)
    float near = max(t0, 0.05), ratio = log(max(t1 / near, 1.0001));
    bool grow = u_mode == 0 && u_close > 0.0;
    float cosA = dot(rd, sd);
    // far clouds fade into the haze at the horizon (flat map: the view near the ground)
    vec3 haze = skyColor(normalize(vec3(rd.xy, 0.0) + vec3(0.0, 0.0, 1e-4)), sd, false);
    float ph = 0.95 + 1.8 * pow(max(cosA, 0.0), 10.0) + 0.25 * cosA * cosA;
    for (int i = 0; i < 256; i++) {
      if (i >= u_steps) break;
      float t = t0 + (float(i) + j) * dt;
      if (grow) {
        t = near * exp(ratio * (float(i) + j) / float(u_steps));
        dt = t * ratio / float(u_steps);
        g_foot = t * u_angle;
      }
      vec3 p = ro + rd * t;
      float d = density(p, u_detail == 1);
      if (d <= 0.002) continue;
      if (grow) d *= smoothstep(u_free, u_free * 1.8, t);
      float a = (1.0 - exp(-d * dt * kmU)) * u_cloudFade;
      vec3 S, q;
      float h;
      geo(p, S, h, q);
      float mu = dot(S, u_sunS);
      float day = smoothstep(-0.12, 0.05, mu);
      float tau = day > 0.0 ? sunDepth(p, sd, kmU, mix(0.35, 0.09, u_close) * u_exag) : 1e3;
      // single scattering plus a softer lobe for light scattered many times inside
      float tsun = max(exp(-0.9 * tau), 0.3 * exp(-0.12 * tau));
      if (u_close > 0.0) {
        // (dense cloud: what's scattered on and on lights its shaded side; thin edges are darker)
        float deep = 0.62 * exp(-tau) + 0.34 * exp(-0.28 * tau) + 0.22 * exp(-0.05 * tau);
        tsun = mix(tsun, deep * mix(0.72, 1.0, smoothstep(0.2, 3.0, d)), u_close);
      }
      vec3 sunC = mix(vec3(1.0, 0.48, 0.22), vec3(1.0, 0.97, 0.93), smoothstep(0.0, 0.4, mu)) * day;
      float hf = clamp(h / 10.0, 0.0, 1.0);
      vec3 amb = mix(vec3(0.02, 0.024, 0.034), mix(vec3(0.36, 0.42, 0.52), vec3(0.58, 0.64, 0.74), hf), smoothstep(-0.15, 0.15, mu));
      // the satellite basemap is shown at ≤ 72 % brightness: lit tops sit just above it
      vec3 L = (sunC * tsun * ph + amb * 0.6) * 0.56;
      // (by the distance inside the cloud slab: from high above, the slab itself is near)
      if (u_mode == 0) L = mix(L, haze, (1.0 - exp(-(t - t0) / 140.0)) * 0.85);
      col += T * a * L;
      T *= 1.0 - a;
      if (tFront < 0.0 && T < 0.9) tFront = t;
      if (T < 0.02) break;
    }
  }

  // the ground under the ray, shadowed by the clouds toward the sun
  float sh = 1.0;
  if (vol && tg > 0.0 && T > 0.02) {
    vec3 G = ro + rd * tg;
    vec3 S, q;
    float h;
    geo(G, S, h, q);
    float mu = dot(S, u_sunS);
    if (mu > 0.0) {
      // march up along the sun ray through the cloud heights only
      float tau = 0.0;
      float up = max(mu, 0.08);
      int n = u_close > 0.0 ? 14 : 6;
      float slab = TOP / float(n) * 0.8, off = u_close > 0.0 ? fract(ign(gl_FragCoord.yx + 5.588238 * u_turn) + u_turn * 0.61803) : 0.5;
      g_foot = 0.0;
      for (int i = 0; i < 14; i++) {
        if (i >= n) break;
        float hk = (float(i) + off) * slab; // real km above ground
        float s = hk * u_exag / up;
        tau += density(G + sd * (s / kmU), false) * slab / up;
      }
      // (skylight still reaches the ground under an overcast: at most about half goes)
      // (close in: softer at the edges. They go on to the horizon, as far as the haze lets
      // the ground be seen: HAZE in PhotoTiles.ts)
      float hz = tg / max(14.0, u_eyeL.z * 5.0);
      float dim = mix(0.5, 0.42 * (1.0 - mix((1.0 - exp(-hz)) * 0.6, 1.0, smoothstep(0.9, 3.2, hz))), u_close);
      sh = mix(1.0, exp(-mix(0.8, 0.16, u_close) * tau), dim * smoothstep(0.0, 0.12, mu) * u_cloudFade);
    }
  }

  // the 2D sheet, cross-fading with the march (zooming in, Performance hands the
  // sheet over to the lite volume)
  if (u_flat2d > 0.001 && u_cloudFade > 0.0 && !offMap) {
    vec3 hz = skyColor(normalize(vec3(rd.xy, 0.0) + vec3(0.0, 0.0, 1e-4)), sd, false);
    vec3 c2;
    float A2, sh2, tf2;
    flatClouds(ro, rd, kmU, max(t0, 0.0), tg, hz, c2, A2, sh2, tf2);
    col = mix(col, c2, u_flat2d);
    T = mix(T, 1.0 - A2, u_flat2d);
    sh = mix(sh, sh2, u_flat2d);
    if (tFront < 0.0 && u_flat2d > 0.5) tFront = tf2;
  }

  // (their shadows stop where the map does: past it there's only sky)
  if (u_mode == 0) sh = mix(sh, 1.0, smoothstep(u_edge - 0.06, u_edge - 0.015, ndc.y));
  o_col = vec4(col, 1.0 - T * sh);
  float dep = 0.0; // always in front (globe, or shadow only)
  if (u_mode == 0 && tFront >= 0.0 && u_hasScene == 0) {
    vec4 c = u_vp * vec4(ro + rd * tFront, 1.0);
    dep = clamp(c.z / c.w * 0.5 + 0.5, 0.0, 0.99999);
  }
  o_dep = vec4(packDepth(dep), 1.0);
}`;

const COMPOSITE = (stands: string) => `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_col;
uniform sampler2D u_dep;
uniform vec2 u_depSize;
uniform vec2 u_range;       // the depth range MapLibre gave this layer
uniform highp sampler2D u_scene; // (as the march had it: where each of its rays stopped)
uniform int u_hasScene;
out vec4 frag;
${stands}
/**
 * Among towers the march stopped at each, on its own coarse grid: enlarged as it is, the
 * gap it left would show round them. So a pixel takes only from rays that went as far as
 * what it shows. (Five looks a pixel, for smooth edges.)
 */
vec4 among() {
  float want[5], got[5];
  vec4 sum[5];
  vec2 px = fwidth(v_uv) * 0.3;
  for (int i = 0; i < 5; i++) {
    vec2 o = i == 0 ? vec2(0.0) : vec2(i < 3 ? 1.0 : -1.0, (i & 1) == 0 ? 1.0 : -1.0) * px;
    float d = standsAt(clamp(v_uv + o, 0.0, 0.9999));
    want[i] = log(d > 0.0 ? d : 1e6); got[i] = 0.0; sum[i] = vec4(0.0);
  }
  vec2 q = v_uv * u_depSize - 0.5;
  ivec2 at = ivec2(floor(q)), top = ivec2(u_depSize) - 1;
  for (int y = -1; y <= 2; y++) for (int x = -1; x <= 2; x++) {
    ivec2 s = clamp(at + ivec2(x, y), ivec2(0), top);
    vec4 c = texelFetch(u_col, s, 0), g = texture(u_scene, (vec2(s) + 0.5) / u_depSize);
    vec2 f = max(1.0 - abs(vec2(at + ivec2(x, y)) - q) * 0.55, 0.0);
    float w = f.x * f.y + 1e-3, d = log(g.w > 0.5 ? g.x : 1e6);
    for (int i = 0; i < 5; i++) {
      float k = w * (exp(-abs(d - want[i]) * 9.0) + 1e-5);
      sum[i] += c * k; got[i] += k;
    }
  }
  return (sum[0] / got[0] * 2.0 + sum[1] / got[1] + sum[2] / got[2] + sum[3] / got[3] + sum[4] / got[4]) / 6.0;
}
void main() {
  if (u_hasScene == 1) {
    frag = among();
    if (frag.a < 0.002) discard;
    gl_FragDepth = u_range.x;
    return;
  }
  // a small tent filter while upsampling: hides the march's per-pixel jitter
  vec2 o = 0.95 / u_depSize;
  vec4 c = (texture(u_col, v_uv + vec2(o.x, o.y)) + texture(u_col, v_uv + vec2(-o.x, o.y)) +
            texture(u_col, v_uv + vec2(o.x, -o.y)) + texture(u_col, v_uv + vec2(-o.x, -o.y))) * 0.25;
  if (c.a < 0.002) discard;
  // (averaged over the clouds round it: the march's jitter is in the depth too, and tore
  // the edge where a cloud meets a hill into dots)
  ivec2 at = ivec2(v_uv * u_depSize);
  float d = 0.0, n = 0.0;
  for (int y = -1; y <= 1; y++)
    for (int x = -1; x <= 1; x++) {
      float e = dot(texelFetch(u_dep, clamp(at + ivec2(x, y), ivec2(0), ivec2(u_depSize) - 1), 0).rgb, vec3(1.0, 1.0 / 255.0, 1.0 / 65025.0));
      if (e > 0.0) { d += e; n += 1.0; }
    }
  d /= max(n, 1.0);
  gl_FragDepth = mix(u_range.x, u_range.y, d);
  frag = c;
}`;

const SKY = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 frag;
uniform vec3 u_d0, u_dx, u_dy; // the way each pixel looks (east, north, up)
uniform vec3 u_sunL;
uniform float u_amount;
uniform float u_edge;     // clip y where the map ends; under -1: the depth buffer tells
uniform float u_far;
uniform float u_bend;      // the map is still partly a globe
uniform mat4 u_inv;
uniform vec3 u_geoK;
uniform vec4 u_plain;     // a: this colour, and only under where MapLibre's sky begins
${GLSL_SKY}
${GLSL_UNMORPH}
void main() {
  vec2 ndc = v_uv * 2.0 - 1.0;
  // (over the map's last rows, softly)
  float a = u_edge < -1.0 ? 1.0 : smoothstep(-4.0, -1.0, (ndc.y - u_edge) / fwidth(ndc.y));
  if (u_bend > 0.0) {
    // past its rim, and hazing over toward where the flat map would end
    bool onMap;
    vec2 q = unmorph(ndc, u_inv, u_geoK, onMap);
    a = onMap ? smoothstep(u_edge - 0.16, u_edge - 0.01, q.y) : 1.0;
  }
  if (a <= 0.0) discard;
  gl_FragDepth = u_far;
  if (u_plain.a > 0.0) {
    if (ndc.y > u_edge + 3.0 + 4.0 * fwidth(ndc.y)) discard;
    frag = vec4(u_plain.rgb, 1.0) * u_amount;
    return;
  }
  // (dithered: a slow gradient bands in 8 bits)
  float d = (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0;
  frag = vec4(clamp(skyColor(normalize(u_d0 + ndc.x * u_dx + ndc.y * u_dy), u_sunL, true) * u_amount + d, 0.0, 1.0), 1.0) * a; // (space is black)
}`;

/**
 * Where the flat map ends and the sky begins, as clip y: MapLibre stops the map a little
 * under the true horizon (its getMercatorHorizon).
 */
export function mapEdge(map: MlMap): number {
  const R = Math.PI / 180, pitch = map.getPitch();
  return Math.min(Math.tan((90 - pitch) * R) * 0.85, Math.tan((89.25 - pitch) * R)) / Math.tan((map.getVerticalFieldOfView() * R) / 2);
}

/**
 * The sky behind a tilted flat map, right above the ground and what's drawn on it (night,
 * sea, radar: all of which run on past the map's edge) and under everything that stands up
 * from it, so it can't leave a line across a building or a cloud. With 3D terrain it fills
 * whatever the hills leave open: haze where the ground stops short of the horizon.
 */
class SkyLayer implements CustomLayerInterface {
  id = 'sky-behind';
  type = 'custom' as const;
  renderingMode = '3d' as const;
  private map: MlMap | null = null;
  private prog: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private buf: WebGLBuffer | null = null;
  constructor(private owner: CloudLayer) {}

  onAdd(map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    const g = gl as WebGL2RenderingContext;
    this.map = map;
    this.prog = compile(g, VS, SKY);
    this.vao = g.createVertexArray();
    this.buf = g.createBuffer();
    g.bindVertexArray(this.vao);
    g.bindBuffer(g.ARRAY_BUFFER, this.buf);
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
    g.bindVertexArray(null);
  }
  onRemove(_map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    const g = gl as WebGL2RenderingContext;
    g.deleteProgram(this.prog);
    g.deleteVertexArray(this.vao);
    g.deleteBuffer(this.buf);
    this.map = this.prog = null;
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput) {
    const g = gl as WebGL2RenderingContext, map = this.map;
    this.owner.beforeSky?.(g);
    const plain = this.owner.sky ? null : this.owner.gap;
    if (!map || !this.prog || (!this.owner.sky && !plain) || map.getPitch() < 40) return;
    const edge = mapEdge(map), gv = globeView(args), hills = (!!map.getTerrain() || this.owner.bare) && gv.t <= 0;
    if (!hills && ((edge >= 1 && gv.t <= 0) || plain)) return;
    const amount = 1 - smooth(0.2, 0.7, gv.t);
    if (gv.t > 0.98 || (plain && amount <= 0)) return;
    const c = map.getCenter(), mc = maplibregl.MercatorCoordinate.fromLngLat(c);
    const k = mc.meterInMercatorCoordinateUnits() * 1000;
    const inv = invert(mul(gv.flat, [k, 0, 0, 0, 0, -k, 0, 0, 0, 0, k, 0, mc.x, mc.y, 0, 1]));
    if (!inv) return;
    // from the near plane to the far one: linear in the pixel up to its length
    const at = (x: number, y: number, z: number) => {
      const w = inv[3] * x + inv[7] * y + inv[11] * z + inv[15];
      return [0, 1, 2].map((i) => (inv[i] * x + inv[i + 4] * y + inv[i + 8] * z + inv[i + 12]) / w);
    };
    const eye = [0, 1, 2].map((i) => inv[8 + i] / inv[11]);
    const way = (x: number, y: number) => at(x, y, 1).map((v, i) => v - eye[i]);
    const d0 = way(0, 0), e1 = way(1, 0), e2 = way(0, 1);
    const p = this.prog, L = (n: string) => g.getUniformLocation(p, n);
    const s = this.owner.sunOver(c.lat, c.lng);
    g.useProgram(p);
    g.uniform3f(L('u_d0'), d0[0], d0[1], d0[2]);
    g.uniform3f(L('u_dx'), e1[0] - d0[0], e1[1] - d0[1], e1[2] - d0[2]);
    g.uniform3f(L('u_dy'), e2[0] - d0[0], e2[1] - d0[1], e2[2] - d0[2]);
    g.uniform3f(L('u_sunL'), s[0], s[1], s[2]);
    g.uniform1f(L('u_amount'), amount);
    // (with hills the depth buffer tells where: under -1, the edge itself is 3 further up)
    g.uniform1f(L('u_edge'), hills ? Math.min(edge, 1.5) - 3 : edge);
    g.uniform1f(L('u_bend'), gv.t);
    g.uniformMatrix4fv(L('u_inv'), false, new Float32Array(inv));
    g.uniform3f(L('u_geoK'), mc.x, mc.y, k);
    setMorph(g, L, gv, true);
    g.uniform4f(L('u_plain'), plain?.[0] ?? 0, plain?.[1] ?? 0, plain?.[2] ?? 0, plain ? 1 : 0);
    const range = g.getParameter(g.DEPTH_RANGE) as Float32Array;
    g.uniform1f(L('u_far'), range[0] + (range[1] - range[0]) * 0.99999);
    if (hills) {
      g.enable(g.DEPTH_TEST);
      g.depthFunc(g.LEQUAL);
    } else g.disable(g.DEPTH_TEST);
    g.disable(g.STENCIL_TEST);
    g.disable(g.CULL_FACE);
    g.depthMask(false);
    g.enable(g.BLEND);
    g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
    g.bindVertexArray(this.vao);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    g.bindVertexArray(null);
    g.disable(g.DEPTH_TEST);
  }
}

/** A tiling 3D noise (64³): Worley-ish billows over value-noise fbm, equalised to uniform. */
function makeNoise(N = 64): Uint8Array {
  const rnd = (i: number, j: number, k: number, s: number) => {
    let h = (i * 374761393 + j * 668265263 + k * 2147483647 + s * 1442695041) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };
  const sm = (t: number) => t * t * (3 - 2 * t);
  const value = (x: number, y: number, z: number, P: number, s: number) => {
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    const fx = sm(x - xi), fy = sm(y - yi), fz = sm(z - zi);
    const v = (a: number, b: number, c: number) => rnd(((xi + a) % P + P) % P, ((yi + b) % P + P) % P, ((zi + c) % P + P) % P, s);
    const l = (a: number, b: number, t: number) => a + (b - a) * t;
    return l(
      l(l(v(0, 0, 0), v(1, 0, 0), fx), l(v(0, 1, 0), v(1, 1, 0), fx), fy),
      l(l(v(0, 0, 1), v(1, 0, 1), fx), l(v(0, 1, 1), v(1, 1, 1), fx), fy),
      fz,
    );
  };
  const C = 6;
  const pts: number[] = [];
  for (let i = 0; i < C; i++)
    for (let j = 0; j < C; j++) for (let k = 0; k < C; k++) pts.push(rnd(i, j, k, 7), rnd(i, j, k, 8), rnd(i, j, k, 9));
  const raw = new Float32Array(N * N * N);
  for (let z = 0; z < N; z++)
    for (let y = 0; y < N; y++)
      for (let x = 0; x < N; x++) {
        const u = x / N, v = y / N, w = z / N;
        const fbm = 0.5 * value(u * 4, v * 4, w * 4, 4, 1) + 0.3 * value(u * 8, v * 8, w * 8, 8, 2) + 0.2 * value(u * 16, v * 16, w * 16, 16, 3);
        const cx = u * C, cy = v * C, cz = w * C;
        const ix = Math.floor(cx), iy = Math.floor(cy), iz = Math.floor(cz);
        let best = 9;
        for (let a = -1; a <= 1; a++)
          for (let b = -1; b <= 1; b++)
            for (let c = -1; c <= 1; c++) {
              const gx = ix + a, gy = iy + b, gz = iz + c;
              const o = ((((gx % C) + C) % C) * C * C + (((gy % C) + C) % C) * C + (((gz % C) + C) % C)) * 3;
              const dx = gx + pts[o] - cx, dy = gy + pts[o + 1] - cy, dz = gz + pts[o + 2] - cz;
              best = Math.min(best, dx * dx + dy * dy + dz * dz);
            }
        const worley = 1 - Math.min(1, Math.sqrt(best) / 0.85);
        raw[(z * N + y) * N + x] = fbm * 0.55 + worley * 0.45;
      }
  // equalise: rank → 0…255, so a fraction c of the noise lies above 1 − c
  const idx = new Uint32Array(raw.length);
  for (let i = 0; i < idx.length; i++) idx[i] = i;
  idx.sort((a, b) => raw[a] - raw[b]);
  const out = new Uint8Array(raw.length);
  for (let r = 0; r < idx.length; r++) out[idx[r]] = Math.floor((r / idx.length) * 256);
  return out;
}

export class CloudLayer implements CustomLayerInterface {
  id = 'goes-clouds';
  type = 'custom' as const;
  renderingMode = '3d' as const;
  /** the toggle */
  visible = true;
  /** the radar's own 3D storm clouds are showing: fade these out zoomed in */
  stormClouds = false;
  /**
   * radar data is on screen (any product: national mosaic, a single site, the forecast,
   * the volume): the clouds fade away so they don't hide it, and come back without it
   */
  radar = false;
  private radarK = 0;
  private radarAt = 0;
  /** lit by the real sun (Day & night on the satellite map); else a fixed daylight */
  realSun = true;
  time = Date.now();
  /** paint the sky behind the flat map (the satellite map; the others keep MapLibre's) */
  sky = true;
  /** the horizon's colour on those: fills in where 3D terrain stops short of their sky */
  gap: [number, number, number] | null = null;
  /** no map under the 3D (Google's cities): the sky goes behind all of it */
  bare = false;
  /** what wants the picture of the ground before the sky goes over it */
  beforeSky: ((g: WebGL2RenderingContext) => void) | null = null;
  /** the sky itself: goes right above the ground (see SkyLayer) */
  readonly back = new SkyLayer(this);
  /**
   * On Google's cities: how high the map's zero is (m), how far off what's on screen is
   * (SceneLight.distances), and what changes with it. Clouds there gain detail zooming in.
   */
  /** how far off the building at a pixel is (GLSL_STANDS), and what sets it up; handed over, as SceneLight reads this file */
  stands: { glsl: string; set: (g: WebGL2RenderingContext, L: (n: string) => WebGLUniformLocation | null, unit: number) => void } | null = null;
  near: (() => { base: number; scene: WebGLTexture | null; key: string }) | null = null;
  /** ray-march resolution (fraction of the canvas) and steps */
  scale = 0.5;
  steps = 40;
  /**
   * Performance graphics: zoomed out the clouds are a lit 2D sheet (a few texture reads a
   * pixel), handing over to a lighter, coarser volume between zoom 5.5 and 6.5
   */
  lite = false;
  readonly data = new GoesClouds();
  /** what the last march drew: while it still holds, the march is skipped (see render) */
  private marchKey = '';
  /** marches averaged, while nothing moves */
  private turn = 0;
  private fine = false;
  private fieldVersion = 0;
  /** frames that re-marched / reused the last march (diagnostics) */
  marches = 0;
  reuses = 0;

  private map: MlMap | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private march: WebGLProgram | null = null;
  private comp: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private buf: WebGLBuffer | null = null;
  private texA: WebGLTexture | null = null;
  private texB: WebGLTexture | null = null;
  private texN: WebGLTexture | null = null;
  private fbo: WebGLFramebuffer | null = null;
  private texCol: WebGLTexture | null = null;
  private texDep: WebGLTexture | null = null;
  private size: [number, number] = [0, 0];
  private hasField = false;
  private pending: CloudField | null = null;
  private locs = new Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>();

  constructor() {
    this.data.onField = (f) => {
      this.pending = f;
      this.map?.triggerRepaint();
    };
  }

  /** keep the data for the time on screen (call often; it's cheap) */
  update(time: number, live: boolean) {
    this.time = time;
    if (this.visible) this.data.update(time, live);
  }

  /** how much of the clouds shows at a zoom */
  fade(zoom: number): number {
    if (!this.visible || !this.hasField && !this.pending) return 0;
    const storm = this.stormClouds ? 1 - smooth(5.0, 6.2, zoom) : 1;
    return storm * (1 - this.radarK);
  }

  /** ease toward the radar's state (~0.8 s); true while still moving */
  private easeRadar(): boolean {
    const now = performance.now();
    const dt = Math.min(0.1, (now - (this.radarAt || now)) / 1000);
    this.radarAt = now;
    const target = this.radar ? 1 : 0;
    const k = this.radarK + (target - this.radarK) * (1 - Math.exp(-dt * 5));
    this.radarK = Math.abs(target - k) < 0.003 ? target : k;
    return this.radarK !== target;
  }

  private sharpen = () => this.map?.triggerRepaint(); // (full resolution again once still)

  onAdd(map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    this.map = map;
    map.on('moveend', this.sharpen);
    const g = (this.gl = gl as WebGL2RenderingContext);
    this.fine = !!g.getExtension('EXT_color_buffer_float') || !!g.getExtension('EXT_color_buffer_half_float');
    this.march = compile(g, VS, MARCH);
    this.comp = compile(g, VS, COMPOSITE(this.stands?.glsl ?? 'float standsAt(vec2 uv) { return 0.0; }'));
    this.vao = g.createVertexArray();
    this.buf = g.createBuffer();
    g.bindVertexArray(this.vao);
    g.bindBuffer(g.ARRAY_BUFFER, this.buf);
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
    g.bindVertexArray(null);
    // the noise
    this.texN = g.createTexture();
    g.bindTexture(g.TEXTURE_3D, this.texN);
    g.pixelStorei(g.UNPACK_ALIGNMENT, 1);
    g.texImage3D(g.TEXTURE_3D, 0, g.R8, 64, 64, 64, 0, g.RED, g.UNSIGNED_BYTE, makeNoise(64));
    g.pixelStorei(g.UNPACK_ALIGNMENT, 4);
    g.generateMipmap(g.TEXTURE_3D);
    for (const p of [g.TEXTURE_WRAP_S, g.TEXTURE_WRAP_T, g.TEXTURE_WRAP_R]) g.texParameteri(g.TEXTURE_3D, p, g.REPEAT);
    g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
    g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MAG_FILTER, g.LINEAR);
    g.bindTexture(g.TEXTURE_3D, null);
    if (this.data.field) this.pending = this.data.field;
  }

  onRemove(map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    map.off('moveend', this.sharpen);
    const g = gl as WebGL2RenderingContext;
    for (const t of [this.texA, this.texB, this.texN, this.texCol, this.texDep]) if (t) g.deleteTexture(t);
    if (this.fbo) g.deleteFramebuffer(this.fbo);
    if (this.buf) g.deleteBuffer(this.buf);
    if (this.vao) g.deleteVertexArray(this.vao);
    if (this.march) g.deleteProgram(this.march);
    if (this.comp) g.deleteProgram(this.comp);
    this.texA = this.texB = this.texN = this.texCol = this.texDep = null;
    this.fbo = null;
    this.size = [0, 0];
    this.hasField = false;
    this.marchKey = '';
    this.locs.clear();
    this.map = null;
    this.gl = null;
  }

  private upload(g: WebGL2RenderingContext, f: CloudField) {
    const mk = (t: WebGLTexture | null, px: Uint8Array) => {
      t ??= g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D, t);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, GRID_W, GRID_H, 0, g.RGBA, g.UNSIGNED_BYTE, px);
      g.generateMipmap(g.TEXTURE_2D);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.REPEAT);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
      return t;
    };
    this.texA = mk(this.texA, f.a);
    this.texB = mk(this.texB, f.b);
    g.bindTexture(g.TEXTURE_2D, null);
    this.hasField = true;
    this.fieldVersion++;
  }

  private ensureTargets(g: WebGL2RenderingContext, w: number, h: number) {
    if (this.size[0] === w && this.size[1] === h && this.fbo) return;
    this.size = [w, h];
    this.fbo ??= g.createFramebuffer();
    const mk = (t: WebGLTexture | null, filter: number, fine = false) => {
      t ??= g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D, t);
      g.texImage2D(g.TEXTURE_2D, 0, fine ? g.RGBA16F : g.RGBA8, w, h, 0, g.RGBA, fine ? g.HALF_FLOAT : g.UNSIGNED_BYTE, null);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, filter);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, filter);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
      return t;
    };
    this.marchKey = '';
    this.texCol = mk(this.texCol, g.LINEAR, this.fine);
    this.texDep = mk(this.texDep, g.NEAREST);
    const prev = g.getParameter(g.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    g.bindFramebuffer(g.FRAMEBUFFER, this.fbo);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, this.texCol, 0);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT1, g.TEXTURE_2D, this.texDep, 0);
    g.drawBuffers([g.COLOR_ATTACHMENT0, g.COLOR_ATTACHMENT1]);
    g.bindFramebuffer(g.FRAMEBUFFER, prev);
    g.bindTexture(g.TEXTURE_2D, null);
  }

  /** the sun: real, or a fixed afternoon one over the view (the map is all daylight then) */
  private sun(lat: number, lng: number): [number, number, number] {
    if (this.realSun) return sunEcef(this.time);
    const la = ((lat + 25) * Math.PI) / 180, lo = ((lng - 30) * Math.PI) / 180;
    return [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
  }
  /** and as seen from a place: east, north, up */
  sunOver(lat: number, lng: number): [number, number, number] {
    return sunLocal(this.sun(lat, lng), lat, lng);
  }

  private loc(p: WebGLProgram, n: string) {
    let m = this.locs.get(p);
    if (!m) this.locs.set(p, (m = new Map()));
    if (!m.has(n)) m.set(n, this.gl!.getUniformLocation(p, n));
    return m.get(n)!;
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput) {
    const g = gl as WebGL2RenderingContext;
    const map = this.map;
    if (!map || !this.march || !this.comp) return;
    if (this.pending) {
      this.upload(g, this.pending);
      this.pending = null;
    }
    const zoom = map.getZoom();
    if (this.easeRadar()) map.triggerRepaint();
    const fade = this.hasField ? this.fade(zoom) : 0;
    const gv = globeView(args);
    // the globe itself only when fully round; while it morphs, the flat scene follows the
    // morph (GLSL_UNMORPH), so nothing jumps
    const mode = gv.t > GLOBE_MODE_T ? 1 : 0;
    if (fade <= 0.001) return;
    const c = map.getCenter();
    const mc = maplibregl.MercatorCoordinate.fromLngLat(c);
    const k = mc.meterInMercatorCoordinateUnits() * 1000; // mercator units per km
    const model = [k, 0, 0, 0, 0, -k, 0, 0, 0, 0, k, 0, mc.x, mc.y, 0, 1];
    const vp = mul(gv.flat, model);
    const inv = mode ? invert(gv.sphere) : invert(vp);
    if (!inv) return;
    const exag = 3 - 2 * smooth(4, 7, zoom);

    const sE = this.sun(c.lat, c.lng);
    const sunS = [sE[1], sE[2], sE[0]]; // planet frame: x → 90°E, y → north, z → 0°
    const sL = sunLocal(sE, c.lat, c.lng);

    // texture LODs from the size of a march pixel on the ground at the centre
    const vpx = g.getParameter(g.VIEWPORT) as Int32Array;
    const near = mode || this.lite ? null : (this.near?.() ?? null), close = near ? smooth(10.5, 13.5, zoom) : 0;
    const base = (near?.base ?? 0) / 1000;
    const kmPx = (40075 * Math.cos((c.lat * Math.PI) / 180)) / (512 * Math.pow(2, zoom)) / map.getPixelRatio() / (this.scale * (map.isMoving() ? 0.7 : 1));
    const lod = (texelKm: number) => Math.max(0, Math.log2(kmPx / texelKm));

    // (coarser while the camera moves: zooming in, the march held the frame rate down)
    const sc = Math.min(1, this.scale * (1 + 0.3 * close)) * (map.isMoving() ? 0.7 : 1);
    const w = Math.max(16, Math.round(vpx[2] * sc));
    const h = Math.max(16, Math.round(vpx[3] * sc));
    this.ensureTargets(g, w, h);

    // 1. march at reduced resolution, unless nothing it depends on has changed since the
    // last one: the radar loop, lightning and traffic repaint the map many times a second
    // with the camera still, and the march is the most expensive pass in the app
    const flat2d = this.lite ? 1 - smooth(5.5, 6.5, zoom) : 0;
    const steps = mode ? this.steps : Math.min(256, Math.round(this.steps * (1.4 + 1.2 * close)));
    const eye = mode ? [0, 0, 0] : [inv[8] / inv[11], inv[9] / inv[11], inv[10] / inv[11]];
    const lods = [lod(19.5), lod(140 / 64), lod(33 / 64)];
    const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
    // (the sun to 0.001 rad, ~0.06°: live, it moves that far every ~14 s)
    const r3 = (v: number) => Math.round(v * 1e3) / 1e3;
    const key = [
      w, h, mode, this.fieldVersion, r4(fade), r4(exag), flat2d.toFixed(3), steps, this.lite ? 1 : 0,
      sunS.map(r3).join(','), sL.map(r3).join(','),
      // (the view: the inverse matrix, and the morph and eye that go with it)
      Array.from(inv, (v) => v.toPrecision(7)).join(','), gv.t.toFixed(4), gv.eye.map((v) => v.toPrecision(7)).join(','),
      mc.x.toPrecision(9), mc.y.toPrecision(9), near ? `${near.key},${base.toFixed(2)}` : '',
    ].join('|');
    const prevFb = g.getParameter(g.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const range = g.getParameter(g.DEPTH_RANGE) as Float32Array;
    g.disable(g.DEPTH_TEST);
    g.disable(g.STENCIL_TEST);
    g.disable(g.CULL_FACE);
    g.depthMask(false);
    g.bindVertexArray(this.vao);
    // (still: a few more, each looking elsewhere between its steps, averaged)
    const again = key === this.marchKey;
    if (!again) this.turn = 0;
    if (!again || (this.fine && this.turn < 16)) {
      this.marchKey = key;
      this.marches++;
      g.bindFramebuffer(g.FRAMEBUFFER, this.fbo);
      g.viewport(0, 0, w, h);
      if (again) {
        g.drawBuffers([g.COLOR_ATTACHMENT0, g.NONE]);
        g.enable(g.BLEND);
        g.blendColor(0, 0, 0, 1 / (this.turn + 1));
        g.blendFunc(g.CONSTANT_ALPHA, g.ONE_MINUS_CONSTANT_ALPHA);
      } else {
        g.drawBuffers([g.COLOR_ATTACHMENT0, g.COLOR_ATTACHMENT1]);
        g.disable(g.BLEND);
        g.clearBufferfv(g.COLOR, 0, [0, 0, 0, 0]);
        g.clearBufferfv(g.COLOR, 1, [0, 0, 0, 0]);
      }
      const p = this.march;
      const L = (n: string) => this.loc(p, n);
      g.useProgram(p);
      g.uniformMatrix4fv(L('u_inv'), false, new Float32Array(inv));
      g.uniformMatrix4fv(L('u_vp'), false, new Float32Array(vp));
      g.uniform3f(L('u_eye'), gv.eye[0], gv.eye[1], gv.eye[2]);
      g.uniform1i(L('u_mode'), mode);
      setMorph(g, L, gv, !mode);
      g.uniform3f(L('u_geoK'), mc.x, mc.y, k);
      g.uniform1f(L('u_exag'), exag);
      g.uniform3f(L('u_sunS'), sunS[0], sunS[1], sunS[2]);
      g.uniform3f(L('u_sunL'), sL[0], sL[1], sL[2]);
      g.uniform3f(L('u_lod'), lods[0], lods[1], lods[2]);
      g.uniform1i(L('u_steps'), steps);
      g.uniform1f(L('u_maxDist'), 400);
      g.uniform1f(L('u_cloudFade'), fade);
      g.uniform1f(L('u_edge'), mapEdge(map));
      g.uniform1f(L('u_flat2d'), flat2d);
      g.uniform1i(L('u_sunSteps'), this.lite ? 2 : 4);
      g.uniform1i(L('u_detail'), this.lite ? 0 : 1);
      g.uniform1f(L('u_close'), close);
      g.uniform1f(L('u_base'), base);
      g.uniform1f(L('u_free'), Math.hypot(eye[0], eye[1], eye[2]) * 1.15 * smooth(10.5, 11.5, zoom));
      g.uniform1f(L('u_angle'), (2 * Math.tan((map.getVerticalFieldOfView() * Math.PI) / 360)) / h);
      g.uniform1f(L('u_turn'), this.turn);
      g.uniform3f(L('u_eyeL'), eye[0], eye[1], eye[2]);
      g.uniform1i(L('u_hasScene'), near?.scene ? 1 : 0);
      g.uniform1i(L('u_scene'), 3);
      g.activeTexture(g.TEXTURE3);
      g.bindTexture(g.TEXTURE_2D, near?.scene ?? null);
      g.activeTexture(g.TEXTURE0);
      g.bindTexture(g.TEXTURE_2D, this.texA);
      g.uniform1i(L('u_A'), 0);
      g.activeTexture(g.TEXTURE1);
      g.bindTexture(g.TEXTURE_2D, this.texB);
      g.uniform1i(L('u_B'), 1);
      g.activeTexture(g.TEXTURE2);
      g.bindTexture(g.TEXTURE_3D, this.texN);
      g.uniform1i(L('u_noise'), 2);
      g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
      g.activeTexture(g.TEXTURE3);
      g.bindTexture(g.TEXTURE_2D, null);
      this.turn++;
      if (this.fine && this.turn < 16) map.triggerRepaint();
    } else this.reuses++;

    // 2. composite at full resolution
    g.bindFramebuffer(g.FRAMEBUFFER, prevFb);
    g.viewport(vpx[0], vpx[1], vpx[2], vpx[3]);
    const q = this.comp;
    const Q = (n: string) => this.loc(q, n);
    g.useProgram(q);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, this.texCol);
    g.uniform1i(Q('u_col'), 0);
    g.activeTexture(g.TEXTURE1);
    g.bindTexture(g.TEXTURE_2D, this.texDep);
    g.uniform1i(Q('u_dep'), 1);
    g.uniform2f(Q('u_depSize'), w, h);
    g.uniform2f(Q('u_range'), range[0], range[1]);
    const amid = !!near?.scene && !!this.stands;
    g.uniform1i(Q('u_hasScene'), amid ? 1 : 0);
    g.uniform1i(Q('u_scene'), 2);
    g.activeTexture(g.TEXTURE2);
    g.bindTexture(g.TEXTURE_3D, null);
    g.bindTexture(g.TEXTURE_2D, near?.scene ?? null);
    this.stands?.set(g, Q, 3);
    // the flat map: terrain (and anything else with depth) in front hides the clouds
    // (only off the globe: in its globe mode MapLibre's depth buffer holds the globe's
    // depths, in another projection than this layer's flat one)
    if (mode === 0 && !gv.isGlobe) {
      g.enable(g.DEPTH_TEST);
      g.depthFunc(g.LEQUAL);
    }
    g.enable(g.BLEND);
    g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    g.bindVertexArray(null);
    g.disable(g.DEPTH_TEST);
    for (const u of [2, 3, 4, 5, 6, 7, 11]) {
      g.activeTexture(g.TEXTURE0 + u);
      g.bindTexture(g.TEXTURE_2D, null);
    }
    g.activeTexture(g.TEXTURE2);
    g.bindTexture(g.TEXTURE_3D, null);
    g.activeTexture(g.TEXTURE0);
  }
}

function smooth(a: number, b: number, x: number) {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function compile(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const mk = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader error');
    return s;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
  gl.bindAttribLocation(p, 0, 'a_pos');
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link error');
  return p;
}
