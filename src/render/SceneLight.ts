// Light traced through the whole map: soft sun shadows, light bouncing between the
// ground, buildings and hills, and reflections in glass and water. Built the way Unreal
// Engine's Lumen is, for a scene that is nearly all "ground with things standing on it":
//
//  - The scene to trace (Lumen's distance fields): seen from straight above, the height of
//    every spot, in five nested squares round the view, each four times wider and coarser
//    than the last. Every square carries coarser and coarser copies holding the highest
//    point in each block, so a ray crosses open air in a few long steps and stops exactly
//    at what it hits. Aircraft and train cars, which move, are boxes tested one by one.
//  - What a ray sees where it lands (Lumen's surface cache): the same squares keep each
//    spot's colour and the height below which it stands in the shade. Built when the view
//    or the sun moves on, then only read.
//  - Screen first: if last frame's picture shows the building that was hit, its light is
//    taken from there. That is already lit by bounces, so light bounces on and on.
//  - A few rays a pixel, at half resolution or less, averaged over the frames (following
//    each spot as the camera moves) and smoothed along surfaces, then put on the picture at
//    full resolution.
//
// It runs right after the buildings, which draw only their materials for it (`deferred` in
// BuildingLayer). The ground is the map as drawn so far: a photograph already lit, so it's
// only made darker or lighter by how its light compares with that of an open spot. Radar
// under the buildings lights nothing and is barely shaded: it's there to be read.
//
// Frame: metres from the view's centre, x east, y north, z up.

import { Temporal } from './Temporal.ts';
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MlMap } from 'maplibre-gl';
import type { BuildingLayer, Materials } from './BuildingLayer.ts';
import { mapEdge } from './CloudLayer.ts';
import { globeView, invert, mul } from './globe.ts';
import { bind, compile, DEM_FS, DEM_VS, DemTiles, LEVELS, N, openLight, QUAD, SHADE_N, SQ, TRACE, UP_FS, wrap } from './lightShared.ts';
import { ReliefLight } from './ReliefLight.ts';
import { GLSL_PBR } from './pbr.ts';
import { HAZE, squeeze } from '../photo/PhotoTiles.ts';
import { GLSL_WATER_MIRROR } from '../water/waves.ts';
import { sunEcef, sunLocal } from '../sun.ts';

/** how much is spent: rays a pixel, resolution (start, least), smoothing passes, and the graphics card's time (ms) */
export interface LightQuality {
  rays: number;
  scale: number;
  min: number;
  smooth: number;
  budget: number;
}

/** things that move: per box, three rows (metres → a cube of ±1) and a colour */
export interface Boxes {
  data: Float32Array;
  n: number;
}

/** Google's surface is traced as high as it really is, over a floor this far (m) under the sea: what's kept in the squares then doesn't hang on which height counts as the ground, which moves with the view */
const DEEP = 500;
const MAX_BOXES = 48;
const EARTH = 2 * Math.PI * 6371008.8;

/** Where each pixel of a pass looks, and what's there. */
const VIEW = `
uniform vec3 u_cam, u_d0, u_dx, u_dy;
vec3 rayDir(vec2 uv) { vec2 n = uv * 2.0 - 1.0; return normalize(u_d0 + n.x * u_dx + n.y * u_dy); }
vec2 packN(vec3 n) {
  vec3 q = n / (abs(n.x) + abs(n.y) + abs(n.z));
  return q.z >= 0.0 ? q.xy : (1.0 - abs(q.yx)) * vec2(q.x < 0.0 ? -1.0 : 1.0, q.y < 0.0 ? -1.0 : 1.0);
}
/** the way the crown faces round a leaf */
vec3 crownN(vec3 n) { return normalize(n + vec3(0.0, 0.0, 0.9)); }
vec3 unpackN(vec2 e) {
  vec3 n = vec3(e, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) n.xy = (1.0 - abs(n.yx)) * vec2(n.x < 0.0 ? -1.0 : 1.0, n.y < 0.0 ? -1.0 : 1.0);
  return normalize(n);
}`;
const MATS = `
uniform sampler2D u_emit, u_sunl, u_alb, u_nrm;
uniform highp sampler2D u_dep;
uniform int u_mats;
uniform vec4 u_zr;    // the matrix's z and w rows, and how depth was squeezed
uniform vec3 u_wr;
uniform vec2 u_range;
uniform vec2 u_far;     // Google's cities: the squeezed end of the depths (PhotoTiles' squeeze)
uniform sampler2D u_seen;  // with hills: where no hill hides the building
uniform int u_hide;
bool hidden(vec2 uv) { return u_hide == 1 && texelFetch(u_seen, ivec2(uv * vec2(textureSize(u_seen, 0))), 0).r < 0.5; }
ivec2 matAt(vec2 uv) { return ivec2(uv * vec2(textureSize(u_sunl, 0))); }
/** the depth of the building there, before any squeezing (2: none) */
float buildingZ(vec2 uv) {
  float d = texelFetch(u_dep, matAt(uv), 0).r;
  if (d >= u_range.y) return 2.0;
  float z = (d - u_range.x) / (u_range.y - u_range.x) * 2.0 - 1.0;
  if (u_far.y > 0.0 && z > u_far.x) z = u_far.x + u_far.y * (z - u_far.x) / max(1.0 - z, u_far.y * 0.01);
  return z;
}
/** how far off the building there is (0: none) */
float buildingT(vec2 uv, vec3 rd) {
  float z = buildingZ(uv);
  if (z > 1.5) return 0.0;
  float t = u_zr.w / (z * dot(u_wr, rd) - dot(u_zr.xyz, rd));
  return t < 0.0 ? 1e5 : min(t, 1e5);
}`;

/** for what's drawn after the buildings: how far off (m) the one at a pixel is, as sharp as the screen; 0: none (needs `stands`) */
export const GLSL_STANDS = `${VIEW}${MATS}
uniform int u_stands;
bool standsThere(vec2 uv) { return u_stands == 1 && !hidden(uv) && texelFetch(u_emit, matAt(uv), 0).a > 0.5; }
float standsAt(vec2 uv) { return standsThere(uv) ? buildingT(uv, rayDir(uv)) : 0.0; }
/** …or its depth (2: none) */
float standsZ(vec2 uv) { return standsThere(uv) ? buildingZ(uv) : 2.0; }`.replaceAll('u_range', 'u_matRange').replaceAll('u_dep', 'u_matDep').replaceAll('u_far', 'u_matFar');
const OURS: Record<string, string> = { u_range: 'u_matRange', u_dep: 'u_matDep', u_far: 'u_matFar' };

// 0. with hills: the buildings' depth against the map's own, which has the hills in it
// (the same depth BuildingLayer's composite wrote)
const SEEN_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 frag;
uniform sampler2D u_emit;
uniform highp sampler2D u_dep;
void main() {
  if (texture(u_emit, v_uv).a < 0.004) discard;
  ivec2 size = textureSize(u_dep, 0), i = ivec2(floor(v_uv * vec2(size) - 0.5));
  float d = 1.0;
  for (int y = 0; y < 2; y++) for (int x = 0; x < 2; x++) d = min(d, texelFetch(u_dep, clamp(i + ivec2(x, y), ivec2(0), size - 1), 0).r);
  gl_FragDepth = d;
  frag = vec4(1.0);
}`;

const FAR = '60000.0';

// 1. what's under each pixel: distance · facing · 0 sky, 1 ground, 2 building, 3 tree or shrub, 4 grass, 5 water on Google's surface
const GEO_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 frag;
${GLSL_PBR}
${TRACE}
${VIEW}
${MATS}
void main() {
  vec3 rd = rayDir(v_uv);
  frag = vec4(0.0);
  float bt = u_mats == 1 && !hidden(v_uv) ? buildingT(v_uv, rd) : 0.0;
  if (bt > 0.0) {
    vec3 q = texelFetch(u_nrm, matAt(v_uv), 0).xyz;
    vec2 e = q.xy * 2.0 - 1.0;
    float leaf = texelFetch(u_sunl, matAt(v_uv), 0).a;
    // (leaves face every way: what's traced is the light on the crown)
    if (leaf > 1.5) e = packN(crownN(unpackN(e)));
    frag = vec4(bt, e, q.z > 0.8 && leaf < 1.5 ? 5.0 : leaf > 3.9 ? 4.0 : leaf > 1.5 ? 3.0 : 2.0);
    return;
  }
  if (u_hills == 0) {
    float t = -u_cam.z / rd.z;
    if (rd.z < 0.0 && t < ${FAR}) frag = vec4(t, 0.0, 0.0, 1.0);
    return;
  }
  Hit h = trace(u_cam, rd, 1e6, 160, false);
  if (h.kind == 1) frag = vec4(h.t, packN(groundNormal((u_cam + rd * h.t).xy, h.sq)), 1.0);
}`;

// 2. a few rays from each: light from all round · the sun; what's mirrored
const RAYS_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
layout(location = 0) out vec4 o_light;   // light arriving · share of the sun
layout(location = 1) out vec4 o_mirror;  // light in the reflection · how much of it is things, not sky (water's own sky is drawn already)
uniform sampler2D u_geo;
uniform sampler2D u_water;
uniform int u_hasWater;
uniform sampler2D u_last;       // last frame's picture, what it was of, and from where
uniform sampler2D u_lastGeo;
uniform mat4 u_P;
uniform mat4 u_lastP;
uniform vec3 u_lastCam;
uniform int u_hasLast;
uniform float u_seed;
uniform int u_rays;
${GLSL_PBR}
${TRACE}
${VIEW}
${MATS}
const float BOUNCE = 2.2, GLEAM = 2.0; // (GLEAM: the same for what glass mirrors)
vec2 rnd(float k) {
  return fract(vec2(hash12(gl_FragCoord.xy), hash12(gl_FragCoord.yx + 71.7)) + (u_seed * float(u_rays + 2) + k) * vec2(0.7548776662, 0.5698402910));
}
vec3 seen(Hit h, vec3 o, vec3 d, bool mirror) {
  if (h.kind == 0) return vec3(0.0);
  if (u_hasLast == 1 && (h.kind == 2 || h.kind == 3)) {
    vec3 p = o + d * h.t;
    vec4 q = u_lastP * vec4(p, 1.0);
    vec2 uv = q.xy / q.w * 0.5 + 0.5;
    if (q.w > 0.0 && all(greaterThan(uv, vec2(0.004))) && all(lessThan(uv, vec2(0.996)))) {
      vec4 g = texture(u_lastGeo, uv);
      float t = length(p - u_lastCam);
      if (g.w > 1.5 && abs(g.x - t) < 1.5 + t * 0.01) return min(fromMap(textureLod(u_last, uv, 0.0).rgb), vec3(4.0));
    }
  }
  return min(lightFrom(h, o, d, mirror), vec3(4.0));
}
/**
 * Along the ray across the screen: how far off the thing it meets is; 0: nothing, it ends in
 * the sky; -1: can't tell from here (it left the picture, or went behind something).
 */
float onScreen(vec3 o, vec3 d, float far, float jit) {
  vec4 A = u_P * vec4(o, 1.0), D = u_P * vec4(d, 0.0);
  if (A.w <= 0.0) return -1.0;
  if (A.w + D.w * far < A.w * 0.05) far = -A.w * 0.95 / D.w;
  vec4 B = A + D * far;
  vec2 a = A.xy / A.w * 0.5 + 0.5, b = B.xy / B.w * 0.5 + 0.5, v = b - a;
  // (as far as the picture's edge)
  vec2 e = (mix(vec2(0.001), vec2(0.999), step(0.0, v)) - a) / (abs(v) + 1e-7) * sign(v + 1e-9);
  float end = min(1.0, min(e.x, e.y)), was = 0.0;
  if (end <= 0.0) return -1.0;
  bool lost = end < 1.0, behind = false;
  const int STEPS = 56;
  for (int i = 0; i < STEPS; i++) {
    // (closer together near the water's edge, where things stand on their own reflection)
    float k = (float(i) + jit) / float(STEPS), s = end * k * mix(k, 1.0, 0.35);
    float t = far * s * A.w / (B.w + s * (A.w - B.w));
    vec4 g = texelFetch(u_geo, ivec2((a + v * s) * vec2(textureSize(u_geo, 0))), 0);
    float r = length(o + d * t - u_cam);
    bool solid = g.w > 1.5 && g.w < 4.5 || g.w == 1.0 && u_hills == 1;
    if (solid && r > g.x) {
      if (!behind) {
        float lo = was, hi = s;
        for (int j = 0; j < 6; j++) {
          float m = (lo + hi) * 0.5, tm = far * m * A.w / (B.w + m * (A.w - B.w));
          vec4 q = texelFetch(u_geo, ivec2((a + v * m) * vec2(textureSize(u_geo, 0))), 0);
          if (q.w > 0.5 && q.w < 4.5 && length(o + d * tm - u_cam) > q.x) { hi = m; t = tm; g = q; } else lo = m;
        }
        r = length(o + d * t - u_cam);
        if (r - g.x < 2.0 + r * 0.012 && d.z * t > 0.3) return t;
      }
      behind = lost = true;
    } else behind = false;
    was = s;
  }
  return lost ? -1.0 : 0.0;
}
/** how far over Google's water rays set out: in the wider squares, drawn from coarse tiles, it's metres out */
float clearOf(int c) { return 1.0 + cellOf(c) + (c > 0 ? 25.0 : 0.0); }
/** what the water at p mirrors, were it calm (the picture is bent by its waves later) */
vec4 inWater(vec3 p, vec3 rd, float a2, float up) {
  vec2 r = rnd(float(u_rays) + 1.0);
  vec2 sl = sqrt(max(-a2 * 0.12 * log(1.0 - r.y * 0.99), 0.0)) * vec2(cos(r.x * 6.2831853), sin(r.x * 6.2831853));
  vec3 d = reflect(rd, normalize(vec3(sl, 1.0)));
  d.z = max(abs(d.z), 0.002);
  d = normalize(d);
  float t = onScreen(p + vec3(0.0, 0.0, 0.05), d, u_sq[1].z * 4.0, fract(r.x * 7.31 + r.y));
  if (t == 0.0) return vec4(0.0);
  if (t > 0.0) {
    vec4 q = (u_hasLast == 1 ? u_lastP : u_P) * vec4(p + d * t, 1.0);
    vec2 uv = q.xy / q.w * 0.5 + 0.5;
    if (u_hasLast == 1 && q.w > 0.0 && all(greaterThan(uv, vec2(0.001))) && all(lessThan(uv, vec2(0.999)))) return vec4(min(fromMap(textureLod(u_last, uv, 0.0).rgb), vec3(4.0)), 1.0);
  }
  // (well clear of the surface, which on Google's has steps in it from tile to tile; and
  // what lies as low as the water is more of it, or its bed)
  vec3 o = p + vec3(0.0, 0.0, 0.05 + up);
  Hit h = trace(o, d, u_sq[1].z * 4.0, 80, true);
  if (h.kind == 0 || up > 0.0 && d.z * h.t < 1.0) return vec4(0.0);
  return vec4(seen(h, o, d, true), 1.0);
}
void main() {
  vec4 geo = texelFetch(u_geo, ivec2(gl_FragCoord.xy), 0);
  o_light = vec4(0.0, 0.0, 0.0, 1.0);
  o_mirror = vec4(0.0);
  if (geo.w < 0.5) return;
  vec3 rd = rayDir(v_uv), n = unpackN(geo.yz), p = u_cam + rd * geo.x;
  int c = squareAt(p.xy);
  if (c > ${SQ - 1}) {
    o_light = vec4(pbrIrr(n, u_sun), 1.0);
    return;
  }
  // (off the surface by a cell or so: that's how finely the squares know it)
  float cell = cellOf(c);
  vec3 o = p + n * cell * (geo.w > 2.5 ? 0.3 : geo.w > 1.5 ? 1.2 : u_hills == 1 ? 0.8 : 0.0) + vec3(0.0, 0.0, 0.05);
  // (water: well clear of the surface it's on, which has steps in it from tile to tile)
  if (geo.w > 4.5) o = p + vec3(0.0, 0.0, clearOf(c));
  if (geo.w > 2.5 && geo.w < 3.5) {
    // (a tree is a solid lump in the squares: from its leaves, start on top of it. What
    // shades them from inside is in their picture)
    ivec3 k = ivec3(ivec2(cellsAt(o.xy, c)), c);
    float w = texelFetch(u_W, k, 0).a;
    float top = texelFetch(u_H, k, 0).r;
    if (w > 0.15 && w < 0.45 || u_lift > 0.0 && w > 0.0 && top - o.z < 15.0 + cell * 1.5) o.z = max(o.z, top + 0.1 + (u_lift > 0.0 ? cell * 0.7 : 0.0));
  }
  vec3 a = normalize(abs(n.z) < 0.9 ? cross(n, vec3(0.0, 0.0, 1.0)) : cross(n, vec3(1.0, 0.0, 0.0))), b = cross(n, a);

  vec3 up = pbrIrr(vec3(0.0, 0.0, 1.0), u_sun), down = pbrIrr(vec3(0.0, 0.0, -1.0), u_sun), sum = vec3(0.0);
  float reach = u_sq[1].z * 2.0;
  for (int i = 0; i < u_rays; i++) {
    vec2 r = rnd(float(i));
    float ph = r.x * 6.2831853, s = sqrt(r.y);
    vec3 d = normalize(a * cos(ph) * s + b * sin(ph) * s + n * sqrt(1.0 - r.y));
    Hit h = trace(o, d, reach, 56, true);
    // (BOUNCE: Lumen's "diffuse colour boost". Real streets bounce light around far more
    // often than a few frames' worth of rays do, and the map's own colours are dark)
    sum += h.kind == 0 ? (d.z > 0.0 ? up : down) : min(seen(h, o, d, false) * BOUNCE, vec3(4.0));
  }
  o_light.rgb = sum / float(u_rays);

  // the sun: a disc, so shadows soften with distance from what casts them
  if (u_sun.z > -0.01) {
    float face = dot(n, u_sun);
    if (geo.w == 2.0 && face <= 0.0) o_light.a = 0.0;
    else {
      vec2 r = rnd(float(u_rays));
      vec3 e = normalize(cross(u_sun, vec3(0.0, 1.0, 0.02))), f = cross(u_sun, e);
      vec3 d = normalize(u_sun + (e * cos(r.x * 6.2831853) + f * sin(r.x * 6.2831853)) * sqrt(r.y) * 0.0075);
      d.z = max(d.z, 0.004);
      o_light.a = sunFar(o, d);
    }
  }

  // mirrors: smooth walls, and water
  if (geo.w > 4.5) {
    float a = texelFetch(u_sunl, matAt(v_uv), 0).a;
    o_mirror = inWater(p, rd, a * a, clearOf(c));
  } else if (geo.w > 1.5) {
    // (every wall's, glass there or not: the panes next to this spot are seen by it too)
    if (n.z > 0.5 || geo.w > 2.5) return;
    const float rough = 0.12;
    vec3 d = reflect(rd, n);
    vec2 r = rnd(float(u_rays) + 1.0);
    d = normalize(d + (a * cos(r.x * 6.2831853) + b * sin(r.x * 6.2831853)) * rough * rough * sqrt(r.y));
    if (dot(d, n) < 0.0) d = reflect(d, n);
    Hit h = trace(o, d, reach * 2.0, 80, true);
    o_mirror = vec4(h.kind == 0 ? min(pbrEnv(d, u_sun), vec3(4.0)) : min(seen(h, o, d, true) * GLEAM, vec3(4.0)), 1.0);
  } else if (u_hasWater == 1) {
    vec4 w = texture(u_water, v_uv);
    if (w.a > 0.02) o_mirror = inWater(p, rd, w.z, 0.0);
  }
}`;

// 3. averaged into the frames before, where they show the same spot
const MIX_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
layout(location = 0) out vec4 o_light;
layout(location = 1) out vec4 o_mirror;
layout(location = 2) out vec4 o_count;   // how many frames are in it
uniform sampler2D u_geo, u_newL, u_newM, u_oldL, u_oldM, u_oldN, u_lastGeo;
uniform mat4 u_lastP;
uniform vec3 u_lastCam;
uniform int u_hasLast;
uniform float u_most;
${VIEW}
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy);
  vec4 geo = texelFetch(u_geo, at, 0), l = texelFetch(u_newL, at, 0), m = texelFetch(u_newM, at, 0);
  float n = 0.0;
  vec4 ol = vec4(0.0), om = vec4(0.0);
  if (any(isnan(l)) || any(isinf(l))) l = vec4(0.0, 0.0, 0.0, 1.0);
  if (any(isnan(m)) || any(isinf(m))) m = vec4(0.0);
  if (geo.w > 0.5 && u_hasLast == 1) {
    vec3 p = u_cam + rayDir(v_uv) * geo.x, nn = unpackN(geo.yz);
    vec4 q = u_lastP * vec4(p, 1.0);
    vec2 size = vec2(textureSize(u_oldL, 0)), uv = (q.xy / q.w * 0.5 + 0.5) * size - 0.5, f = fract(uv);
    float t = length(p - u_lastCam), ws = 0.0;
    if (q.w > 0.0) for (int i = 0; i < 4; i++) {
      ivec2 k = ivec2(i & 1, i >> 1), s = ivec2(floor(uv)) + k;
      if (any(lessThan(s, ivec2(0))) || any(greaterThanEqual(s, ivec2(size)))) continue;
      vec4 g = texelFetch(u_lastGeo, s, 0);
      // (leaves: a crown's light is much the same all over)
      bool leafy = geo.w > 2.5;
      if (g.w != geo.w || abs(g.x - t) > (leafy ? 3.0 + t * 0.05 : 0.6 + t * 0.03) || dot(unpackN(g.yz), nn) < (leafy ? 0.2 : 0.8)) continue;
      float w = (k.x == 1 ? f.x : 1.0 - f.x) * (k.y == 1 ? f.y : 1.0 - f.y) + 1e-4;
      ol += texelFetch(u_oldL, s, 0) * w;
      om += texelFetch(u_oldM, s, 0) * w;
      n += texelFetch(u_oldN, s, 0).r * w;
      ws += w;
    }
    if (ws > 0.01) { ol /= ws; om /= ws; n /= ws; } else n = 0.0;
  }
  n = min(n + 1.0, u_most);
  // shadows that moved on: where all the new rays around agree, so must the average
  float lo = 1.0, hi = 0.0;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
    float v = texelFetch(u_newL, clamp(at + ivec2(x, y), ivec2(0), textureSize(u_newL, 0) - 1), 0).a;
    lo = min(lo, v); hi = max(hi, v);
  }
  ol.a = clamp(ol.a, lo, hi);
  o_light = mix(ol, l, 1.0 / n);
  o_mirror = mix(om, m, 1.0 / min(n, 24.0));
  o_count = vec4(n);
}`;

// 4. smoothed along surfaces, less the more frames there are
const SMOOTH_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 frag;
uniform sampler2D u_geo, u_light, u_count;
uniform int u_step;
${VIEW}
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy), size = textureSize(u_geo, 0);
  vec4 geo = texelFetch(u_geo, at, 0), c = texelFetch(u_light, at, 0);
  frag = c;
  if (geo.w < 0.5) return;
  float frames = texelFetch(u_count, at, 0).r;
  vec3 rd = rayDir(v_uv), n = unpackN(geo.yz), p = u_cam + rd * geo.x;
  float px = geo.x * length(rayDir(v_uv + vec2(1.0 / float(size.x), 0.0)) - rd);
  float lum = dot(c.rgb, vec3(0.3, 0.6, 0.1)) + 0.02;
  // (a long average is trusted: neighbours only fill in what it still lacks)
  float loose = 1.5 / sqrt(frames) + 0.06, looseSun = 2.0 / sqrt(frames);
  vec4 sum = c;
  vec2 ws = vec2(1.0);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    if (x == 0 && y == 0) continue;
    ivec2 s = at + ivec2(x, y) * u_step;
    if (any(lessThan(s, ivec2(0))) || any(greaterThanEqual(s, size))) continue;
    vec4 g = texelFetch(u_geo, s, 0);
    if (g.w != geo.w) continue;
    vec3 q = u_cam + rayDir((vec2(s) + 0.5) / vec2(size)) * g.x;
    float w = (geo.w > 2.5 ? pow(max(dot(n, unpackN(g.yz)), 0.0), 3.0) * exp(-length(q - p) / (px * float(u_step) * 2.0 + 2.0))
      : pow(max(dot(n, unpackN(g.yz)), 0.0), 24.0) * exp(-abs(dot(n, q - p)) / (px * float(u_step) * 0.7 + 0.3))) * (x == 0 || y == 0 ? 0.7 : 0.45);
    vec4 l = texelFetch(u_light, s, 0);
    float wl = w * exp(-abs(dot(l.rgb, vec3(0.3, 0.6, 0.1)) + 0.02 - lum) / (lum * loose * 2.0));
    float wa = w * exp(-abs(l.a - c.a) / (looseSun * 0.5 + 1e-3));
    sum += vec4(l.rgb * wl, l.a * wa);
    ws += vec2(wl, wa);
  }
  frag = vec4(sum.rgb / ws.x, sum.a / ws.y);
}`;

// 5. the picture: each surface under the light that reaches it
const LIT_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 frag;
uniform sampler2D u_map;       // the map as drawn so far
uniform sampler2D u_ground;    // …before any radar went on it
uniform int u_hasGround;
uniform sampler2D u_geo, u_light, u_mirror;
uniform sampler2D u_water;
uniform int u_hasWater;
uniform vec3 u_haze;
${GLSL_PBR}
${VIEW}
${MATS}
uniform vec3 u_sun;
uniform vec3 u_open;
uniform float u_sunUp;
uniform float u_edge;          // clip y where the flat map ends and the sky begins
uniform float u_high;          // the camera's height over the ground (m)
const float EXPOSED = 0.7;
vec3 fromMap(vec3 c) { return -log(1.0 - min(pow(c, vec3(2.2)), 0.97)) / (1.35 * EXPOSED); }

/** the traced light at a full-resolution pixel, from those of its own surface around it */
void gather(float kind, float t, vec3 n, out vec4 light, out vec4 mirror, out vec3 gn) {
  vec2 size = vec2(textureSize(u_geo, 0)), q = v_uv * size - 0.5, f = fract(q);
  light = vec4(0.0); mirror = vec4(0.0); gn = vec3(0.0);
  float ws = 0.0, bestW = -1.0;
  ivec2 best = ivec2(q);
  for (int i = 0; i < 4; i++) {
    ivec2 k = ivec2(i & 1, i >> 1), s = clamp(ivec2(floor(q)) + k, ivec2(0), ivec2(size) - 1);
    vec4 g = texelFetch(u_geo, s, 0);
    float w = (k.x == 1 ? f.x : 1.0 - f.x) * (k.y == 1 ? f.y : 1.0 - f.y) + 0.01;
    vec3 sn = unpackN(g.yz);
    if (g.w != kind) w *= 1e-5;
    else if (kind > 1.5) w *= pow(max(dot(sn, n), 0.0), kind > 2.5 ? 2.0 : 8.0) * exp(-abs(g.x - t) / ((kind > 2.5 ? 3.0 : 0.5) + t * 0.01)) + 1e-4;
    light += texelFetch(u_light, s, 0) * w;
    vec4 mi = texelFetch(u_mirror, s, 0);
    mirror += mi * w;
    gn += sn * w;
    ws += w;
  }
  light /= ws; mirror /= ws; gn = normalize(gn);
  // (spots with no mirror traced have nothing to say about it)
  if (kind > 1.5 && kind < 4.5) mirror = mirror.a > 0.02 ? vec4(mirror.rgb / mirror.a, 1.0) : vec4(light.rgb, 0.0);
}

${HAZE}
${GLSL_WATER_MIRROR}
uniform mat4 u_P;
/** the traced mirror image there, from spots of water only */
vec4 imageAt(vec2 uv, bool google) {
  ivec2 size = textureSize(u_geo, 0);
  vec2 q = uv * vec2(size) - 0.5, f = fract(q);
  vec4 sum = vec4(0.0);
  float ws = 0.0;
  for (int i = 0; i < 4; i++) {
    ivec2 k = ivec2(i & 1, i >> 1), s = ivec2(floor(q)) + k;
    if (any(lessThan(s, ivec2(0))) || any(greaterThanEqual(s, size))) continue;
    float kind = texelFetch(u_geo, s, 0).w;
    if (google ? kind != 5.0 : kind != 1.0 || texture(u_water, (vec2(s) + 0.5) / vec2(size)).a < 0.3) continue;
    float w = (k.x == 1 ? f.x : 1.0 - f.x) * (k.y == 1 ? f.y : 1.0 - f.y) + 1e-3;
    sum += texelFetch(u_mirror, s, 0) * w;
    ws += w;
  }
  return ws > 0.004 ? sum / ws : vec4(-1.0);
}
/**
 * What's mirrored, bent by the waves: a wave sends the eye where calm water does some way
 * up or down the picture, so that's where to look.
 */
vec4 imageIn(vec3 rd, vec3 n, bool google) {
  vec3 R = reflect(rd, normalize(vec3(n.xy * 0.45, 1.0)));
  vec4 q = u_P * vec4(vec3(R.xy, -max(abs(R.z), 0.004)), 0.0);
  vec2 go = q.w > 0.0 ? clamp(q.xy / q.w * 0.5 + 0.5 - v_uv, vec2(-0.12), vec2(0.12)) : vec2(0.0);
  vec4 m = imageAt(v_uv + go, google);
  if (m.a < 0.0) m = imageAt(v_uv + go * 0.4, google);
  if (m.a < 0.0) m = imageAt(v_uv, google);
  // (right at the shore: the nearest that is water)
  for (int i = 1; i < 4 && m.a < 0.0; i++) m = imageAt(v_uv - vec2(0.0, float(i) * 1.2 / float(textureSize(u_geo, 0).y)), google);
  return max(m, 0.0);
}
/** things show in water more than a wave's own angle to the eye would have it: every wave has a side that faces them */
float imageF(float F) { return min(F * 1.5 + 0.11, 1.0); }
void main() {
  vec4 under = texelFetch(u_map, ivec2(gl_FragCoord.xy), 0);
  vec3 rd = rayDir(v_uv), col = under.rgb;
  float cover = u_mats == 1 && !hidden(v_uv) ? texture(u_emit, v_uv).a : 0.0;
  vec4 light, mirror;
  vec3 gn;

  if (cover < 0.995 && v_uv.y * 2.0 - 1.0 < u_edge && texture(u_geo, v_uv).w > 0.0) {
    // the ground: a photograph of an open spot, lit more or less than one
    gather(1.0, 0.0, vec3(0.0, 0.0, 1.0), light, mirror, gn);
    vec3 sun = pbrSun(u_sun) / PBR_PI * u_sunUp;
    vec3 D = fromMap(under.rgb);
    // (hills: their own slopes' shading is in the picture already)
    vec3 k = (sun * light.a + light.rgb) / (sun + (gn.z < 0.999 ? pbrIrr(gn, u_sun) : u_open));
    // (the photograph has shade of its own, and the eye takes most of the blue out of shade)
    k = mix(vec3(dot(k, vec3(0.3, 0.6, 0.1))), k, 0.7);
    k = clamp(0.1 + 0.9 * k, 0.0, 3.0);
    // (by night it's lamps that show, and they don't need lighting)
    k = mix(clamp(k, 0.75, 1.0), k, smoothstep(-0.08, 0.05, u_sun.z));
    // radar drawn on the ground keeps its colours
    float data = u_hasGround == 1 ? smoothstep(0.03, 0.12, length(under.rgb - texture(u_ground, v_uv).rgb)) : 0.0;
    k = mix(k, clamp(vec3(dot(k, vec3(0.3, 0.6, 0.1))), 0.8, 1.0), data);
    vec3 L = D * k;
    if (u_hasWater == 1) {
      vec4 w = texture(u_water, v_uv);
      w.a *= 1.0 - data;
      if (w.a > 0.01) {
        vec3 N = vec3(w.xy, sqrt(max(0.05, 1.0 - dot(w.xy, w.xy))));
        float F = 0.02 + 0.98 * pow(1.0 - clamp(dot(N, -rd), 0.0, 1.0), 5.0);
        mirror = imageIn(rd, N, false);
        // what's mirrored hides the sky that's drawn there now. (Water is mostly what it
        // mirrors: shade dims it less than land.)
        vec3 R = reflect(rd, N), lum = vec3(0.3, 0.6, 0.1);
        float sky = min(dot(pbrEnv(vec3(R.xy, abs(R.z)), u_sun), lum) * F * 0.45 / max(dot(D, lum), 1e-3), 0.85);
        L = mix(L, D * mix(vec3(1.0), k, 0.4) * (1.0 - max(sky, imageF(F)) * mirror.a) + mirror.rgb * imageF(F), w.a);
      }
    }
    col = min(under.rgb, vec3(1.0));
    vec3 lit = pow(1.0 - exp(-max(L, 0.0) * 1.35 * EXPOSED), vec3(1.0 / 2.2));
    col = max(col + lit - pow(1.0 - exp(-D * 1.35 * EXPOSED), vec3(1.0 / 2.2)), 0.0);
  }
  if (cover > 0.005) {
    vec4 e = texture(u_emit, v_uv), s = texture(u_sunl, v_uv), a = texture(u_alb, v_uv), r = texture(u_nrm, v_uv);
    float t = buildingT(v_uv, rd);
    vec3 n = unpackN(r.xy * 2.0 - 1.0);
    float leaf = s.a / cover;
    bool wet = r.z > 0.8 * cover && leaf < 1.5;
    gather(wet ? 5.0 : leaf > 3.9 ? 4.0 : leaf > 1.5 ? 3.0 : 2.0, t, leaf > 1.5 ? crownN(n) : n, light, mirror, gn);
    // (the eye takes much of the blue out of shade)
    light.rgb = mix(vec3(dot(light.rgb, vec3(0.3, 0.6, 0.1))), light.rgb, 0.55);
    // (what's halfway onto a building's edge is averaged with nothing: undo that)
    e.rgb /= cover; s /= cover; a /= cover;
    Material m;
    m.albedo = a.rgb * a.rgb; m.rough = leaf > 1.5 ? 0.9 : clamp(s.a, 0.0, 1.0); m.metal = 0.0; m.f0 = vec3(r.z * r.z); m.emit = vec3(0.0); m.ao = clamp(a.a, 0.0, 1.0);
    // the wall under the light from all round, and the glass in it with what it mirrors:
    // apart, so that windows too small to see one by one still mirror as windows do
    float glass = clamp(r.a / cover, 0.0, 1.0), fg = m.f0.r + (1.0 - m.f0.r) * pow(1.0 - max(dot(n, -rd), 0.0), 5.0);
    vec3 around;
    if (wet) {
      // (the sky in it is this pixel's own wave's; what hides the sky there was traced)
      Water w;
      w.n = n; w.a2 = s.a * s.a; w.foam = 1.0 - glass;
      float F = waterF(w, -rd);
      light = mix(vec4(pbrIrr(vec3(0.0, 0.0, 1.0), u_sun), 1.0), light, m.ao);
      mirror = imageIn(rd, n, true);
      float Fi = mix(F, imageF(F), clamp(mirror.a, 0.0, 1.0));
      around = m.albedo * light.rgb * (1.0 - Fi) + F * pbrEnv(waterR(n, w.a2, -rd), u_sun) * (1.0 - clamp(mirror.a, 0.0, 1.0)) + mirror.rgb * Fi;
    } else if (glass > 0.004) {
      m.f0 = vec3(0.04); m.rough = 0.85;
      around = pbrAround(m, n, -rd, light.rgb, light.rgb) * (1.0 - glass * fg) + mirror.rgb * glass * fg;
    } else around = pbrAround(m, n, -rd, light.rgb, mirror.rgb);
    vec3 c = (s.rgb * light.a + around) * EXPOSED + e.rgb;
    vec3 b = pbrDisplay(c);
    // graded and hazed as BuildingLayer does
    b = mix(vec3(dot(b, vec3(0.2126, 0.7152, 0.0722))), b, 0.85) * 0.92;
    // (Google's hills reach up past the horizon: far ones go over into the sky right behind them)
    if (u_edge < -1.0) b = mix(b, skyColor(rd, u_sun, false), hazeOf(t / max(14000.0, u_high * 5.0)));
    else b = mix(b, pbrDisplay(u_haze), (1.0 - exp(-t / 14000.0)) * (leaf > 1.5 ? 0.15 : 0.6));
    col = mix(col, b, clamp(cover, 0.0, 1.0));
  }
  // (dithered: slow gradients band in 8 bits)
  col += (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0;
  frag = vec4(col, max(under.a, cover));
}`;

// 6. the water on Google's surface as WaterLayer.surface has it on the flat maps, for the storms' reflections
const SURF_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 frag;
${GLSL_PBR}
${VIEW}
${MATS}
void main() {
  float cover = texelFetch(u_emit, matAt(v_uv), 0).a;
  vec4 r = texelFetch(u_nrm, matAt(v_uv), 0);
  float a = texelFetch(u_sunl, matAt(v_uv), 0).a;
  frag = cover > 0.5 && r.z > 0.8 * cover && a < 1.5 * cover ? vec4(unpackN(r.xy * 2.0 - 1.0).xy, a * a, r.a) : vec4(0.0);
}`;

// ---- the squares

/** for every spot, how high up its shade reaches: along the sun's way, whatever stands highest over the sloping light */
const SHADE_FS = `#version 300 es
precision highp float;
out vec4 frag;
uniform int u_layer;
${GLSL_PBR}
${TRACE}
void main() {
  vec4 sq = u_sq[u_layer];
  vec2 p = sq.xy - sq.z + gl_FragCoord.xy / ${SHADE_N}.0 * sq.z * 2.0, dir = normalize(u_sun.xy + vec2(1e-5, 0.0));
  float rise = max(u_sun.z, 0.004) / max(length(u_sun.xy), 1e-4), cell = cellOf(u_layer), t = cell, st = cell, top = -1e5, off = 0.0;
  // (as far as the last square goes: hills a long way off shade what's here)
  for (int i = 0; i < 64; i++) {
    t += st;
    vec2 q = p + dir * t;
    int c = squareAt(q);
    if (c > ${SQ - 1}) break;
    int lv = clamp(int(log2(st / cellOf(c))), 0, ${LEVELS - 1});
    float z = texelFetch(u_H, ivec3(ivec2(cellsAt(q, c)) >> lv, c), lv).r - t * rise;
    if (z > top) { top = z; off = t; }
    st *= 1.15;
  }
  frag = vec4(top, off, 0.0, 1.0);
}`;
/** the map's own picture laid out from above, where it can be seen; what's off screen is kept */
const LAY_FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
out vec4 frag;
uniform sampler2D u_map;
uniform sampler2DArray u_H;
uniform sampler2DArray u_old;
uniform int u_layer;
uniform vec4 u_here;      // this square: middle, half size
uniform vec4 u_was;       // …when the old copy was made (in this frame), w: 0 none
uniform mat4 u_P;
uniform float u_lod;
uniform int u_hills;
void main() {
  vec2 p = u_here.xy - u_here.z + gl_FragCoord.xy / ${N}.0 * u_here.z * 2.0;
  float z = u_hills == 1 ? texelFetch(u_H, ivec3(ivec2(gl_FragCoord.xy), u_layer), 0).g : 0.0;
  vec4 q = u_P * vec4(p, z, 1.0);
  vec2 uv = q.xy / q.w * 0.5 + 0.5;
  if (q.w > 0.0 && all(greaterThan(uv, vec2(0.003))) && all(lessThan(uv, vec2(0.997)))) {
    frag = vec4(textureLod(u_map, uv, u_lod).rgb, 1.0);
    return;
  }
  vec2 o = (p - u_was.xy + u_was.z) / (2.0 * u_was.z);
  frag = u_was.w > 0.0 && all(greaterThan(o, vec2(0.0))) && all(lessThan(o, vec2(1.0))) ? texelFetch(u_old, ivec3(ivec2(o * ${N}.0), u_layer), 0) : vec4(0.0);
}`;

interface Prog {
  p: WebGLProgram;
  U: (n: string) => WebGLUniformLocation | null;
}
interface Target {
  fb: WebGLFramebuffer;
  tex: WebGLTexture[];
}
/** a square: middle and half size (mercator), and what it was built from */
interface Square {
  x: number;
  y: number;
  r: number;
  key: string;
  /** when it was drawn */
  at: number;
  /** where its colours were last laid out */
  laid: { x: number; y: number; r: number } | null;
}
type V3 = [number, number, number];

/** Lights the open ground, and notes the map as it then is, before radar is drawn on it. */
class GroundCapture implements CustomLayerInterface {
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  readonly id = 'scene-light-ground';
  constructor(private owner: SceneLight) {}
  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput) {
    this.owner.lightGround(gl as WebGL2RenderingContext, args);
    // (the sky is part of the map before radar, or it would pass for radar)
    this.owner.sky?.(gl, args);
    this.owner.noteGround(gl as WebGL2RenderingContext);
  }
}

export class SceneLight implements CustomLayerInterface {
  readonly id = 'scene-light';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;
  /** goes right over the sea, under the radar */
  readonly pre = new GroundCapture(this);
  /** null: off, and the buildings light themselves */
  quality: LightQuality | null = null;
  on = true;
  realSun = true;
  time = Date.now();
  /** an export: every frame waits for the average to settle (see `settled`), at full quality */
  exporting = false;
  /** the sea's surface (WaterLayer.surface) */
  water: () => WebGLTexture | undefined = () => undefined;
  /** also draw the water on Google's surface that way, for the storms' reflections */
  wantWater = false;
  private pond: Target | null = null;
  private pondOk = false;
  /** …as last drawn */
  get photoWater(): WebGLTexture | undefined {
    return this.active && this.wantWater && this.pondOk ? this.pond?.tex[0] : undefined;
  }
  /** aircraft and trains, in this frame's metres */
  boxes: (g: WebGL2RenderingContext, args: CustomRenderMethodInput, origin: [number, number], mpm: number) => Boxes | null = () => null;

  private map: MlMap | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private failed = false;
  private progs = new Map<string, Prog>();
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;
  // the squares
  private H: WebGLTexture | null = null;
  private W: WebGLTexture | null = null;
  private G: WebGLTexture[] = [];
  private S: WebGLTexture | null = null;
  private topDepth: WebGLRenderbuffer | null = null;
  private fb: WebGLFramebuffer | null = null;
  private sq: Square[] = [];
  private shadeKey = '';
  private layAt = 0;
  private dems: DemTiles | null = null;
  /** the open ground's light, from far off (see ReliefLight.ts) */
  private relief: ReliefLight | null = null;
  private boxTex: WebGLTexture | null = null;
  // the screen
  private mapTex: WebGLTexture | null = null;
  private groundTex: WebGLTexture | null = null;
  private seenTex: WebGLTexture | null = null;
  private lastTex: WebGLTexture | null = null;
  private full = [0, 0];
  private size = [0, 0];
  private groundOk = false;
  private geo: Target[] = [];
  private fresh: Target | null = null;
  private avg: Target[] = [];
  private soft: Target[] = [];
  private lit: WebGLTexture | null = null;
  private last: { P: Float64Array; cam: V3; origin: [number, number]; mpm: number } | null = null;
  private n = 0;
  private seed = 0;
  private key = '';
  private demUrl: string;
  private demMax: number;
  private ease = 1;
  private timer: { ext: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null; q: WebGLQuery | null; ms: number } | null = null;
  private builds = 0;
  private frameNo = 0;

  /** what a tracing shader elsewhere (the traffic's) needs this frame */
  private frame: { origin: [number, number]; mpm: number; sun: V3; hills: boolean; lift: number } | null = null;
  far: [number, number] = [0, 0];

  constructor(
    private buildings: BuildingLayer,
    dem: { url: string; maxzoom: number },
  ) {
    this.demUrl = dem.url;
    this.demMax = dem.maxzoom;
    buildings.deferred = () => this.active;
  }

  /** lighting the view this frame */
  get active(): boolean {
    const m = this.map;
    if (!m || !this.quality || !this.on || this.failed || !m.getLayer(this.id)) return false;
    return m.getZoom() >= (m.getTerrain() ? 7 : 13.4);
  }
  /** how far off what's on screen is (m, x; w 0: nothing there), as last traced: for the clouds, among peaks and towers */
  get distances(): WebGLTexture | null {
    return this.frame && this.buildings.photo?.on ? (this.geo[0]?.tex[0] ?? null) : null;
  }
  /** sets GLSL_STANDS up: textures on units `unit` to unit + 4, and 11 */
  stands(g: WebGL2RenderingContext, L: (n: string) => WebGLUniformLocation | null, unit: number) {
    const s = this.frame ? this.stood : null;
    // (samplers need a unit of their own kind either way)
    this.setMaterials(g, (n) => L(OURS[n] ?? n), unit, s?.mats ?? null, s?.P ?? new Float64Array(16), s?.cam ?? [0, 0, 0]);
    g.uniform1i(L('u_stands'), s ? 1 : 0);
    if (s) this.setView(g, L, s.cam, ...s.look);
    g.activeTexture(g.TEXTURE0);
  }
  private stood: { mats: Materials; P: Float64Array; cam: V3; look: [V3, V3, V3] } | null = null;
  /** the average has all the frames it needs */
  get settled(): boolean {
    if (this.quality && this.on && this.relief && !this.buildings.photo?.on && !this.relief.settled) return false;
    return !this.active || (this.n >= 16 && !this.dems?.loading);
  }
  stats() {
    return { active: this.active, n: this.n, ms: this.timer?.ms, size: this.size, ease: this.ease, builds: this.builds, dems: this.dems?.size ?? 0, relief: this.relief?.stats() };
  }

  onAdd(map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    this.map = map;
    const g = (this.gl = gl as WebGL2RenderingContext);
    this.failed = !g.getExtension('EXT_color_buffer_float') || !g.getExtension('OES_texture_float_linear') || g.getParameter(g.MAX_TEXTURE_IMAGE_UNITS) < 16;
    this.vao = g.createVertexArray();
    this.vbo = g.createBuffer();
    g.bindVertexArray(this.vao);
    g.bindBuffer(g.ARRAY_BUFFER, this.vbo);
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
    g.bindVertexArray(null);
    this.dems = new DemTiles(g, this.demUrl, this.demMax, () => map.triggerRepaint());
    this.relief = new ReliefLight(map, g, this.dems);
    map.on('sourcedata', this.onTile);
  }

  onRemove() {
    this.map?.off('sourcedata', this.onTile);
    this.free();
    const g = this.gl;
    if (g) {
      for (const p of this.progs.values()) g.deleteProgram(p.p);
      g.deleteVertexArray(this.vao);
      g.deleteBuffer(this.vbo);
    }
    this.progs.clear();
    this.vao = this.vbo = null;
    this.map = null;
    this.gl = null;
  }

  /** new imagery under the view: a few more frames to take it in */
  private onTile = (e: { tile?: unknown }) => {
    if (e.tile) this.key = '';
  };

  /** hand back everything held on the graphics card */
  private free() {
    const g = this.gl;
    if (g && (this.H || this.mapTex)) {
      for (const t of [this.H, this.W, this.S, ...this.G, this.boxTex, this.mapTex, this.groundTex, this.lastTex, this.seenTex]) g.deleteTexture(t);
      for (const t of [...this.geo, this.fresh, ...this.avg, ...this.soft, this.pond]) this.dropTarget(g, t);
      this.pond = null;
      g.deleteFramebuffer(this.fb);
      g.deleteRenderbuffer(this.topDepth);
    }
    this.H = this.W = this.S = this.boxTex = this.mapTex = this.groundTex = this.lastTex = this.seenTex = this.lit = this.fresh = null;
    this.G = [];
    this.geo = [];
    this.avg = [];
    this.soft = [];
    this.calm?.free();
    this.calm = null;
    this.dems?.free();
    this.relief?.free();
    this.fb = this.topDepth = null;
    this.sq = [];
    this.full = [0, 0];
    this.size = [0, 0];
    this.last = null;
    this.frame = null;
    this.n = 0;
    this.key = this.shadeKey = '';
  }

  private prog(name: string, vs: string, fs: string): Prog {
    let r = this.progs.get(name);
    if (!r) {
      const g = this.gl!;
      const p = compile(g, vs, fs);
      const at = new Map<string, WebGLUniformLocation | null>();
      r = {
        p,
        U: (n) => {
          if (!at.has(n)) at.set(n, g.getUniformLocation(p, n));
          return at.get(n)!;
        },
      };
      this.progs.set(name, r);
    }
    return r;
  }

  private quad(g: WebGL2RenderingContext) {
    g.bindVertexArray(this.vao);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    g.bindVertexArray(null);
  }

  private tex2(g: WebGL2RenderingContext, f: number, w: number, h: number, filter: number, levels = 1): WebGLTexture {
    const t = g.createTexture()!;
    g.bindTexture(g.TEXTURE_2D, t);
    g.texStorage2D(g.TEXTURE_2D, levels, f, w, h);
    wrap(g, g.TEXTURE_2D, filter, levels > 1);
    return t;
  }
  private target(g: WebGL2RenderingContext, w: number, h: number, formats: [number, number][]): Target {
    const tex = formats.map(([f, filter]) => this.tex2(g, f, w, h, filter));
    const fb = g.createFramebuffer()!;
    g.bindFramebuffer(g.FRAMEBUFFER, fb);
    tex.forEach((t, i) => g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0 + i, g.TEXTURE_2D, t, 0));
    g.drawBuffers(tex.map((_, i) => g.COLOR_ATTACHMENT0 + i));
    return { fb, tex };
  }
  private dropTarget(g: WebGL2RenderingContext, t: Target | null) {
    if (!t) return;
    for (const x of t.tex) g.deleteTexture(x);
    g.deleteFramebuffer(t.fb);
  }

  /** see ReliefLight */
  lift = 0;
  /** draws the sky past the map's edge */
  sky: ((gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput) => void) | null = null;

  /** the map itself, wherever its hills aren't 3D and lit with the rest */
  lightGround(g: WebGL2RenderingContext, args: CustomRenderMethodInput) {
    // (Google's cities bring their own hills)
    if (!this.map || !this.quality || !this.on || !this.relief || this.buildings.photo?.on) {
      if (!this.quality || !this.on) this.free();
      return;
    }
    this.dems?.tidy();
    this.relief.lift = this.lift;
    this.relief.exporting = this.exporting;
    this.relief.shown = !(this.active && this.map.getTerrain());
    this.relief.render(g, args, this.realSun ? this.time : null);
  }

  /** the map before radar */
  noteGround(g: WebGL2RenderingContext) {
    this.groundOk = false;
    if (!this.active) return;
    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    this.ensureFull(g, vp[2], vp[3]);
    copyScreen(g, this.groundTex!, vp);
    this.groundOk = true;
  }

  private ensureFull(g: WebGL2RenderingContext, w: number, h: number) {
    if (this.mapTex && this.full[0] === w && this.full[1] === h) return;
    for (const t of [this.mapTex, this.groundTex, this.lastTex, this.seenTex]) g.deleteTexture(t);
    g.activeTexture(g.TEXTURE0);
    this.mapTex = this.tex2(g, g.RGBA8, w, h, g.NEAREST);
    this.groundTex = this.tex2(g, g.RGBA8, w, h, g.LINEAR, Math.floor(Math.log2(Math.max(w, h))) + 1);
    this.lastTex = this.tex2(g, g.RGBA8, w, h, g.LINEAR);
    this.seenTex = null;
    this.full = [w, h];
    this.last = null;
  }

  private ensureSize(g: WebGL2RenderingContext, w: number, h: number) {
    if (this.geo.length && this.size[0] === w && this.size[1] === h) return;
    for (const t of [...this.geo, this.fresh, ...this.avg, ...this.soft, this.pond]) this.dropTarget(g, t);
    this.pond = null;
    g.activeTexture(g.TEXTURE0);
    const L: [number, number] = [g.RGBA16F, g.LINEAR];
    this.geo = [0, 1].map(() => this.target(g, w, h, [[g.RGBA32F, g.NEAREST]]));
    this.fresh = this.target(g, w, h, [L, L]);
    this.avg = [0, 1].map(() => this.target(g, w, h, [L, L, [g.R16F, g.NEAREST]]));
    this.soft = [0, 1].map(() => this.target(g, w, h, [L]));
    this.size = [w, h];
    this.last = null;
    this.n = 0;
  }

  // ---- the squares

  private ensureSquares(g: WebGL2RenderingContext) {
    if (this.H) return;
    const arr = (f: number, n: number, levels: number, layers: number = SQ) => {
      const t = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D_ARRAY, t);
      g.texStorage3D(g.TEXTURE_2D_ARRAY, levels, f, n, n, layers);
      wrap(g, g.TEXTURE_2D_ARRAY, g.NEAREST, levels > 1);
      return t;
    };
    g.activeTexture(g.TEXTURE0);
    this.H = arr(g.RG32F, N, LEVELS);
    this.W = arr(g.RGBA8, N, 1, SQ * 2);
    this.G = [arr(g.RGBA8, N, 1), arr(g.RGBA8, N, 1)];
    this.S = arr(g.RG32F, SHADE_N, 1);
    g.bindTexture(g.TEXTURE_2D_ARRAY, null);
    this.boxTex = this.tex2(g, g.RGBA32F, 4, MAX_BOXES, g.NEAREST);
    this.topDepth = g.createRenderbuffer();
    g.bindRenderbuffer(g.RENDERBUFFER, this.topDepth);
    g.renderbufferStorage(g.RENDERBUFFER, g.DEPTH_COMPONENT24, N, N);
    g.bindRenderbuffer(g.RENDERBUFFER, null);
    this.fb = g.createFramebuffer();
    this.sq = Array.from({ length: SQ }, () => ({ x: 0, y: 0, r: 0, key: '', at: 0, laid: null }));
  }

  /**
   * Put the squares round the view, and redraw those that moved or changed; true if any did.
   * One a frame, or they'd be felt: the rest do as they are till their turn comes.
   */
  private updateSquares(g: WebGL2RenderingContext, map: MlMap, origin: [number, number], mpm: number, sun: V3, hills: boolean, exag: number): boolean {
    const zoom = map.getZoom();
    const r0 = Math.max(256, 512 * 2 ** Math.round(15.4 - zoom)) * mpm;
    let changed = false;
    const loading = this.dems!.loading;
    const photo = this.buildings.photo?.on ? this.buildings.photo : null, now = performance.now();
    let due = -1, score = 0, put = { x: 0, y: 0, r: 0, what: '' };
    for (let i = 0; i < SQ; i++) {
      const s = this.sq[i], r = i < 4 ? r0 * 4 ** i : Math.max(r0 * 64, Math.min(r0 * 256, 200000 * mpm)), snap = r / 4;
      const x = Math.round(origin[0] / snap) * snap, y = Math.round(origin[1] / snap) * snap;
      const grow = Math.round(Math.max(0, Math.min(1, zoom - 13.5)) * 20);
      // (tiles still arriving: not a rebuild for every one)
      // (r changes a hair with latitude as the view moves: the square keeps the one it was built with)
      const moved = Math.abs(s.r / r - 1) > 0.02 || Math.abs(s.x - x) > snap * 0.51 || Math.abs(s.y - y) > snap * 0.51;
      const to = moved ? { x, y, r } : { x: s.x, y: s.y, r: s.r }, m = to.r / mpm / N;
      // (Google's cities: whatever stands in the square, in sight or not, as fine as its cells)
      const stands = photo ? `${photo.cover(i, to.x, to.y, to.r, Math.max(8, Math.min(300, m * 5)))},${i < 2 && this.buildings.plants?.on ? this.buildings.plants.version : -1},${i < 4 ? photo.lights.glow : 0}` : this.buildings.standing;
      const what = `${stands},${grow},${hills ? `${exag},${this.dems!.version}` : ''}`;
      if (!moved && s.key === what) continue;
      const all = !s.key || this.exporting, wait = (loading ? 900 : 450) * (1 + i * 0.7);
      const k = all ? 1e9 : moved ? 1e6 - i : now - s.at - wait;
      if (all) this.place(g, i, { ...to, what }, origin, mpm, hills, exag);
      else {
        map.triggerRepaint();
        if (k > score) (due = i), (score = k), (put = { ...to, what });
      }
      changed ||= all;
    }
    if (due >= 0 && !changed) {
      this.place(g, due, put, origin, mpm, hills, exag);
      changed = true;
    }
    const key = sun.map((v) => v.toFixed(3)).join();
    if (changed || key !== this.shadeKey) {
      this.shadeKey = key;
      if (sun[2] > 0) this.drawShade(g, origin, mpm, sun, hills);
      changed = true;
    }
    return changed;
  }

  private place(g: WebGL2RenderingContext, i: number, to: { x: number; y: number; r: number; what: string }, origin: [number, number], mpm: number, hills: boolean, exag: number) {
    const s = this.sq[i];
    Object.assign(s, { x: to.x, y: to.y, r: to.r, key: to.what, at: performance.now() });
    this.drawSquare(g, i, s, origin, mpm, hills, exag);
    this.builds++;
  }

  private layer(g: WebGL2RenderingContext, tex: WebGLTexture, i: number, level = 0) {
    g.bindFramebuffer(g.FRAMEBUFFER, this.fb);
    g.framebufferTextureLayer(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, tex, level, i);
    g.framebufferTextureLayer(g.FRAMEBUFFER, g.COLOR_ATTACHMENT1, null, 0, 0);
    g.framebufferTextureLayer(g.FRAMEBUFFER, g.COLOR_ATTACHMENT2, null, 0, 0);
    g.framebufferRenderbuffer(g.FRAMEBUFFER, g.DEPTH_ATTACHMENT, g.RENDERBUFFER, null);
    g.drawBuffers([g.COLOR_ATTACHMENT0]);
  }

  private drawSquare(g: WebGL2RenderingContext, i: number, s: Square, origin: [number, number], mpm: number, hills: boolean, exag: number) {
    this.layer(g, this.H!, i);
    g.framebufferTextureLayer(g.FRAMEBUFFER, g.COLOR_ATTACHMENT1, this.W, 0, i);
    g.framebufferTextureLayer(g.FRAMEBUFFER, g.COLOR_ATTACHMENT2, this.W, 0, i + SQ);
    g.framebufferRenderbuffer(g.FRAMEBUFFER, g.DEPTH_ATTACHMENT, g.RENDERBUFFER, this.topDepth);
    const some = [g.COLOR_ATTACHMENT0, g.COLOR_ATTACHMENT1], all = [...some, g.COLOR_ATTACHMENT2];
    g.drawBuffers(all);
    g.viewport(0, 0, N, N);
    g.depthMask(true);
    g.clearBufferfv(g.COLOR, 2, [0, 0, 0, 0]);
    g.drawBuffers(some);
    g.clearBufferfv(g.COLOR, 0, [0, 0, 0, 0]);
    g.clearBufferfv(g.COLOR, 1, [0, 0, 0, 0]);
    g.clearBufferfv(g.DEPTH, 0, [1]);
    if (hills) {
      const { p, U } = this.prog('dem', DEM_VS, DEM_FS);
      g.useProgram(p);
      g.activeTexture(g.TEXTURE0);
      g.uniform1i(U('u_tile'), 0);
      g.uniform1f(U('u_exag'), exag);
      g.uniform1f(U('u_low'), -1e4);
      for (const t of this.dems!.under(s)) {
        // (north is up in the squares, and the tiles' first row is their north edge)
        g.uniform4f(U('u_rect'), (t.x - s.x) / s.r, (s.y - t.y) / s.r, t.w / s.r, -t.w / s.r);
        g.bindTexture(g.TEXTURE_2D, t.d.tex);
        this.quad(g);
      }
      g.bindTexture(g.TEXTURE_2D, null);
    }
    // the buildings, the highest winning
    g.enable(g.DEPTH_TEST);
    g.depthFunc(g.LEQUAL);
    const dr = g.getParameter(g.DEPTH_RANGE) as Float32Array;
    g.depthRange(0, 1);
    const H = 12000 * mpm;
    const m = [1 / s.r, 0, 0, 0, 0, -1 / s.r, 0, 0, 0, 0, -1 / H, 0, (origin[0] - s.x) / s.r, (s.y - origin[1]) / s.r, 0, 1];
    const size = i === 0 ? 2 : i === 1 ? 1 : 0, photo = !!this.buildings.photo?.on;
    // (what shines there too: the hills and leaves don't)
    g.drawBuffers(all);
    this.buildings.drawTop(g, m, origin, mpm, size);
    if (photo) this.buildings.photo!.drawTop(g, m, origin, mpm, i, -DEEP);
    // (in the widest a tree's a speck, and there would be a million; on Google's surface, whose
    // woods stand there already, sooner)
    g.drawBuffers(some);
    if (i < (photo ? 2 : 3)) this.buildings.plants?.drawTop(g, m, origin, size, (s.r * 2) / mpm / N, this.map!.getZoom(), exag, -DEEP);
    g.depthRange(dr[0], dr[1]);
    g.disable(g.DEPTH_TEST);
    g.depthMask(false);
    // the coarser copies
    const up = this.prog('up', QUAD, UP_FS);
    g.useProgram(up.p);
    g.uniform1i(up.U('u_H'), 0);
    g.uniform1i(up.U('u_layer'), i);
    g.activeTexture(g.TEXTURE0);
    for (let l = 1; l < LEVELS; l++) {
      this.layer(g, this.H!, i, l);
      g.bindTexture(g.TEXTURE_2D_ARRAY, this.H);
      g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_BASE_LEVEL, l - 1);
      g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_MAX_LEVEL, l - 1);
      g.viewport(0, 0, N >> l, N >> l);
      this.quad(g);
    }
    g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_BASE_LEVEL, 0);
    g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_MAX_LEVEL, LEVELS - 1);
    g.bindTexture(g.TEXTURE_2D_ARRAY, null);
  }

  private drawShade(g: WebGL2RenderingContext, origin: [number, number], mpm: number, sun: V3, hills: boolean) {
    const { p, U } = this.prog('shade', QUAD, SHADE_FS);
    g.useProgram(p);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D_ARRAY, this.H);
    g.uniform1i(U('u_H'), 0);
    this.setSquares(g, U, origin, mpm);
    g.uniform3f(U('u_sun'), ...sun);
    g.uniform1i(U('u_hills'), hills ? 1 : 0);
    g.viewport(0, 0, SHADE_N, SHADE_N);
    for (let i = 0; i < SQ; i++) {
      this.layer(g, this.S!, i);
      g.uniform1i(U('u_layer'), i);
      this.quad(g);
    }
    g.bindTexture(g.TEXTURE_2D_ARRAY, null);
  }

  /** the map's colours into one of the squares (each frame another one) */
  private layGround(g: WebGL2RenderingContext, i: number, P: Float64Array, origin: [number, number], mpm: number, hills: boolean) {
    const s = this.sq[i];
    const { p, U } = this.prog('lay', QUAD, LAY_FS);
    const rel = (q: { x: number; y: number; r: number }): V3 => [(q.x - origin[0]) / mpm, (origin[1] - q.y) / mpm, q.r / mpm];
    this.layer(g, this.G[1], i);
    g.viewport(0, 0, N, N);
    g.useProgram(p);
    bind(g, 0, g.TEXTURE_2D, this.groundOk ? this.groundTex : this.mapTex, U('u_map'));
    bind(g, 1, g.TEXTURE_2D_ARRAY, this.H, U('u_H'));
    bind(g, 2, g.TEXTURE_2D_ARRAY, this.G[0], U('u_old'));
    g.uniform1i(U('u_layer'), i);
    g.uniform4f(U('u_here'), ...rel(s), 1);
    if (s.laid) g.uniform4f(U('u_was'), ...rel(s.laid), 1);
    else g.uniform4f(U('u_was'), 0, 0, 1, 0);
    g.uniformMatrix4fv(U('u_P'), false, new Float32Array(P));
    // (each square's cells take in as many pixels as they cover near the view's centre)
    const c = [P[12], P[13], P[15]], e = [P[12] + P[0], P[13] + P[1], P[15] + P[3]];
    const px = Math.hypot(e[0] / e[2] - c[0] / c[2], ((e[1] / e[2] - c[1] / c[2]) * this.full[1]) / this.full[0]) * 0.5 * this.full[0];
    g.uniform1f(U('u_lod'), this.groundOk ? Math.max(0, Math.log2(Math.max(1e-3, (px * s.r * 2) / mpm / N))) : 0);
    g.uniform1i(U('u_hills'), hills ? 1 : 0);
    this.quad(g);
    s.laid = { x: s.x, y: s.y, r: s.r };
    // back into the copy that's read
    g.bindFramebuffer(g.READ_FRAMEBUFFER, this.fb);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D_ARRAY, this.G[0]);
    g.copyTexSubImage3D(g.TEXTURE_2D_ARRAY, 0, 0, 0, i, 0, 0, N, N);
    g.bindTexture(g.TEXTURE_2D_ARRAY, null);
  }

  private setSquares(g: WebGL2RenderingContext, U: Prog['U'], origin: [number, number], mpm: number) {
    const v = new Float32Array(SQ * 4);
    this.sq.forEach((s, i) => v.set([(s.x - origin[0]) / mpm, (origin[1] - s.y) / mpm, s.r / mpm, 0], i * 4));
    g.uniform4fv(U('u_sq[0]'), v);
  }

  /** everything TRACE reads, from texture unit `unit` on (it takes five) */
  private setTrace(g: WebGL2RenderingContext, U: Prog['U'], unit: number, boxes: number) {
    const f = this.frame!;
    bind(g, unit, g.TEXTURE_2D_ARRAY, this.H, U('u_H'));
    bind(g, unit + 1, g.TEXTURE_2D_ARRAY, this.W, U('u_W'));
    bind(g, unit + 2, g.TEXTURE_2D_ARRAY, this.G[0], U('u_G'));
    bind(g, unit + 3, g.TEXTURE_2D_ARRAY, this.S, U('u_S'));
    bind(g, unit + 4, g.TEXTURE_2D, this.boxTex, U('u_box'));
    this.setSquares(g, U, f.origin, f.mpm);
    g.uniform1i(U('u_hills'), f.hills ? 1 : 0);
    g.uniform3f(U('u_sun'), ...f.sun);
    g.uniform1i(U('u_boxes'), boxes);
    this.setOpen(g, U);
  }
  private open: V3 = [0, 0, 0];
  private mean: V3 = [0.2, 0.2, 0.2];
  private setOpen(g: WebGL2RenderingContext, U: Prog['U']) {
    const s = this.frame!.sun;
    g.uniform3f(U('u_open'), ...this.open);
    g.uniform3f(U('u_mean'), ...this.mean);
    g.uniform1f(U('u_sunUp'), Math.max(0, s[2]));
    g.uniform1f(U('u_lift'), this.frame!.lift);
  }

  /**
   * For the traffic's own shader (GLSL_TRAFFIC_LIGHT): the scene to trace through, if this
   * frame was lit. Takes texture units `unit` to unit + 4; `vehicles`: test them too.
   */
  bindFor(g: WebGL2RenderingContext, U: Prog['U'], unit: number, vehicles: boolean): boolean {
    if (!this.frame) return false;
    this.setTrace(g, U, unit, vehicles ? this.boxN : 0);
    return true;
  }
  unbind(g: WebGL2RenderingContext, unit: number) {
    for (let i = unit; i < unit + 5; i++) {
      g.activeTexture(g.TEXTURE0 + i);
      g.bindTexture(g.TEXTURE_2D, null);
      g.bindTexture(g.TEXTURE_2D_ARRAY, null);
    }
    g.activeTexture(g.TEXTURE0);
  }
  /** this frame was lit */
  get lights(): boolean {
    return !!this.frame;
  }
  get boxCount(): number {
    return this.boxN;
  }
  private boxN = 0;

  // ---- each frame

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput) {
    const g = gl as WebGL2RenderingContext;
    const map = this.map;
    const mats = this.buildings.materials;
    this.buildings.materials = null;
    this.frame = null;
    if (!map) return;
    const gv = globeView(args);
    if (!this.active || gv.t > 0) {
      if (!this.quality || !this.on) this.free();
      return;
    }
    const prevFb = g.getParameter(g.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    try {
      this.draw(g, map, args, gv.flat, mats, prevFb, vp);
    } catch (e) {
      // never take the map down with it: the buildings go back to lighting themselves
      console.error('traced light failed', e);
      this.failed = true;
      this.free();
      map.triggerRepaint();
    }
    g.bindFramebuffer(g.FRAMEBUFFER, prevFb);
    g.viewport(vp[0], vp[1], vp[2], vp[3]);
    for (let i = 15; i >= 0; i--) {
      g.activeTexture(g.TEXTURE0 + i);
      g.bindTexture(g.TEXTURE_2D, null);
      g.bindTexture(g.TEXTURE_2D_ARRAY, null);
    }
    g.enable(g.BLEND);
    g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
    g.depthMask(false);
  }

  private draw(g: WebGL2RenderingContext, map: MlMap, args: CustomRenderMethodInput, flat: ArrayLike<number>, mats: Materials | null, screen: WebGLFramebuffer | null, vp: Int32Array) {
    const Q = this.quality!;
    const c = map.getCenter();
    const la = (c.lat * Math.PI) / 180;
    const origin: [number, number] = [(c.lng + 180) / 360, 0.5 - Math.log(Math.tan(Math.PI / 4 + la / 2)) / (2 * Math.PI)];
    const mpm = 1 / (EARTH * Math.cos(la));
    // metres → clip, its inverse, the camera, and each corner's direction
    const photo = this.buildings.photo?.on ? this.buildings.photo : null, lift = photo ? photo.ground + DEEP : 0;
    const P = mul(flat, [mpm, 0, 0, 0, 0, -mpm, 0, 0, 0, 0, mpm, 0, origin[0], origin[1], -lift * mpm, 1]);
    this.far = photo ? squeeze(mul(flat, [mpm, 0, 0, 0, 0, -mpm, 0, 0, 0, 0, mpm, 0, origin[0], origin[1], 0, 1])) : [0, 0];
    const inv = invert(P);
    if (!inv) return;
    const cam = [inv[8] / inv[11], inv[9] / inv[11], inv[10] / inv[11]] as V3;
    const far = (x: number, y: number): V3 => {
      const w = inv[3] * x + inv[7] * y + inv[11] + inv[15];
      return [0, 1, 2].map((k) => (inv[k] * x + inv[k + 4] * y + inv[k + 8] + inv[k + 12]) / w - cam[k]) as V3;
    };
    const d0 = far(0, 0), e1 = far(1, 0), e2 = far(0, 1);
    const terr = map.getTerrain(), hills = !!terr, exag = terr?.exaggeration ?? 1;
    const sun = this.realSun ? (sunLocal(sunEcef(this.time), c.lat, c.lng) as V3) : ([0.35, 0.3, 0.8876] as V3);
    this.frame = { origin, mpm, sun, hills, lift };
    this.frameNo++;

    for (const cap of [g.BLEND, g.STENCIL_TEST, g.CULL_FACE, g.SCISSOR_TEST, g.DEPTH_TEST]) g.disable(cap);
    g.colorMask(true, true, true, true);
    g.depthMask(false);
    this.ensureFull(g, vp[2], vp[3]);
    copyScreen(g, this.mapTex!, vp);
    if (hills && mats) this.findSeen(g, mats, vp);
    this.hide = hills && !!mats;
    this.ensureSquares(g);

    const rebuilt = this.updateSquares(g, map, origin, mpm, sun, hills, exag);
    const bx = this.boxes(g, args, origin, mpm);
    this.boxN = bx ? Math.min(bx.n, MAX_BOXES) : 0;
    if (this.boxN) {
      if (lift) for (let i = 0; i < this.boxN * 16; i += 4) if (i % 16 < 12) bx!.data[i + 3] -= bx!.data[i + 2] * lift;
      g.activeTexture(g.TEXTURE0);
      g.bindTexture(g.TEXTURE_2D, this.boxTex);
      g.texSubImage2D(g.TEXTURE_2D, 0, 0, 0, 4, this.boxN, g.RGBA, g.FLOAT, bx!.data.subarray(0, this.boxN * 16));
    }
    this.pace(g);
    const scale = this.exporting ? 0.75 : Math.max(Q.min, Q.scale * this.ease);
    const w = Math.max(16, Math.round(vp[2] * scale)), h = Math.max(16, Math.round(vp[3] * scale));
    this.ensureSize(g, w, h);
    const water = this.water();

    // Nothing moved and the average has settled: it's as good as it gets, keep it.
    const key = `${Array.from(P, (v) => v.toPrecision(9)).join()}|${sun.map((v) => v.toFixed(3)).join()}|${Q.rays}`;
    if (rebuilt || key !== this.key) this.n = Math.min(this.n, 8);
    this.key = key;
    const most = this.boxN ? 24 : 64;
    if (this.n < most || this.boxN || !this.lit) {
      this.measure(sun);
      // (there's no flat ground under Google's cities)
      if (!photo) {
        if (this.groundOk) {
          g.activeTexture(g.TEXTURE0);
          g.bindTexture(g.TEXTURE_2D, this.groundTex);
          g.generateMipmap(g.TEXTURE_2D);
        }
        this.layGround(g, this.layAt++ % SQ, P, origin, mpm, hills);
      }
      const t = this.timer;
      const timed = t?.ext && !t.q;
      if (timed) g.beginQuery(t.ext!.TIME_ELAPSED_EXT, (t.q = g.createQuery()));
      this.trace(g, Q, mats, water, P, cam, d0, e1, e2, w, h, most);
      if (timed) g.endQuery(t.ext!.TIME_ELAPSED_EXT);
      this.last = { P, cam, origin, mpm };
      this.n++;
      if (this.n < most) map.triggerRepaint();
    }

    this.stood = mats && { mats, P, cam, look: [d0, e1, e2] };
    this.pondOk = !!(photo && mats && this.wantWater);
    if (this.pondOk) {
      g.activeTexture(g.TEXTURE0);
      this.pond ??= this.target(g, w, h, [[g.RGBA16F, g.LINEAR]]);
      const { p, U } = this.prog('surf', QUAD, SURF_FS);
      g.bindFramebuffer(g.FRAMEBUFFER, this.pond.fb);
      g.viewport(0, 0, w, h);
      g.useProgram(p);
      this.setView(g, U, cam, d0, e1, e2);
      this.setMaterials(g, U, 0, mats, P, cam);
      this.quad(g);
    }

    // the picture
    g.bindFramebuffer(g.FRAMEBUFFER, screen);
    g.viewport(vp[0], vp[1], vp[2], vp[3]);
    const { p, U } = this.prog('lit', QUAD, LIT_FS);
    g.useProgram(p);
    this.setView(g, U, cam, d0, e1, e2);
    this.setMaterials(g, U, 0, mats, P, cam);
    bind(g, 5, g.TEXTURE_2D, this.mapTex, U('u_map'));
    bind(g, 6, g.TEXTURE_2D, this.groundTex, U('u_ground'));
    g.uniform1i(U('u_hasGround'), this.groundOk ? 1 : 0);
    bind(g, 7, g.TEXTURE_2D, this.geo[0].tex[0], U('u_geo'));
    bind(g, 8, g.TEXTURE_2D, this.lit, U('u_light'));
    bind(g, 9, g.TEXTURE_2D, this.avg[0].tex[1], U('u_mirror'));
    bind(g, 10, g.TEXTURE_2D, water ?? null, U('u_water'));
    g.uniform1i(U('u_hasWater'), water ? 1 : 0);
    g.uniformMatrix4fv(U('u_P'), false, new Float32Array(P));
    g.uniform3f(U('u_sun'), ...sun);
    g.uniform3f(U('u_haze'), ...haze(sun));
    g.uniform1f(U('u_high'), cam[2] - lift);
    g.uniform1f(U('u_edge'), this.buildings.photo?.on ? -9 : map.getTerrain() ? 9 : mapEdge(map));
    this.setOpen(g, U);
    this.quad(g);
    // …which the next frame's rays look at
    copyScreen(g, this.lastTex!, vp);
    // buildings and plants, averaged over frames
    if (mats && this.buildings.temporal) {
      this.calm ??= new Temporal(g, () => this.quad(g));
      const steady = Array.from(mul(flat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, origin[0], origin[1], 0, 1]));
      const t = this.calm.resolve(this.lastTex!, mats.depth, mats.range, steady, invert, origin, vp[2], vp[3], true);
      g.bindFramebuffer(g.FRAMEBUFFER, screen);
      g.viewport(vp[0], vp[1], vp[2], vp[3]);
      this.calm.put(t);
      if (this.calm.busy) map.triggerRepaint();
    }
    this.groundOk = false;
  }

  private calm: Temporal | null = null;
  private hide = false;
  /** which building pixels no hill hides. Uses the screen (its picture is kept in mapTex, and drawn over whole later). */
  private findSeen(g: WebGL2RenderingContext, m: Materials, vp: Int32Array) {
    g.activeTexture(g.TEXTURE0);
    this.seenTex ??= this.tex2(g, g.RGBA8, vp[2], vp[3], g.NEAREST);
    const { p, U } = this.prog('seen', QUAD, SEEN_FS);
    g.useProgram(p);
    bind(g, 0, g.TEXTURE_2D, m.tex[0], U('u_emit'));
    bind(g, 1, g.TEXTURE_2D, m.depth, U('u_dep'));
    g.clearBufferfv(g.COLOR, 0, [0, 0, 0, 0]);
    g.enable(g.DEPTH_TEST);
    g.depthFunc(g.LEQUAL);
    this.quad(g);
    g.disable(g.DEPTH_TEST);
    copyScreen(g, this.seenTex, vp);
  }

  private setView(g: WebGL2RenderingContext, U: Prog['U'], cam: V3, d0: V3, e1: V3, e2: V3) {
    g.uniform3f(U('u_cam'), ...cam);
    g.uniform3f(U('u_d0'), ...d0);
    g.uniform3f(U('u_dx'), e1[0] - d0[0], e1[1] - d0[1], e1[2] - d0[2]);
    g.uniform3f(U('u_dy'), e2[0] - d0[0], e2[1] - d0[1], e2[2] - d0[2]);
  }

  /** the buildings' materials, from texture unit `unit` on (five) */
  private setMaterials(g: WebGL2RenderingContext, U: Prog['U'], unit: number, m: Materials | null, P: Float64Array, cam: V3) {
    g.uniform1i(U('u_mats'), m ? 1 : 0);
    ['u_emit', 'u_sunl', 'u_alb', 'u_nrm'].forEach((n, i) => bind(g, unit + i, g.TEXTURE_2D, m?.tex[i] ?? null, U(n)));
    bind(g, unit + 4, g.TEXTURE_2D, m?.depth ?? null, U('u_dep'));
    bind(g, 11, g.TEXTURE_2D, this.hide ? this.seenTex : null, U('u_seen'));
    g.uniform1i(U('u_hide'), this.hide ? 1 : 0);
    g.uniform4f(U('u_zr'), P[2], P[6], P[10], P[2] * cam[0] + P[6] * cam[1] + P[10] * cam[2] + P[14]);
    g.uniform3f(U('u_wr'), P[3], P[7], P[11]);
    g.uniform2f(U('u_range'), m?.range[0] ?? 0, m?.range[1] ?? 1);
    g.uniform2f(U('u_far'), this.far[0], this.far[1]);
  }

  private trace(g: WebGL2RenderingContext, Q: LightQuality, mats: Materials | null, water: WebGLTexture | undefined, P: Float64Array, cam: V3, d0: V3, e1: V3, e2: V3, w: number, h: number, most: number) {
    const f = this.frame!, was = this.last;
    // last frame's view, from this frame's metres
    let lastP = P, lastCam = cam;
    if (was) {
      const k = f.mpm / was.mpm, dx = (f.origin[0] - was.origin[0]) / was.mpm, dy = (was.origin[1] - f.origin[1]) / was.mpm;
      lastP = mul(was.P, [k, 0, 0, 0, 0, k, 0, 0, 0, 0, k, 0, dx, dy, 0, 1]);
      lastCam = [was.cam[0] / k - dx / k, was.cam[1] / k - dy / k, was.cam[2] / k];
    }
    const setLast = (U: Prog['U']) => {
      g.uniformMatrix4fv(U('u_lastP'), false, new Float32Array(lastP));
      g.uniform3f(U('u_lastCam'), ...lastCam);
      g.uniform1i(U('u_hasLast'), was ? 1 : 0);
    };
    g.viewport(0, 0, w, h);
    this.geo.reverse();
    {
      const { p, U } = this.prog('geo', QUAD, GEO_FS);
      g.bindFramebuffer(g.FRAMEBUFFER, this.geo[0].fb);
      g.useProgram(p);
      this.setView(g, U, cam, d0, e1, e2);
      this.setMaterials(g, U, 0, mats, P, cam);
      this.setTrace(g, U, 5, 0);
      this.quad(g);
    }
    {
      const { p, U } = this.prog('rays', QUAD, RAYS_FS);
      g.bindFramebuffer(g.FRAMEBUFFER, this.fresh!.fb);
      g.useProgram(p);
      this.setView(g, U, cam, d0, e1, e2);
      this.setTrace(g, U, 0, this.boxN);
      bind(g, 5, g.TEXTURE_2D, this.geo[0].tex[0], U('u_geo'));
      bind(g, 6, g.TEXTURE_2D, this.geo[1].tex[0], U('u_lastGeo'));
      bind(g, 7, g.TEXTURE_2D, this.lastTex, U('u_last'));
      bind(g, 8, g.TEXTURE_2D, mats?.tex[1] ?? null, U('u_sunl'));
      bind(g, 9, g.TEXTURE_2D, water ?? null, U('u_water'));
      g.uniform1i(U('u_hasWater'), water ? 1 : 0);
      setLast(U);
      g.uniformMatrix4fv(U('u_P'), false, new Float32Array(P));
      g.uniform1f(U('u_seed'), this.seed++ % 4096);
      g.uniform1i(U('u_rays'), Q.rays);
      this.quad(g);
    }
    {
      const { p, U } = this.prog('mix', QUAD, MIX_FS);
      g.bindFramebuffer(g.FRAMEBUFFER, this.avg[1].fb);
      g.useProgram(p);
      this.setView(g, U, cam, d0, e1, e2);
      bind(g, 0, g.TEXTURE_2D, this.geo[0].tex[0], U('u_geo'));
      bind(g, 1, g.TEXTURE_2D, this.fresh!.tex[0], U('u_newL'));
      bind(g, 2, g.TEXTURE_2D, this.fresh!.tex[1], U('u_newM'));
      bind(g, 3, g.TEXTURE_2D, this.avg[0].tex[0], U('u_oldL'));
      bind(g, 4, g.TEXTURE_2D, this.avg[0].tex[1], U('u_oldM'));
      bind(g, 5, g.TEXTURE_2D, this.geo[1].tex[0], U('u_lastGeo'));
      bind(g, 6, g.TEXTURE_2D, this.avg[0].tex[2], U('u_oldN'));
      setLast(U);
      g.uniform1f(U('u_most'), most);
      this.quad(g);
      this.avg.reverse();
    }
    let light = this.avg[0].tex[0];
    {
      const { p, U } = this.prog('smooth', QUAD, SMOOTH_FS);
      g.useProgram(p);
      this.setView(g, U, cam, d0, e1, e2);
      bind(g, 0, g.TEXTURE_2D, this.geo[0].tex[0], U('u_geo'));
      bind(g, 2, g.TEXTURE_2D, this.avg[0].tex[2], U('u_count'));
      for (let i = 0; i < Q.smooth; i++) {
        const to = this.soft[i & 1];
        g.bindFramebuffer(g.FRAMEBUFFER, to.fb);
        bind(g, 1, g.TEXTURE_2D, light, U('u_light'));
        g.uniform1i(U('u_step'), 1 << i);
        this.quad(g);
        light = to.tex[0];
      }
    }
    this.lit = light;
  }

  /** the light on open ground, worked out here as pbrIrr does it, and the ground's usual colour */
  private measure(s: V3) {
    this.open = openLight(s);
    const day = Math.max(0, Math.min(1, (s[2] + 0.1) / 0.2)), v = 0.04 + 0.22 * day;
    this.mean = [v, v, v * 0.95];
  }

  /** hold the tracing to its share of the graphics card's time */
  private pace(g: WebGL2RenderingContext) {
    const t = (this.timer ??= { ext: g.getExtension('EXT_disjoint_timer_query_webgl2'), q: null, ms: 0 });
    if (!t.ext || !t.q || !g.getQueryParameter(t.q, g.QUERY_RESULT_AVAILABLE)) return;
    const ms = g.getQueryParameter(t.q, g.QUERY_RESULT) / 1e6;
    g.deleteQuery(t.q);
    t.q = null;
    if (g.getParameter(t.ext.GPU_DISJOINT_EXT) || this.exporting) return;
    t.ms = t.ms ? t.ms * 0.85 + ms * 0.15 : ms;
    const at = this.ease, want = Math.max(this.quality!.min / this.quality!.scale, Math.min(1, at * Math.sqrt(this.quality!.budget / Math.max(t.ms, 0.1))));
    // (in steps: each change of size starts the average over)
    if (want < at * 0.88 || (want > at * 1.25 && at < 1) || (want === 1 && at < 1 && t.ms < this.quality!.budget * 0.6)) {
      this.ease = Math.max(this.quality!.min / this.quality!.scale, Math.round(want * 10) / 10);
      t.ms = 0;
    }
  }
}

/** For the traffic's shader: sun, light from all round and reflections, traced from the surface itself. */
export const GLSL_TRAFFIC_LIGHT = `
${TRACE}
vec3 tracedShade(Material m, vec3 n, vec3 v, vec3 s, vec3 p) {
  p.z += u_lift;
  if (squareAt(p.xy) > ${SQ - 1}) return pbrShade(m, n, v, s);
  vec3 o = p + n * 0.25 + vec3(0.0, 0.0, 0.1);
  vec3 up = pbrIrr(vec3(0.0, 0.0, 1.0), s), down = pbrIrr(vec3(0.0, 0.0, -1.0), s), irr = vec3(0.0);
  float sun = s.z > 0.0 && dot(n, s) > 0.0 ? sunFar(o, s) : 0.0;
  vec3 a = normalize(abs(n.z) < 0.9 ? cross(n, vec3(0.0, 0.0, 1.0)) : cross(n, vec3(1.0, 0.0, 0.0))), b = cross(n, a);
  // (five steady directions: with no average over time, random ones would crawl)
  for (int i = 0; i < 5; i++) {
    float ph = float(i) * 1.5707963 + 0.6, k = i == 4 ? 0.0 : 0.8;
    vec3 d = normalize((a * cos(ph) + b * sin(ph)) * k + n * (i == 4 ? 1.0 : 0.6));
    Hit h = trace(o, d, 1500.0, 40, true);
    irr += h.kind == 0 ? (d.z > 0.0 ? up : down) : lightFrom(h, o, d, false);
  }
  irr /= 5.0;
  vec3 r = reflect(-v, n), env = irr;
  if (m.rough < 0.6) {
    // (satin paint and brushed steel: what they mirror runs together, up and down most of
    // all, as the horizon does on a car door)
    float w = m.rough * m.rough * 2.4, dither = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    int N = w < 0.02 ? 1 : 5;
    env = vec3(0.0);
    float ws = 0.0;
    for (int i = 0; i < N; i++) {
      float k = N == 1 ? 0.0 : (float(i) + dither) / float(N) * 2.0 - 1.0, q = 1.0 - 0.75 * abs(k);
      vec3 d = normalize(r + vec3(0.0, 0.0, k * w));
      Hit h = trace(o, d, 3000.0, 48, true);
      env += (h.kind == 0 ? pbrEnv(d, s) : min(lightFrom(h, o, d, N == 1), vec3(4.0))) * q;
      ws += q;
    }
    env /= ws;
  }
  return pbrSunlit(m, n, v, s) * sun + pbrAround(m, n, v, irr, env) + m.emit;
}`;

/** the horizon's colour, as BuildingLayer hazes with it */
function haze(s: V3): V3 {
  const sm = (a: number, b: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const day = sm(-0.12, 0.08, s[2]), tw = 1 - sm(0, 0.16, Math.abs(s[2] + 0.03));
  return [0, 1, 2].map((i) => {
    const v = [0.03, 0.04, 0.06][i] + ([0.66, 0.76, 0.86][i] - [0.03, 0.04, 0.06][i]) * day;
    return (v + ([1, 0.52, 0.24][i] - v) * tw * 0.4) ** 2.2 * 0.8;
  }) as V3;
}

function copyScreen(g: WebGL2RenderingContext, t: WebGLTexture, vp: Int32Array) {
  g.activeTexture(g.TEXTURE0);
  g.bindTexture(g.TEXTURE_2D, t);
  g.copyTexSubImage2D(g.TEXTURE_2D, 0, 0, 0, vp[0], vp[1], vp[2], vp[3]);
  g.bindTexture(g.TEXTURE_2D, null);
}
