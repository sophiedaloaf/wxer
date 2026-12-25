// Trees, shrubs, grass, ferns and flowers, from zoom 14.
//
// What grows where comes from src/plants/plants.worker.ts: a weight map per tile, and the
// trees and shrubs planted from it. Each plant is a picture card: the real models (CC0,
// Poly Haven; up to 4 million triangles a tree) were photographed beforehand from 64
// directions over the upper half of the sky, colour, cover, facing and shade, and a card
// shows the picture taken from nearest to where the camera is, set the way it was taken.
// Each takes on the colour the map has under its foot, more so the farther off it is, so
// woods keep the photograph's own shades and end without a seam; and where there's radar on
// the ground, its colours show on the plants standing in it.
// So a wood is a few triangles a tree, right from straight above as from the ground, and
// its leaves still catch the light one by one.
//
// They're drawn into the buildings' own target (BuildingLayer calls in here), so they sort
// against buildings, cast and take their shadows, and with traced light (SceneLight.ts)
// are lit, shade and bounce light like everything else.
//
// On Google's cities (`wear`), whose woods are photographed lumps, ours stand inside those:
// only closed woods are planted, from the same public maps as ever, each tree sunk
// a third of the way into the surface drawn there, and its leaves let some of the colours behind them through. Nothing's looked for in Google's tiles: that's against its terms
// (https://developers.google.com/maps/documentation/tile/policies allows one's own 3D objects
// on them that aren't derived from them); they only say how high the surface is, as for trains.
//
// What it costs is held down by:
//  - squares of a sixteenth of a tile, each drawing only as many of its plants (the biggest
//    first) as its size on screen calls for, the rest shrinking away smoothly;
//  - a cap on how many are drawn in all, by graphics tier;
//  - grass only near the camera, zoomed in, grown on the graphics card from the weight map.

import { CHUNKS, DEM_N, KIND, PAINT, type PlantRequest, type PlantResult } from '../plants/plants.worker.ts';
import { openLight, openSun } from './lightShared.ts';
import { GLSL_PBR } from './pbr.ts';

const TZ = 14;
const TILES = 2 ** TZ;
const FRAMES = 8;
const EARTH = 2 * Math.PI * 6371008.8;

/** per kind, in the order of KIND: how far its pictures reach and how wide it is (of its height), its colour (for the light) */
const KINDS: { name: string; reach: number; wide: number; mean: [number, number, number]; cone: number }[] = [
  { name: 'fir', reach: 0.5404, wide: 0.24, mean: [0.063, 0.063, 0.028], cone: 0.85 },
  { name: 'pine', reach: 0.5188, wide: 0.19, mean: [0.057, 0.047, 0.034], cone: 0.7 },
  { name: 'broad', reach: 0.6581, wide: 0.4, mean: [0.094, 0.096, 0.039], cone: 0.35 },
  { name: 'slim', reach: 0.7171, wide: 0.36, mean: [0.079, 0.101, 0.038], cone: 0.35 },
  { name: 'wide', reach: 0.7489, wide: 0.5, mean: [0.077, 0.086, 0.027], cone: 0.3 },
  { name: 'bush', reach: 0.6609, wide: 0.42, mean: [0.157, 0.16, 0.071], cone: 0.4 },
  { name: 'scrub', reach: 0.9578, wide: 0.65, mean: [0.119, 0.102, 0.057], cone: 0.4 },
  { name: 'dry', reach: 0.8089, wide: 0.5, mean: [0.07, 0.051, 0.019], cone: 0.4 },
  { name: 'fern', reach: 1.7078, wide: 1.1, mean: [0.075, 0.114, 0.019], cone: 0.4 },
  { name: 'grass', reach: 1.1033, wide: 0.67, mean: [0.06, 0.07, 0.017], cone: 0.2 },
  { name: 'straw', reach: 1.0926, wide: 0.58, mean: [0.232, 0.209, 0.102], cone: 0.2 },
  { name: 'flower', reach: 1.4951, wide: 0.89, mean: [0.15, 0.134, 0.017], cone: 0.2 },
];
const K = KINDS.length;

/** how much of a tree is inside Google's surface */
const INSIDE = 0.36;

/** where a plant stands and how big it is: listed, or (GROUND) grown from the weight map */
const PLACE = `
precision highp int;
uniform mat4 u_flat;     // (mercator − view origin) → clip
uniform vec2 u_tile;     // tile origin − view origin (mercator)
uniform float u_size;    // the tile's side (mercator)
uniform float u_mpm;     // mercator units per metre
uniform float u_rise;    // they grow out of the ground zooming in
uniform highp sampler2D u_dem;
uniform float u_exag;    // 0: flat
uniform vec2 u_worn;     // 1: on Google's surface · the height that counts as the ground there (m)
uniform vec4 u_kind[${K}];  // reach, width, how cone-shaped, –
float demAt(ivec2 i) { return texelFetch(u_dem, clamp(i, ivec2(0), ivec2(${DEM_N - 1})), 0).r; }
#ifndef GROUND
layout(location = 2) in float a_foot;  // (worn) where it stands: m above the ellipsoid
#endif
float ground(vec2 p) {
#ifndef GROUND
  if (u_worn.x > 0.0) return a_foot - u_worn.y;
#endif
  if (u_exag == 0.0) return 0.0;
  vec2 q = p * ${DEM_N}.0 - 0.5, f = fract(q);
  ivec2 i = ivec2(floor(q));
  return mix(mix(demAt(i), demAt(i + ivec2(1, 0)), f.x), mix(demAt(i + ivec2(0, 1)), demAt(i + 1), f.x), f.y) * u_exag;
}
vec3 hash3(uvec2 v) {
  uvec3 x = uvec3(v, v.x ^ (v.y << 7)) * uvec3(1597334677u, 3812015801u, 2798796415u);
  uint h = x.x ^ x.y ^ x.z;
  uvec3 k = h * uvec3(1597334677u, 3812015801u, 2798796415u);
  k = (k >> 15) ^ k;
  return vec3(k & 0xffffffu) / 16777215.0;
}
#ifdef GROUND
uniform sampler2D u_paint;
uniform ivec4 u_cells;   // the first cell, how many across
uniform float u_cell;    // a cell's side (of the tile)
uniform vec4 u_ring;     // middle (of the tile), inner and outer reach (of the tile)
uniform float u_scale;   // farther rings' plants stand for several
uniform float u_much;
#else
layout(location = 0) in vec2 a_at;
layout(location = 1) in uvec4 a_what;
uniform float u_total;   // plants in this square
uniform float u_frac;    // how many of them are drawn
uniform float u_boost;   // …each a little bigger for those left out
#endif
/** false: nothing here */
bool place(out vec2 p, out int kind, out float h, out float turn, out vec2 tint) {
#ifdef GROUND
  ivec2 c = u_cells.xy + ivec2(gl_InstanceID % u_cells.z, gl_InstanceID / u_cells.z);
  vec3 r = hash3(uvec2(c + 77)), s = hash3(uvec2(c.yx + 4099));
  p = (vec2(c) + 0.1 + 0.8 * r.xy) * u_cell;
  vec2 off = abs(p - u_ring.xy);
  float far = max(off.x, off.y);
  if (far < u_ring.z || far > u_ring.w || any(lessThan(p, vec2(0.0))) || any(greaterThan(p, vec2(1.0)))) return false;
  vec4 w = textureLod(u_paint, p, 0.0);
  float wood = smoothstep(0.35, 0.7, w.r), n = r.z;
  float ferns = wood * 0.3 * (1.0 - smoothstep(0.3, 0.6, w.a)), much = max(ferns, w.b * u_much * (1.0 - 0.6 * wood));
  if (n > much) return false;
  bool dry = s.x < smoothstep(0.35, 0.75, w.a);
  kind = n < ferns ? ${KIND.fern} : dry ? ${KIND.straw} : s.y < 0.05 ? ${KIND.flower} : ${KIND.grass};
  h = kind == ${KIND.fern} ? 0.5 + 0.4 * s.z : kind == ${KIND.flower} ? 0.3 : (0.32 + 0.3 * s.z) * (dry ? 1.2 : 1.0);
  // (thinning out at the edge of its reach)
  h *= u_scale * clamp((u_ring.w - far) / u_ring.w * 5.0, 0.0, 1.0);
  turn = s.x * 6.2831853;
  tint = vec2(s.y, r.x);
#else
  if (u_worn.x > 0.0 && a_foot < -9e4) return false;
  p = a_at;
  kind = int(a_what.x);
  float i = float(gl_InstanceID) / u_total;
  h = float(a_what.y) / 6.0 * u_boost * clamp((u_frac - i) / (u_frac * 0.2), 0.0, 1.0);
  turn = float(a_what.z) / 256.0 * 6.2831853;
  tint = vec2(float(a_what.w & 15u), float(a_what.w >> 4)) / 15.0;
#endif
  h *= u_rise;
  return h > 0.02;
}`;

const VS = `
precision highp float;
${PLACE}
uniform vec3 u_cam;      // the camera (mercator − view origin)
uniform sampler2D u_under;  // the map before radar, and with it
uniform sampler2D u_over;
uniform vec4 u_look;     // the photograph's colours to go by? · radar? · half the picture's height (px) · (worn) where the flat map ends (clip y)
uniform float u_sky;     // where the map ends on screen and the sky begins (clip y; 0: nowhere, it's seen from above)
uniform float u_edge;    // how far out they're planted (mercator)
uniform vec4 u_dir;      // w 1: everything's seen from this way (the sun's), not from a camera
out vec2 v_uv;
out vec3 v_pos;
flat out vec2 v_turn;
flat out vec4 v_tint;    // tint, kind, height (m)
flat out vec4 v_photo;   // the map's colour there, how much of it to take
flat out vec4 v_data;    // radar's
out float v_up;          // 0 at its foot, 1 at its top
vec3 frameDir(vec2 f) {
  vec2 e = f / ${FRAMES - 1}.0 * 2.0 - 1.0, p = vec2(e.x + e.y, e.x - e.y) * 0.5;
  return normalize(vec3(p, 1.0 - abs(p.x) - abs(p.y)));
}
void main() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  vec2 p, tint;
  int kind;
  float h, turn;
  if (!place(p, kind, h, turn, tint)) return;
  // (its foot a little into the ground: slopes)
  vec3 foot = vec3(u_tile + p * u_size, (ground(p) - (u_worn.x > 0.0 ? ${INSIDE} * h : u_exag > 0.0 ? 0.03 * h : 0.0)) * u_mpm);
  if (u_edge > 0.0) {
    h *= 1.0 - smoothstep(0.8, 1.0, length(foot.xy) / u_edge);
    if (h < 0.02) return;
  }
  if (u_sky != 0.0) {
    // (nothing stands past the map's edge; they shrink away just before it)
    vec4 s = u_flat * vec4(foot, 1.0);
    if (s.w > 0.0) h *= smoothstep(0.0, 0.012, u_sky - s.y / s.w);
    if (h < 0.02) return;
  }
  v_photo = v_data = vec4(0.0);
  if (u_worn.x > 0.0) {
    // radar and warnings, as Google's surface wears them (PhotoTiles.ts)
    vec4 s = u_flat * vec4(foot.xy, 0.0, 1.0);
    vec2 uv = s.xy / s.w * 0.5 + 0.5;
    if (u_look.y > 0.0 && s.w > 0.0 && all(greaterThan(uv, vec2(-0.5))) && all(lessThan(uv, vec2(1.5)))) {
      vec4 o = textureLod(u_over, clamp(uv, 0.002, 0.998), 0.0);
      v_data = vec4(min(o.rgb / max(o.a, 0.01), 1.0), o.a * 0.8 * smoothstep(u_look.w - 0.01, u_look.w - 0.2, uv.y * 2.0 - 1.0));
    }
  } else if (u_look.x + u_look.y > 0.0) {
    vec4 s = u_flat * vec4(foot, 1.0);
    vec2 uv = s.xy / s.w * 0.5 + 0.5, m = min(uv, 1.0 - uv);
    // (feet just off the picture go by its nearest edge)
    float in_ = s.w > 0.0 ? smoothstep(-0.5, -0.2, min(m.x, m.y)) : 0.0;
    uv = clamp(uv, 0.002, 0.998);
    // its size on screen: how wide an area to go by, and how much
    float px = h * u_mpm / length(u_cam - foot) * u_look.z * 3.0, lod = clamp(log2(px * 0.7), 2.5, 6.0);
    if (in_ > 0.0) {
      vec3 u = textureLod(u_under, uv, lod).rgb;
      // (not the sky's colour, water's or a white roof's)
      float odd = max(smoothstep(0.35, 0.55, dot(u, vec3(0.3, 0.6, 0.1))), smoothstep(0.012, 0.05, u.b - max(u.r, u.g)));
      v_photo = vec4(u, (1.0 - odd) * u_look.x * in_ * (kind >= 8 ? 0.92 : mix(0.92, 0.45, smoothstep(12.0, 90.0, px))));
      if (u_look.y > 0.0) {
        vec3 o = textureLod(u_over, uv, min(lod, 2.0)).rgb;
        // (not street names: they're white)
        float hue = max(o.r, max(o.g, o.b)) - min(o.r, min(o.g, o.b));
        v_data = vec4(o, in_ * smoothstep(0.05, 0.2, length(o - u)) * smoothstep(0.06, 0.2, hue) * 0.75);
      }
    }
  }
  vec3 mid = foot + vec3(0.0, 0.0, h * 0.5 * u_mpm);
  // which way it's seen from, in metres, x east, y north; turned with the plant
  vec3 d = u_dir.w > 0.5 ? u_dir.xyz : normalize((u_cam - mid) * vec3(1.0, -1.0, 1.0));
  vec2 t = vec2(cos(turn), sin(turn));
  d = vec3(t.x * d.x + t.y * d.y, t.x * d.y - t.y * d.x, max(d.z, 0.0));
  vec2 o = d.xy / max(abs(d.x) + abs(d.y) + d.z, 1e-5), e = vec2(o.x + o.y, o.x - o.y);
  // the picture taken from nearest there. (Each plant changes over at a point of its own:
  // turning the view, a wood changes tree by tree and not all at once)
  vec2 r = fract(vec2(tint.x * 7.13 + p.x * 9731.0, tint.y * 5.77 + p.y * 7919.0));
  vec2 f = clamp(floor((e * 0.5 + 0.5) * ${FRAMES - 1}.0 + 0.5 + (r - 0.5) * 0.5), 0.0, ${FRAMES - 1}.0);
  vec3 fd = frameDir(f);
  vec3 R = length(fd.xy) < 1e-4 ? vec3(1.0, 0.0, 0.0) : normalize(vec3(-fd.y, fd.x, 0.0)), U = cross(fd, R);
  vec2 q = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  vec3 a = (R * q.x + U * q.y) * u_kind[kind].x * h;
  v_up = clamp(a.z / h + 0.5, 0.0, 1.0);
  a = vec3(t.x * a.x - t.y * a.y, t.y * a.x + t.x * a.y, a.z);
  v_pos = mid + a * vec3(1.0, -1.0, 1.0) * u_mpm;
  v_uv = (f + q * 0.5 + 0.5) / ${FRAMES}.0;
  v_turn = t;
  v_tint = vec4(tint, float(kind), h);
  gl_Position = u_flat * vec4(v_pos, 1.0);
}`;

const COVER = `
precision highp float;
precision highp sampler2DArray;
uniform sampler2DArray u_colour;
in vec2 v_uv;
flat in vec4 v_tint;
uniform float u_turn;    // averaged over frames: which one this is (0: not)
/** cut out by its cover (more leniently small, or it would thin out and vanish) */
vec4 leaf() {
  vec4 c = texture(u_colour, vec3(v_uv, v_tint.z));
  vec2 k = fwidth(v_uv) * vec2(textureSize(u_colour, 0).xy);
  float small = max(0.0, log2(max(k.x, k.y)));
  // (averaged over frames, each cuts elsewhere: what's half covered comes out half there)
  float cut = 0.42;
  if (u_turn > 0.0) cut += (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + u_turn * 0.61803) - 0.5) * 0.4 * min(small, 1.0);
  if (c.a * (1.0 + small * 0.45) < cut) discard;
  return c;
}`;
const FS_DEPTH = `${COVER}
void main() { leaf(); }`;

const fsMain = (shadow: string) => `${COVER}
precision highp sampler2DShadow;
uniform sampler2DArray u_facing;
uniform vec3 u_cam;
uniform vec3 u_sun;
uniform vec3 u_haze;
uniform float u_hazeK;
uniform vec2 u_tone;     // brightness, saturation
uniform vec3 u_open;     // light sent back by white ground here
uniform vec3 u_mean[12];
uniform highp vec2 u_worn;  // 1: what's behind is as lit, 2: it's its own colour (√)
uniform sampler2D u_under;
flat in vec4 v_photo;
flat in vec4 v_data;
in vec3 v_pos;
in float v_up;
flat in vec2 v_turn;
#ifdef DEFERRED
// (see BuildingLayer's FS; o_sun.a 2 more: a tree or shrub, 4 more: grass, for SceneLight.ts)
layout(location = 0) out vec4 o_emit;
layout(location = 1) out vec4 o_sun;
layout(location = 2) out vec4 o_alb;
layout(location = 3) out vec4 o_nrm;
#else
out vec4 frag;
#endif
${GLSL_PBR}
${shadow}
void main() {
  vec4 c = leaf();
  int kind = int(v_tint.z + 0.5);
  bool low = kind >= ${KIND.fern};
  vec3 a = c.rgb;
  // no two alike: lighter and darker, yellower and bluer
  a *= (0.72 + 0.56 * v_tint.x) * mix(vec3(1.14, 1.04, 0.72), vec3(0.88, 1.0, 1.02), v_tint.y);
  a = max(mix(vec3(dot(a, vec3(0.2126, 0.7152, 0.0722))), a, u_tone.y) * u_tone.x, 0.0);
  // (scans of dry, dusty leaves: the living ones are greener)
  if (kind != 6 && kind != 7 && kind != 10) a *= vec3(0.74, 1.0, 0.86);
  if (v_photo.a > 0.0) {
    // what the ground there must be made of to look as it does in this light
    vec3 g = -log(1.0 - min(pow(v_photo.rgb, vec3(2.2)), 0.9)) / 0.945 / max(u_open, 0.004);
    float shade = clamp(dot(a, vec3(0.2126, 0.7152, 0.0722)) / dot(u_mean[kind] * u_tone.x, vec3(0.2126, 0.7152, 0.0722)), 0.45, 1.8);
    float bright = dot(g, vec3(0.2126, 0.7152, 0.0722));
    // (photographed in winter, woods are gray: their leaves keep their own green)
    vec3 leafy = u_mean[kind] * vec3(0.74, 1.0, 0.86);
    leafy *= bright / dot(leafy, vec3(0.2126, 0.7152, 0.0722));
    if (!low) g = mix(leafy, g, 0.3 + 0.6 * smoothstep(0.0, 0.25, (g.g - max(g.r, g.b)) / max(g.g, 1e-3)));
    a = mix(a, clamp(g * (low ? 1.05 : 1.45), 0.0, 0.5) * shade, v_photo.a);
  }
  float tiny = 0.0;
  if (u_worn.x > 0.0) {
    // the surface behind shows through
    // (a few pixels high, a wood is only its surface with some grain to it)
    vec2 k = fwidth(v_uv) * vec2(textureSize(u_colour, 0).xy);
    tiny = smoothstep(2.2, 4.4, log2(max(max(k.x, k.y), 1e-3)));
    vec4 b = textureLod(u_under, gl_FragCoord.xy / vec2(textureSize(u_under, 0)), 4.0);
    vec3 g = u_worn.x > 1.5 ? b.rgb * b.rgb : -log(1.0 - min(pow(b.rgb, vec3(2.2)), 0.9)) / 0.945 / max(u_open, 0.004);
    float shade = clamp(dot(a, vec3(0.2126, 0.7152, 0.0722)) / dot(u_mean[kind] * u_tone.x, vec3(0.2126, 0.7152, 0.0722)), 0.5, 1.9);
    a = mix(a, min(g, 0.5) * mix(1.35, 1.7, tiny) * mix(shade, 1.0, 0.6 * tiny), mix(0.5, 1.0, tiny) * b.a);
  }
  // radar on the ground: seen by its own light, like the ground's
  vec3 glow = pbrSheet(v_data, a * pbrIrr(vec3(0.0, 0.0, 1.0), u_sun) * 0.35);
  a *= 1.0 - v_data.a;
  vec4 f = texture(u_facing, vec3(v_uv, v_tint.z));
  vec2 e = f.xy * 2.0 - 1.0;
  vec3 n = vec3(e, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) n.xy = (1.0 - abs(n.yx)) * vec2(n.x < 0.0 ? -1.0 : 1.0, n.y < 0.0 ? -1.0 : 1.0);
  n = normalize(n);
  n = vec3(v_turn.x * n.x - v_turn.y * n.y, v_turn.y * n.x + v_turn.x * n.y, n.z);
  if (low) n = normalize(n + vec3(0.0, 0.0, 1.2));
  n = normalize(n + vec3(0.0, 0.0, 1.5 * tiny));
  float ao = clamp(f.z * 1.25 + 0.08, 0.0, 1.0);
  ao = mix(ao, 1.0, 0.75 * tiny);
  // (grass is darkest between its stems)
  if (low) ao = mix(1.0, ao, 0.6) * (0.75 + 0.25 * v_up);
  glow *= 0.55 + 0.45 * ao;
  // the sun on leaves, and through them
  float NoL = dot(n, u_sun);
  vec3 sun = pbrSun(u_sun) / PBR_PI * a * (max(NoL, 0.0) * 0.8 + vec3(0.2, 0.22, 0.1) * smoothstep(-0.9, 0.5, NoL)) * mix(ao, 1.0, 0.25) * step(0.0, u_sun.z);
#ifdef DEFERRED
  vec3 q = n / (abs(n.x) + abs(n.y) + abs(n.z));
  if (q.z < 0.0) q.xy = (1.0 - abs(q.yx)) * vec2(q.x < 0.0 ? -1.0 : 1.0, q.y < 0.0 ? -1.0 : 1.0);
  o_emit = vec4(glow, 1.0);
  o_sun = vec4(sun, low ? 4.9 : 2.9);
  o_alb = vec4(sqrt(clamp(a, 0.0, 1.0)), ao);
  o_nrm = vec4(q.xy * 0.5 + 0.5, 0.15, 0.0);
#else
  float vis = shadowAt(v_pos + vec3(u_sun.x, -u_sun.y, u_sun.z) * u_shadowOff);
  vec3 col = pbrDisplay((sun * vis + a * pbrIrr(n, u_sun) * ao) * 0.7 + glow);
  col = mix(vec3(dot(col, vec3(0.2126, 0.7152, 0.0722))), col, 0.85) * 0.92;
  col = mix(col, pbrDisplay(u_haze), (1.0 - exp(-length(u_cam - v_pos) * u_hazeK)) * 0.15);
  frag = vec4(col, 1.0);
#endif
}`;

/** from straight above, for the traced light: each crown a dome (or a cone), in its own colour */
const VS_TOP = `
precision highp float;
${PLACE}
uniform float u_least;   // no crown smaller than this (m): the squares' cells
uniform float u_z;       // clip z per mercator unit of height
out vec2 v_q;
flat out vec4 v_h;       // ground, height (m), cone, kind
flat out float v_t;
void main() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  vec2 p, tint;
  int kind;
  float h, turn;
  if (!place(p, kind, h, turn, tint)) return;
  vec2 q = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  float g = ground(p) - (u_worn.x > 0.0 ? ${INSIDE} * h : 0.0);
  v_q = q;
  v_h = vec4(g, h, u_kind[kind].z, float(kind));
  v_t = tint.x;
  gl_Position = u_flat * vec4(u_tile + (p * u_size) + q * max(u_kind[kind].y * h, u_least) * u_mpm, (g + h) * u_mpm, 1.0);
}`;
const FS_TOP = `
precision highp float;
precision highp int;
in vec2 v_q;
flat in vec4 v_h;
flat in float v_t;
uniform float u_mpm;
uniform float u_z;
uniform vec3 u_mean[${K}];
uniform vec2 u_tone;
layout(location = 0) out vec4 o_h;
layout(location = 1) out vec4 o_what;  // √ colour · 0.3: leaves
void main() {
  float r = dot(v_q, v_q);
  if (r > 1.0) discard;
  float h = v_h.y * mix(0.35 + 0.65 * sqrt(1.0 - r), 1.0 - 0.9 * sqrt(r), v_h.z);
  gl_FragDepth = clamp((v_h.x + h) * u_mpm * u_z * 0.5 + 0.5, 0.0, 1.0);
  vec3 c = u_mean[int(v_h.w + 0.5)] * (0.72 + 0.56 * v_t);
  c = mix(vec3(dot(c, vec3(0.2126, 0.7152, 0.0722))), c, u_tone.y) * u_tone.x;
  o_h = vec4(v_h.x + h, v_h.x, 0.0, 1.0);
  o_what = vec4(sqrt(clamp(c, 0.0, 1.0)), 0.3);
}`;

/** what BuildingLayer knows of the frame (flat frame: mercator − origin, y south) */
export interface PlantView {
  /** averaged over frames: which one this is */
  turn: number;
  flat: ArrayLike<number>;
  origin: [number, number];
  cam: [number, number, number] | null;
  sun: [number, number, number];
  haze: [number, number, number];
  zoom: number;
  terrain: boolean;
  exag: number;
  /** where the map ends on screen (clip y; 0: nowhere) */
  sky: number;
  /** half the picture's height, in pixels */
  half: number;
  /** the ground's height at the view's centre, mercator */
  low: number;
}

interface Tile {
  key: string;
  x: number;
  y: number;
  state: 'loading' | 'ready' | 'error';
  at: number;
  used: number;
  vao?: WebGLVertexArrayObject;
  buf?: WebGLBuffer;
  starts?: Uint32Array;
  paint?: Uint8Array<ArrayBuffer>;
  paintTex?: WebGLTexture;
  dem?: WebGLTexture;
  demAsked?: boolean;
  low: number;
  high: number;
  /** on Google's surface: the elevation tile's heights, how far its zero is from the surface's, … */
  hills?: Float32Array;
  shift?: number;
  list?: Uint8Array;
  /** … and where each plant stands (m; -1e5: not known, or nowhere) */
  feet?: Float32Array<ArrayBuffer>;
  feetBuf?: WebGLBuffer;
  /** the surface's version each square's feet are from, and when they were set */
  set?: { v: number; at: number }[];
  got?: PlantResult;
  gotDem?: Float32Array<ArrayBuffer>;
}
interface Prog {
  p: WebGLProgram;
  U: (n: string) => WebGLUniformLocation | null;
}

/** Google's surface, as far as trees need it: the height on top (mercator 0…1 → m above the ellipsoid), what counts as the ground */
export interface Surface {
  topAt(mx: number, my: number): number | null;
  readonly ground: number;
  /** goes up when tiles come or go */
  readonly surface: number;
  /** has the surface changed there since? */
  changed(v: number, x0: number, y0: number, x1: number, y1: number): boolean;
  readonly drawing: boolean;
  /** the radar and warnings it wears */
  readonly worn: WebGLTexture | null;
}
/** closed woods only: how much tree the weight map has there (of 255) */
const WOODS = 90;
/** the highest surface (m over the ground) that's still a wood */
const TALL = 32;

export const PLANTS_CREDIT = '<a href="https://esa-worldcover.org" target="_blank">© ESA WorldCover 2021</a> · USGS NLCD';

/** on Google's map: which part isn't its own has to be said */
export const PLANTS_CREDIT_WORN = `Added water, trees and night lights (not Google’s): ${PLANTS_CREDIT} · © OpenStreetMap`;

export class Plants {
  on = true;
  /** plants drawn at most, and tiles kept (graphics tier) */
  most = 200000;
  maxTiles = 24;
  /** 0 none … 1: grass, ferns and flowers */
  grass = 1;
  /** the pictures' size: all 64 of a plant's, across */
  detail: 512 | 1024 = 1024;
  /** brightness and saturation, to sit well on the basemap */
  tone: [number, number] = [1, 1];
  /** the basemap's a photograph: take its colours */
  photo = true;
  /** radar's on screen */
  radar = false;
  /** goes up when what's standing changes */
  version = 0;

  /** they stand on this, in place of the map's ground */
  private wearing: Surface | null = null;
  private shift: number | null = null;
  private job: { t: Tile; i: number; at: number; v: number } | null = null;
  private stale = 0;
  private behind = 1;

  private g: WebGL2RenderingContext | null = null;
  private worker: Worker[] = [];
  private id = 0;
  private asked = new Map<number, Tile | null>();
  private tiles = new Map<string, Tile>();
  private shown: Tile[] = [];
  private frame = 0;
  private terrain = false;
  private progs = new Map<string, Prog>();
  private none: WebGLVertexArrayObject | null = null;
  private zero: WebGLTexture | null = null;
  private colour: WebGLTexture | null = null;
  private facing: WebGLTexture | null = null;
  private sharp = 0;
  private pictures = 0;
  private under: WebGLTexture | null = null;
  private over: WebGLTexture | null = null;
  private size = [0, 0];
  private noted = false;
  private edge = 0;
  private waiting: NonNullable<PlantResult['picture']>[] = [];
  private ease = 1;
  private repaint: () => void = () => {};
  private counts = { drawn: 0, ground: 0 };

  constructor(
    /** the vector tiles' address, once known */
    private vectors: () => string | null,
    private shadowGlsl: string,
  ) {}

  get wear(): Surface | null {
    return this.wearing;
  }
  set wear(s: Surface | null) {
    if (s === this.wearing) return;
    this.wearing = s;
    // (other trees, standing otherwise: planted anew)
    for (const t of this.tiles.values()) this.drop(t);
    this.tiles.clear();
    for (const [id, t] of this.asked) if (t) this.asked.delete(id);
    this.shown = [];
    this.shift = this.job = null;
    this.version++;
  }

  /** nothing still on its way */
  get ready(): boolean {
    return !this.on || (!this.asked.size && this.pictures === K && !this.waiting.length && !this.shown.some((t) => t.got || t.gotDem));
  }
  stats() {
    return { ...this.counts, tiles: this.tiles.size, ease: this.ease, pictures: this.pictures };
  }

  attach(g: WebGL2RenderingContext, repaint: () => void) {
    this.g = g;
    this.repaint = repaint;
    this.none = g.createVertexArray();
    this.zero = tex(g, g.R32F, 1, 1, g.RED, g.FLOAT, new Float32Array(1), g.NEAREST);
    if (!this.worker.length)
      for (let i = 0; i < 2; i++) {
        const w = new Worker(new URL('../plants/plants.worker.ts', import.meta.url), { type: 'module' });
        w.onmessage = (e: MessageEvent<PlantResult>) => this.take(e.data);
        this.worker.push(w);
      }
  }

  detach() {
    const g = this.g;
    if (!g) return;
    for (const t of this.tiles.values()) this.drop(t);
    this.tiles.clear();
    this.asked.clear();
    this.dropPictures();
    for (const p of this.progs.values()) g.deleteProgram(p.p);
    this.progs.clear();
    g.deleteVertexArray(this.none);
    for (const t of [this.zero, this.under, this.over]) g.deleteTexture(t);
    this.under = this.over = null;
    this.size = [0, 0];
    this.noted = false;
    this.shown = [];
    this.g = null;
  }

  private dropPictures() {
    this.g?.deleteTexture(this.colour);
    this.g?.deleteTexture(this.facing);
    this.colour = this.facing = null;
    this.waiting = [];
    this.pictures = this.sharp = 0;
  }

  private drop(t: Tile) {
    const g = this.g!;
    if (t.vao) g.deleteVertexArray(t.vao);
    if (t.buf) g.deleteBuffer(t.buf);
    if (t.feetBuf) g.deleteBuffer(t.feetBuf);
    if (t.dem) g.deleteTexture(t.dem);
    if (t.paintTex) g.deleteTexture(t.paintTex);
    t.vao = t.buf = t.feetBuf = t.dem = t.paintTex = undefined;
  }

  private ask(t: Tile | null, q: Omit<PlantRequest, 'id'>) {
    const id = ++this.id;
    this.asked.set(id, t);
    // (neighbours to the same worker: it keeps their shared land-cover map)
    this.worker[((q.x >> 2) + (q.y >> 2)) % this.worker.length].postMessage({ id, ...q });
  }

  private take(r: PlantResult) {
    if (!this.asked.has(r.id)) return;
    const t = this.asked.get(r.id)!;
    if (r.picture) {
      if (r.picture.colour.length !== this.sharp * this.sharp * 4) return void this.asked.delete(r.id);
      this.waiting.push(r.picture);
      if (this.pictures + this.waiting.length === K) this.asked.delete(r.id);
    } else {
      this.asked.delete(r.id);
      if (r.error) {
        console.warn('plants:', r.error);
        if (t && t.state === 'loading') {
          t.state = 'error';
          t.at = performance.now();
        }
      } else if (t && r.dem) t.gotDem = r.dem;
      else if (t) t.got = r;
    }
    this.repaint();
  }

  /** the map as it is before radar's drawn on it */
  noteGround(g: WebGL2RenderingContext, zoom: number) {
    this.noted = false;
    if (!this.drawing || this.wearing || zoom < 13.7 || !(this.photo || this.radar)) return;
    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    if (!this.under || this.size[0] !== vp[2] || this.size[1] !== vp[3]) {
      g.deleteTexture(this.under);
      g.deleteTexture(this.over);
      this.size = [vp[2], vp[3]];
      this.under = this.screen(g);
      this.over = null;
    }
    this.copy(g, this.under, vp);
    this.noted = true;
  }
  /** Google's surface, just drawn (its own colours, if `material`), for the leaves to let through */
  noteBehind(g: WebGL2RenderingContext, w: number, h: number, material: boolean) {
    if (!this.under || this.size[0] !== w || this.size[1] !== h) {
      g.deleteTexture(this.under);
      g.deleteTexture(this.over);
      this.over = null;
      this.size = [w, h];
      this.under = this.screen(g);
    }
    if (material) g.readBuffer(g.COLOR_ATTACHMENT2);
    this.copy(g, this.under, [0, 0, w, h]);
    if (material) g.readBuffer(g.COLOR_ATTACHMENT0);
  }
  private screen(g: WebGL2RenderingContext) {
    const t = g.createTexture()!;
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, t);
    g.texStorage2D(g.TEXTURE_2D, Math.min(7, Math.floor(Math.log2(Math.max(...this.size))) + 1), g.RGBA8, this.size[0], this.size[1]);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    return t;
  }
  private copy(g: WebGL2RenderingContext, t: WebGLTexture, vp: ArrayLike<number>) {
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, t);
    g.copyTexSubImage2D(g.TEXTURE_2D, 0, 0, 0, vp[0], vp[1], vp[2], vp[3]);
    g.generateMipmap(g.TEXTURE_2D);
    g.bindTexture(g.TEXTURE_2D, null);
  }

  /**
   * Once a frame, before anything's drawn: `want`: z14 tiles in view, nearest first;
   * `reach`: how far out they go (tiles).
   */
  prepare(want: { x: number; y: number; d: number }[], reach: number, terrain: boolean) {
    const g = this.g;
    if (!g) return;
    this.frame++;
    this.terrain = terrain;
    if (!this.on) {
      this.shown = [];
      return;
    }
    if (this.noted && this.radar) this.copy(g, (this.over ??= this.screen(g)), g.getParameter(g.VIEWPORT) as Int32Array);
    this.edge = Math.min(reach, want.length > this.maxTiles ? want[this.maxTiles].d - 0.7 : Infinity) / TILES;
    if (this.sharp !== this.detail) this.askPictures(g);
    if (this.waiting.length) {
      // (one a frame: they're megabytes)
      const { i, colour, facing } = this.waiting.pop()!;
      g.activeTexture(g.TEXTURE0);
      g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
      g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      for (const [t, n, d] of [[this.colour, this.sharp, colour], [this.facing, this.sharp / 2, facing]] as const) {
        g.bindTexture(g.TEXTURE_2D_ARRAY, t);
        g.texSubImage3D(g.TEXTURE_2D_ARRAY, 0, 0, 0, i, n, n, 1, g.RGBA, g.UNSIGNED_BYTE, d);
        if (this.pictures === K - 1) g.generateMipmap(g.TEXTURE_2D_ARRAY);
      }
      g.bindTexture(g.TEXTURE_2D_ARRAY, null);
      if (++this.pictures === K) this.version++;
      this.repaint();
    }
    const url = this.vectors();
    this.shown = [];
    if (!url) return;
    let asked = this.asked.size, sent = false;
    for (const w of want.slice(0, this.maxTiles)) {
      const key = `${w.x}/${w.y}`;
      let t = this.tiles.get(key);
      const again = t?.state === 'error' && performance.now() - t.at > 20000;
      if ((!t || again) && asked < 16) {
        t = { key, x: w.x, y: w.y, state: 'loading', at: 0, used: this.frame, low: 0, high: 0 };
        this.tiles.set(key, t);
        this.ask(t, { kind: 'tile', url: url.replace('{z}', String(TZ)).replace('{x}', String(w.x)).replace('{y}', String(w.y)), x: w.x, y: w.y });
        asked++;
      }
      if (!t) continue;
      t.used = this.frame;
      if (t.got && !sent) {
        this.upload(g, t);
        sent = true;
      }
      if ((terrain || this.wearing) && !t.demAsked && t.state === 'ready') {
        t.demAsked = true;
        this.ask(t, { kind: 'dem', x: t.x, y: t.y });
      }
      if (t.gotDem && this.wearing) {
        t.hills = t.gotDem;
        t.gotDem = undefined;
      }
      if (t.gotDem) {
        const d = t.gotDem;
        t.gotDem = undefined;
        t.dem = tex(g, g.R32F, DEM_N, DEM_N, g.RED, g.FLOAT, d, g.NEAREST);
        t.low = Infinity;
        t.high = -Infinity;
        for (const v of d) {
          if (v < t.low) t.low = v;
          if (v > t.high) t.high = v;
        }
        this.version++;
      }
      this.shown.push(t);
    }
    if (this.wearing?.drawing) this.stand(g, this.wearing);
    if (this.shown.some((t) => t.got)) this.repaint();
    if (this.tiles.size > this.maxTiles * 1.5) {
      const old = [...this.tiles.values()].filter((t) => t.used !== this.frame && t.state !== 'loading').sort((a, b) => a.used - b.used);
      for (const t of old.slice(0, this.tiles.size - this.maxTiles)) {
        this.drop(t);
        this.tiles.delete(t.key);
      }
    }
  }

  /** sets trees on Google's surface, square by square, nearest first, a millisecond or two a frame */
  private stand(g: WebGL2RenderingContext, s: Surface) {
    const now = performance.now(), v = s.surface;
    if (!this.job)
      find: for (const t of this.shown) {
        if (t.state !== 'ready' || !t.hills || !t.feet) continue;
        for (let i = 0; i < CHUNKS * CHUNKS; i++) {
          const was = t.set![i];
          if (t.starts![i + 1] === t.starts![i] || was.v === v || now - was.at < 700) continue;
          const cx = t.x + (i % CHUNKS) / CHUNKS, cy = t.y + Math.floor(i / CHUNKS) / CHUNKS, w = 1 / CHUNKS;
          if (!s.changed(was.v, cx / TILES, cy / TILES, (cx + w) / TILES, (cy + w) / TILES)) {
            was.v = v;
            continue;
          }
          this.level(t, s);
          this.job = { t, i, at: t.starts![i], v };
          break find;
        }
      }
    const j = this.job;
    if (!j) return;
    this.repaint();
    const { t, i } = j;
    if (!t.feetBuf || t.used !== this.frame || this.shift === null) {
      t.set && (t.set[i] = { v: -1, at: now });
      this.job = null;
      return;
    }
    const end = t.starts![i + 1], d = t.list!, h = t.hills!, feet = t.feet!;
    while (j.at < end) {
      for (const stop = Math.min(end, j.at + 100); j.at < stop; j.at++) {
        const o = j.at * 8, x = (d[o] + d[o + 1] * 256) / 65535, y = (d[o + 2] + d[o + 3] * 256) / 65535;
        const top = s.topAt((t.x + x) / TILES, (t.y + y) / TILES);
        // (its tile's gone: as it was)
        if (top === null) continue;
        feet[j.at] = top - hill(h, x, y) - this.shift > TALL ? NOWHERE : top;
      }
      if (performance.now() - now > 1.6) break;
    }
    if (j.at < end) return;
    const from = t.starts![i];
    g.bindBuffer(g.ARRAY_BUFFER, t.feetBuf);
    g.bufferSubData(g.ARRAY_BUFFER, from * 4, feet, from, end - from);
    g.bindBuffer(g.ARRAY_BUFFER, null);
    t.low = Infinity;
    t.high = -Infinity;
    for (const f of feet)
      if (f > NOWHERE) {
        if (f < t.low) t.low = f;
        if (f > t.high) t.high = f;
      }
    t.set![i] = { v: j.v, at: now };
    this.job = null;
    // (what's lit by them is drawn again: not for every square)
    if (now - this.stale > 500) {
      this.stale = now;
      this.version++;
    }
  }
  /** the two heights count from different zeros (the sea's level, the ellipsoid): how far apart, going by open ground */
  private level(t: Tile, s: Surface) {
    const off: number[] = [];
    for (let i = 0; i < 576; i++) {
      const x = ((i % 24) + 0.5) / 24, y = (Math.floor(i / 24) + 0.5) / 24, top = s.topAt((t.x + x) / TILES, (t.y + y) / TILES);
      if (top !== null) off.push(top - hill(t.hills!, x, y));
    }
    if (off.length < 150) return;
    t.shift = off.sort((a, b) => a - b)[Math.floor(off.length * 0.15)];
    const all = this.shown.flatMap((q) => (q.shift === undefined ? [] : [q.shift])).sort((a, b) => a - b);
    this.shift = all[all.length >> 1];
  }

  private askPictures(g: WebGL2RenderingContext) {
    this.dropPictures();
    this.sharp = this.detail;
    const make = (n: number, f: number) => {
      const t = g.createTexture()!;
      g.activeTexture(g.TEXTURE0);
      g.bindTexture(g.TEXTURE_2D_ARRAY, t);
      // (down to 8 pixels a picture; smaller ones would run into their neighbours)
      const levels = Math.log2(n / FRAMES / 8) + 1;
      g.texStorage3D(g.TEXTURE_2D_ARRAY, levels, f, n, n, K);
      g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
      g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_MAG_FILTER, g.LINEAR);
      g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
      g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
      g.bindTexture(g.TEXTURE_2D_ARRAY, null);
      return t;
    };
    this.colour = make(this.sharp, g.SRGB8_ALPHA8);
    this.facing = make(this.sharp / 2, g.RGBA8);
    this.ask(null, { kind: 'pictures', x: 0, y: 0, url: new URL('textures/plants/', document.baseURI).href, names: KINDS.map((k) => k.name), size: this.sharp });
  }

  private upload(g: WebGL2RenderingContext, t: Tile) {
    const r = t.got!;
    t.got = undefined;
    if (this.wearing) woods(r);
    t.starts = r.starts!;
    t.paint = r.paint;
    t.vao = g.createVertexArray()!;
    t.buf = g.createBuffer()!;
    g.bindVertexArray(t.vao);
    g.bindBuffer(g.ARRAY_BUFFER, t.buf);
    g.bufferData(g.ARRAY_BUFFER, r.plants!, g.STATIC_DRAW);
    for (const i of this.wearing ? [0, 1, 2] : [0, 1]) {
      g.enableVertexAttribArray(i);
      g.vertexAttribDivisor(i, 1);
    }
    if (this.wearing) {
      t.list = r.plants!;
      t.feet = new Float32Array(r.plants!.length / 8).fill(NOWHERE);
      t.set = Array.from({ length: CHUNKS * CHUNKS }, () => ({ v: -1, at: -1e4 }));
      t.feetBuf = g.createBuffer()!;
      g.bindBuffer(g.ARRAY_BUFFER, t.feetBuf);
      g.bufferData(g.ARRAY_BUFFER, t.feet, g.DYNAMIC_DRAW);
    }
    g.bindVertexArray(null);
    g.bindBuffer(g.ARRAY_BUFFER, null);
    t.state = 'ready';
    this.version++;
  }

  private prog(name: string, vs: string, fs: string, defs: string): Prog {
    let r = this.progs.get(name);
    if (!r) {
      const g = this.g!, p = g.createProgram()!;
      for (const [type, src] of [[g.VERTEX_SHADER, vs], [g.FRAGMENT_SHADER, fs]] as const) {
        const s = g.createShader(type)!;
        g.shaderSource(s, `#version 300 es\n${defs}\n${src}`);
        g.compileShader(s);
        if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(s) ?? 'plant shader');
        g.attachShader(p, s);
        g.deleteShader(s);
      }
      g.linkProgram(p);
      if (!g.getProgramParameter(p, g.LINK_STATUS)) throw new Error(g.getProgramInfoLog(p) ?? 'plant link');
      const at = new Map<string, WebGLUniformLocation | null>();
      r = {
        p,
        U: (n) => {
          if (!at.has(n)) at.set(n, g.getUniformLocation(p, n));
          return at.get(n)!;
        },
      };
      this.progs.set(name, r);
      g.useProgram(p);
      g.uniform4fv(r.U('u_kind[0]'), KINDS.flatMap((k) => [k.reach, k.wide, k.cone, 0]));
      const mean = r.U('u_mean[0]');
      if (mean) g.uniform3fv(mean, KINDS.flatMap((k) => k.mean));
      for (const [n, u] of [['u_colour', 0], ['u_shadow', 1], ['u_dem', 2], ['u_facing', 3], ['u_paint', 4], ['u_under', 5], ['u_over', 6]] as const) if (r.U(n)) g.uniform1i(r.U(n), u);
    }
    this.g!.useProgram(r.p);
    return r;
  }

  private tileUniforms(g: WebGL2RenderingContext, U: Prog['U'], t: Tile, origin: [number, number], exag: number) {
    g.uniform2f(U('u_tile'), t.x / TILES - origin[0], t.y / TILES - origin[1]);
    g.uniform1f(U('u_mpm'), mpmAt(t.y));
    g.activeTexture(g.TEXTURE2);
    g.bindTexture(g.TEXTURE_2D, t.dem ?? this.zero);
    g.uniform1f(U('u_exag'), this.terrain ? exag : 0);
    g.uniform2f(U('u_worn'), this.wearing ? this.behind : 0, this.wearing?.ground ?? 0);
  }

  private can(t: Tile) {
    return t.state === 'ready' && !!t.vao && (this.wearing ? t.high >= t.low && !!t.feetBuf && t.set!.some((s) => s.v >= 0) : !this.terrain || !!t.dem);
  }

  /** a square's corners, from under its ground to over its trees */
  private corners(t: Tile, i: number, origin: [number, number], exag: number): [number, number, number][] {
    const s = 1 / TILES / CHUNKS, mpm = mpmAt(t.y);
    const x = t.x / TILES + (i % CHUNKS) * s - origin[0], y = t.y / TILES + Math.floor(i / CHUNKS) * s - origin[1];
    const low = this.wearing ? t.low - this.wearing.ground - 25 : this.terrain ? t.low * exag : 0, high = this.wearing ? t.high - this.wearing.ground : this.terrain ? t.high * exag : 0;
    const z0 = low * mpm, z1 = (high + 45) * mpm;
    const out: [number, number, number][] = [];
    for (const z of [z0, z1]) for (const [a, b] of [[0, 0], [1, 0], [0, 1], [1, 1]]) out.push([x + a * s, y + b * s, z]);
    return out;
  }

  private one(g: WebGL2RenderingContext, U: Prog['U'], t: Tile, i: number, frac: number, boost: number): number {
    const at = t.starts![i], total = t.starts![i + 1] - at;
    // (a fifth more than asked for: the last of them on their way out)
    const f = frac * 1.25, n = Math.min(total, Math.ceil(total * f));
    if (!n) return 0;
    g.vertexAttribPointer(0, 2, g.UNSIGNED_SHORT, true, 8, at * 8);
    g.vertexAttribIPointer(1, 4, g.UNSIGNED_BYTE, 8, at * 8 + 4);
    if (this.wearing) {
      g.bindBuffer(g.ARRAY_BUFFER, t.feetBuf!);
      g.vertexAttribPointer(2, 1, g.FLOAT, false, 4, at * 4);
      g.bindBuffer(g.ARRAY_BUFFER, t.buf!);
    }
    g.uniform1f(U('u_total'), total);
    g.uniform1f(U('u_frac'), f);
    g.uniform1f(U('u_boost'), boost);
    g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, n);
    return n;
  }

  private rise(zoom: number) {
    const t = Math.max(0, Math.min(1, (zoom - 13.7) / 0.8));
    return t * t * (3 - 2 * t);
  }

  get drawing(): boolean {
    return this.on && this.pictures === K && this.shown.length > 0;
  }

  /** onto the screen's target: their materials for the traced light, or lit here */
  draw(g: WebGL2RenderingContext, v: PlantView, deferred: boolean, setShadow: (U: Prog['U']) => void, shadowOff: number) {
    if (!this.drawing || !v.cam) return;
    const setUp = (ground: boolean) => {
      const { U } = this.prog(`${ground ? 'g' : 't'}${deferred ? 'd' : ''}`, VS, fsMain(`uniform float u_shadowOff;\n${this.shadowGlsl}`), `${ground ? '#define GROUND\n' : ''}${deferred ? '#define DEFERRED' : ''}`);
      g.uniformMatrix4fv(U('u_flat'), false, new Float32Array(v.flat));
      g.uniform3f(U('u_cam'), ...v.cam!);
      g.uniform4f(U('u_dir'), 0, 0, 0, 0);
      g.uniform3f(U('u_sun'), ...v.sun);
      g.uniform3f(U('u_haze'), ...v.haze);
      g.uniform1f(U('u_size'), 1 / TILES);
      g.uniform2f(U('u_tone'), ...this.tone);
      g.uniform1f(U('u_shadowOff'), shadowOff);
      const a = openLight(v.sun), b = openSun(v.sun);
      g.uniform3f(U('u_open'), a[0] + b[0], a[1] + b[1], a[2] + b[2]);
      const worn = this.wearing?.worn;
      if (this.wearing) this.behind = deferred ? 2 : 1;
      if (this.wearing) g.uniform4f(U('u_look'), 0, worn ? 1 : 0, v.half, v.sky);
      else g.uniform4f(U('u_look'), this.noted && this.photo ? 1 : 0, this.noted && this.radar && this.over ? 1 : 0, v.half, 0);
      g.uniform1f(U('u_edge'), this.edge);
      g.uniform1f(U('u_sky'), this.wearing ? 0 : v.sky);
      g.uniform1f(U('u_turn'), v.turn && (v.turn % 64) + 1);
      g.activeTexture(g.TEXTURE5);
      g.bindTexture(g.TEXTURE_2D, this.wearing || this.noted ? this.under : null);
      g.activeTexture(g.TEXTURE6);
      g.bindTexture(g.TEXTURE_2D, this.wearing ? worn! : this.noted ? this.over : null);
      if (!deferred) setShadow(U);
      this.bindPictures(g);
      return U;
    };
    // the squares in view and how much of each its size calls for, nearest first
    const list: { t: Tile; i: number; frac: number; d: number }[] = [];
    let sum = 0;
    for (const t of this.shown) {
      if (!this.can(t)) continue;
      const mpm = mpmAt(t.y);
      for (let i = 0; i < CHUNKS * CHUNKS; i++) {
        const n = t.starts![i + 1] - t.starts![i];
        if (!n) continue;
        const c = this.corners(t, i, v.origin, v.exag);
        if (outside(v.flat, c)) continue;
        const near = [Math.min(Math.max(v.cam[0], c[0][0]), c[3][0]), Math.min(Math.max(v.cam[1], c[0][1]), c[3][1]), Math.min(Math.max(v.cam[2], c[0][2]), c[4][2])];
        const d = Math.hypot(v.cam[0] - near[0], v.cam[1] - near[1], v.cam[2] - near[2]);
        // a 12 m tree there, in pixels (MapLibre's camera sees 36.87° up and down)
        const px = ((12 * mpm) / Math.max(d, 1e-12)) * v.half * 3;
        const frac = Math.min(1, Math.max(0.04, (px / 11) ** 1.3));
        list.push({ t, i, frac, d });
        sum += n * frac;
      }
    }
    // over the cap: fewer of the small ones everywhere
    this.ease = sum > this.most ? this.most / sum : 1;
    list.sort((a, b) => a.d - b.d);
    let U = setUp(false), last: Tile | null = null, drawn = 0;
    g.uniform1f(U('u_rise'), this.rise(v.zoom));
    for (const { t, i, frac } of list) {
      if (t !== last) {
        this.tileUniforms(g, U, t, v.origin, v.exag);
        g.uniform1f(U('u_hazeK'), 1 / (14000 * mpmAt(t.y)));
        g.bindVertexArray(t.vao!);
        g.bindBuffer(g.ARRAY_BUFFER, t.buf!);
        last = t;
      }
      const f = Math.max(0.01, frac * this.ease);
      drawn += this.one(g, U, t, i, f, Math.min(1.45, f ** -0.22));
    }
    this.counts.drawn = drawn;
    this.counts.ground = 0;
    if (this.grass > 0 && !this.wearing && v.zoom > 16.1) {
      U = setUp(true);
      this.counts.ground = this.drawGround(g, U, v);
    }
    this.unbind(g);
  }

  /** grass, ferns and flowers: three rings round the nearest ground in view, each coarser */
  private drawGround(g: WebGL2RenderingContext, U: Prog['U'], v: PlantView): number {
    const mpm = 1 / (EARTH * Math.cos(Math.atan(Math.sinh(Math.PI * (1 - 2 * v.origin[1])))));
    const cam = v.cam!, high = Math.max(20, (cam[2] - v.low) / mpm);
    // the ground is nearest at the bottom of the picture; the rings lie from there on inward
    const dx = -cam[0], dy = -cam[1], flat = Math.hypot(dx, dy) / mpm;
    const down = Math.atan2(flat, high) - 0.3218; // (half of what the camera sees)
    const first = high * Math.tan(Math.max(-0.5, Math.min(1.45, down)));
    const reach = Math.max(90, Math.min(420, (high + Math.max(0, first)) * 2.4));
    const on = Math.min(flat, first + reach * 0.45) / Math.max(flat, 1e-6);
    const mx = v.origin[0] + cam[0] + dx * on, my = v.origin[1] + cam[1] + dy * on;
    const rings = [
      { to: reach * 0.3, cell: 0.75, scale: 1 },
      { to: reach * 0.6, cell: 1.35, scale: 1.4 },
      { to: reach, cell: 2.4, scale: 1.9 },
    ];
    // (cells grow with the view, or a high camera would grow a million)
    const k = Math.max(1, reach / 260) / Math.sqrt(this.grass);
    g.uniform1f(U('u_rise'), Math.min(1, (v.zoom - 16.1) / 0.8));
    g.uniform1f(U('u_much'), 1);
    g.bindVertexArray(this.none);
    let total = 0;
    for (const t of this.shown) {
      if (!this.can(t) || !t.paint) continue;
      const side = 1 / TILES / mpmAt(t.y);
      const px = mx * TILES - t.x, py = my * TILES - t.y, far = reach / side;
      if (px < -far || py < -far || px > 1 + far || py > 1 + far) continue;
      if (!t.paintTex) {
        t.paintTex = tex(g, g.RGBA8, PAINT, PAINT, g.RGBA, g.UNSIGNED_BYTE, t.paint, g.LINEAR);
        this.repaint();
      }
      this.tileUniforms(g, U, t, v.origin, v.exag);
      g.uniform1f(U('u_hazeK'), 1 / (14000 * mpmAt(t.y)));
      g.activeTexture(g.TEXTURE4);
      g.bindTexture(g.TEXTURE_2D, t.paintTex);
      let inner = 0;
      for (const r of rings) {
        const n = Math.round(side / (r.cell * k)), to = r.to / side;
        const i0 = Math.max(0, Math.floor((px - to) * n)), i1 = Math.min(n, Math.ceil((px + to) * n));
        const j0 = Math.max(0, Math.floor((py - to) * n)), j1 = Math.min(n, Math.ceil((py + to) * n));
        if (i1 > i0 && j1 > j0) {
          g.uniform4i(U('u_cells'), i0, j0, i1 - i0, 0);
          g.uniform1f(U('u_cell'), 1 / n);
          g.uniform4f(U('u_ring'), px, py, inner, to);
          g.uniform1f(U('u_scale'), r.scale * Math.sqrt(k));
          g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, (i1 - i0) * (j1 - j0));
          total += (i1 - i0) * (j1 - j0);
        }
        // (a little under the ring before, whose edge thins out)
        inner = to * 0.86;
      }
    }
    return total;
  }

  /** the sun's view of them, into the buildings' shadow map (its own frame's matrix) */
  drawShadow(g: WebGL2RenderingContext, L: ArrayLike<number>, origin: [number, number], sun: [number, number, number], zoom: number, exag: number) {
    if (!this.drawing) return;
    const { U } = this.prog('s', VS, FS_DEPTH, '');
    g.uniformMatrix4fv(U('u_flat'), false, new Float32Array(L));
    g.uniform4f(U('u_dir'), sun[0], sun[1], Math.max(sun[2], 0), 1);
    g.uniform4f(U('u_look'), 0, 0, 0, 0);
    g.uniform1f(U('u_edge'), 0);
    g.uniform1f(U('u_size'), 1 / TILES);
    g.uniform1f(U('u_rise'), this.rise(zoom));
    this.bindPictures(g);
    this.squares(g, U, L, origin, exag, Math.min(1, this.most / 120000), 1);
    this.unbind(g);
  }

  /** from above, into the traced light's squares of heights. `cell`: theirs, in metres; `size` 2: the finest */
  drawTop(g: WebGL2RenderingContext, m: ArrayLike<number>, origin: [number, number], size: 0 | 1 | 2, cell: number, zoom: number, exag: number, base: number) {
    if (!this.drawing) return;
    const { U } = this.prog('top', VS_TOP, FS_TOP, '');
    g.uniformMatrix4fv(U('u_flat'), false, new Float32Array(m));
    g.uniform1f(U('u_z'), m[10]);
    g.uniform1f(U('u_size'), 1 / TILES);
    g.uniform1f(U('u_rise'), this.rise(zoom));
    g.uniform1f(U('u_least'), cell * 0.75);
    g.uniform2f(U('u_tone'), ...this.tone);
    const frac = [0.18, 0.55, 1][size];
    this.squares(g, U, m, origin, exag, frac, Math.min(1.6, frac ** -0.3), base);
    this.unbind(g);
  }

  private squares(g: WebGL2RenderingContext, U: Prog['U'], m: ArrayLike<number>, origin: [number, number], exag: number, frac: number, boost: number, base?: number) {
    for (const t of this.shown) {
      if (!this.can(t)) continue;
      let set = false;
      for (let i = 0; i < CHUNKS * CHUNKS; i++) {
        if (t.starts![i + 1] === t.starts![i] || outside(m, this.corners(t, i, origin, exag))) continue;
        if (!set) {
          set = true;
          this.tileUniforms(g, U, t, origin, exag);
          if (this.wearing && base !== undefined) g.uniform2f(U('u_worn'), this.behind, base);
          g.bindVertexArray(t.vao!);
          g.bindBuffer(g.ARRAY_BUFFER, t.buf!);
        }
        this.one(g, U, t, i, frac, boost);
      }
    }
  }

  private bindPictures(g: WebGL2RenderingContext) {
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D_ARRAY, this.colour);
    g.activeTexture(g.TEXTURE3);
    g.bindTexture(g.TEXTURE_2D_ARRAY, this.facing);
  }
  private unbind(g: WebGL2RenderingContext) {
    g.bindVertexArray(null);
    g.bindBuffer(g.ARRAY_BUFFER, null);
    for (const u of [6, 5, 4, 3, 2, 0]) {
      g.activeTexture(g.TEXTURE0 + u);
      g.bindTexture(g.TEXTURE_2D, null);
      g.bindTexture(g.TEXTURE_2D_ARRAY, null);
    }
  }
}

const NOWHERE = -1e5;
/** an elevation tile's height at x, y (0…1) */
function hill(h: Float32Array, x: number, y: number): number {
  const u = Math.max(0, Math.min(DEM_N - 1.001, x * DEM_N - 0.5)), v = Math.max(0, Math.min(DEM_N - 1.001, y * DEM_N - 0.5));
  const i = Math.floor(u), j = Math.floor(v), a = u - i, b = v - j, k = j * DEM_N + i;
  return (h[k] * (1 - a) + h[k + 1] * a) * (1 - b) + (h[k + DEM_N] * (1 - a) + h[k + DEM_N + 1] * a) * b;
}
/** leaves only the trees of closed woods */
function woods(r: PlantResult) {
  const d = r.plants!, out = new Uint8Array(d.length), starts = new Uint32Array(r.starts!.length);
  let n = 0;
  for (let c = 0; c + 1 < starts.length; c++) {
    for (let i = r.starts![c]; i < r.starts![c + 1]; i++) {
      const o = i * 8, x = Math.floor(((d[o] + d[o + 1] * 256) / 65536) * PAINT), y = Math.floor(((d[o + 2] + d[o + 3] * 256) / 65536) * PAINT);
      if (d[o + 4] >= KIND.bush || r.paint![(y * PAINT + x) * 4] < WOODS) continue;
      out.set(d.subarray(o, o + 8), n++ * 8);
    }
    starts[c + 1] = n;
  }
  r.plants = out.slice(0, n * 8);
  r.starts = starts;
}

function tex(g: WebGL2RenderingContext, f: number, w: number, h: number, fmt: number, type: number, d: ArrayBufferView<ArrayBuffer>, filter: number): WebGLTexture {
  const t = g.createTexture()!;
  g.activeTexture(g.TEXTURE0);
  g.bindTexture(g.TEXTURE_2D, t);
  g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
  g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  g.texImage2D(g.TEXTURE_2D, 0, f, w, h, 0, fmt, type, d);
  for (const p of [g.TEXTURE_MIN_FILTER, g.TEXTURE_MAG_FILTER]) g.texParameteri(g.TEXTURE_2D, p, filter);
  for (const p of [g.TEXTURE_WRAP_S, g.TEXTURE_WRAP_T]) g.texParameteri(g.TEXTURE_2D, p, g.CLAMP_TO_EDGE);
  g.bindTexture(g.TEXTURE_2D, null);
  return t;
}

/** mercator units per metre in a z14 row */
function mpmAt(y: number) {
  return 1 / (EARTH * Math.cos(Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / TILES)))));
}

/** none of a box in view */
function outside(m: ArrayLike<number>, pts: [number, number, number][]) {
  let l = 0, r = 0, b = 0, t = 0, n = 0;
  for (const [x, y, z] of pts) {
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12], cy = m[1] * x + m[5] * y + m[9] * z + m[13], cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (cx < -cw) l++;
    if (cx > cw) r++;
    if (cy < -cw) b++;
    if (cy > cw) t++;
    if (cw <= 0) n++;
  }
  const k = pts.length;
  return l === k || r === k || b === k || t === k || n === k;
}
