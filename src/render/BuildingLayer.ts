// 3D buildings with physically based materials (replaces MapLibre's fill-extrusion).
//
// Geometry: the OpenMapTiles `building` layer at zoom 14 (every building is there),
// fetched and extruded in workers (src/buildings/buildings.worker.ts). Walls carry their
// position along the wall and the wall's length, so the facade can be laid out per wall.
//
// Materials are procedural, per pixel, from a per-building seed: houses (render or brick,
// punched windows), offices (stone or concrete, window bands) and towers (glass curtain
// wall: coated glass, aluminium mullions, spandrel panels). Each part has an albedo,
// roughness, metalness and reflectance, shaded by src/render/pbr.ts: sun specular, the
// sky reflected in the glass, warm windows lit at night. Tagged OSM colours are used.
//
// Level of detail:
//  - geometry: each tile's buildings are stored largest first; a far tile (small on
//    screen) draws only the prefix that covers its big buildings;
//  - shading: where a window bay shrinks to a few pixels, the facade fades to its average
//    material (no shimmer, and the window maths is skipped entirely far off).
// Upscaler: on lower graphics tiers, while the camera moves, or when frames run long,
// the buildings render at a fraction of the resolution into their own colour + depth
// targets and are composited at full resolution with their depth, so terrain, clouds
// and everything else still sort against them.

import { Temporal, jitterAt } from './Temporal.ts';
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MlMap } from 'maplibre-gl';
import { globeView, mul } from './globe.ts';
import { GLSL_PBR } from './pbr.ts';
import { GLSL_ROOMS, roomPictures } from './rooms.ts';
import { mapEdge } from './CloudLayer.ts';
import { sunEcef, sunLocal } from '../sun.ts';
import type { Plants, PlantView } from './Plants.ts';
import { ALONE, type PhotoTiles } from '../photo/PhotoTiles.ts';
import type { BuildRequest, BuildResult } from '../buildings/buildings.worker.ts';
import type { MaterialRequest, MaterialResult } from '../buildings/materials.worker.ts';

const TZ = 14;
const STRIDE = 24;
const EARTH = 2 * Math.PI * 6371008.8;
const ELEV_W = 1024;

/** the photographs buildings are clad in (public/textures/buildings, CC0 from Poly Haven):
 * how wide each is in metres, and its average colour (linear) */
const CLAD: [string, number, number, number, number][] = [
  ['grey_roof_01', 4.5, 0.107, 0.104, 0.094],
  ['roof_slates_02', 3, 0.295, 0.253, 0.19],
  ['grey_roof_tiles_02', 3, 0.193, 0.202, 0.198],
  ['roof_09', 3.2, 0.255, 0.188, 0.127],
  ['clay_roof_tiles_02', 2.8, 0.314, 0.083, 0.022],
  ['box_profile_metal_sheet', 2, 0.145, 0.015, 0.005],
  ['corrugated_iron_02', 2.7, 0.097, 0.096, 0.08],
  ['bitumen', 12, 0.039, 0.033, 0.03],
  ['tarred_gravel', 3, 0.048, 0.041, 0.033],
  ['brick_wall_006', 3, 0.436, 0.191, 0.097],
  ['red_brick_03', 1.2, 0.152, 0.097, 0.077],
  ['brick_wall_10', 1.9, 0.064, 0.037, 0.026],
  ['yellow_bricks', 1.6, 0.334, 0.277, 0.168],
  ['white_stucco', 2, 0.685, 0.656, 0.635],
  ['weathered_plank_siding', 1.57, 0.07, 0.044, 0.028],
  ['concrete_wall_008', 2.7, 0.27, 0.24, 0.162],
  ['rectangular_facade_tiles', 2, 0.096, 0.09, 0.076],
];
const VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_xy;
layout(location = 1) in vec2 a_zh;
layout(location = 2) in vec4 a_n;
layout(location = 3) in vec2 a_wall;
layout(location = 4) in vec2 a_b;
layout(location = 5) in vec4 a_col;
uniform mat4 u_flat;
uniform vec2 u_tile;     // tile origin − view origin (mercator)
uniform float u_tscale;  // mercator units per tile unit
uniform float u_mpm;     // mercator units per metre
uniform float u_mpu;     // metres per tile unit
uniform float u_hk;      // heights (they rise out of the ground zooming in)
uniform highp sampler2D u_elev;
uniform int u_terrain;
out vec3 v_pos;
out vec3 v_n;
out vec2 v_wall;
out float v_z;
out vec2 v_roof;
flat out vec4 v_info;    // kind, seed, top (m), tagged colour?
flat out vec3 v_col;
out float v_gz;     // the building's ground (mercator z)
void main() {
  vec3 n = a_n.xyz / 127.0;
  float z = a_zh.x * 0.1;
  float zz = z * u_hk;
  float g = 0.0;
  if (u_terrain == 1) {
    int i = int(a_b.x + 0.5);
    g = texelFetch(u_elev, ivec2(i % ${ELEV_W}, i / ${ELEV_W}), 0).r;
    // walls reach into a slope (as MapLibre's own extrusions do)
    if (n.z < 0.5 && a_zh.x < 0.5) zz -= 10.0;
  }
  vec3 off = vec3(u_tile + a_xy * u_tscale, (zz + g) * u_mpm);
  gl_Position = u_flat * vec4(off, 1.0);
  v_pos = off;
  v_n = n;
  v_wall = a_wall * 0.1;
  v_z = z;
  v_roof = a_xy * u_mpu;
  v_info = vec4(a_n.w, a_b.y / 65535.0, a_zh.y * 0.1, a_col.a);
  v_col = a_col.rgb;
  v_gz = g * u_mpm;
}`;

/** sun shadows from the buildings' shadow map (4 filtered taps), fading out at its edge */
export const GLSL_SHADOW = `
uniform highp sampler2DShadow u_shadow;
uniform mat4 u_light;
uniform int u_shadowOn;
uniform float u_sTexel;  // 1 / shadow-map size
float shadowAt(vec3 p) {
  if (u_shadowOn == 0) return 1.0;
  vec4 lp = u_light * vec4(p, 1.0);
  float e = max(abs(lp.x), abs(lp.y));
  if (e >= 1.0 || lp.z >= 1.0) return 1.0;
  vec3 c = lp.xyz * 0.5 + 0.5;
  float o = u_sTexel * 0.7;
  float s = texture(u_shadow, c + vec3(-o, -o, 0.0)) + texture(u_shadow, c + vec3(o, -o, 0.0))
          + texture(u_shadow, c + vec3(-o, o, 0.0)) + texture(u_shadow, c + vec3(o, o, 0.0));
  return mix(s * 0.25, 1.0, smoothstep(0.85, 1.0, e));
}`;

const GLSL_STYLE = `
// A building's facade: its wall, the grid of windows (fractions of a bay × floor), how deep
// they're set in, the frames, the glass and what lights the rooms at night.
struct Style {
  vec3 wall; float wRough; float wMetal;
  float floorH; float bayW; vec4 win; float reveal;
  vec3 frame; float frameMetal; float mull;
  vec3 tint; float f0; float trans; float curtain; float brick;
  float litP; vec3 lamp; float byFloor; int clad; // (which photograph the wall is clad in: CLAD)
};
Style styleFor(int kind, float seed) {
  Style st;
  float r = fract(seed * 7.13), j = fract(seed * 3.77);
  vec3 warmL = vec3(1.0, 0.7, 0.4), coolL = vec3(1.0, 0.94, 0.82);
  st.wRough = 0.85; st.wMetal = 0.0; st.reveal = 0.15; st.frame = vec3(0.6); st.frameMetal = 0.0; st.mull = 1.0;
  st.tint = vec3(1.0); st.f0 = 0.045; st.trans = 0.85; st.curtain = 0.0; st.brick = 0.0;
  st.clad = -1;
  st.litP = 0.35; st.lamp = coolL; st.byFloor = 1.0;
  st.floorH = 3.7; st.bayW = 2.8; st.win = vec4(0.2, 0.8, 0.3, 0.86); st.wall = vec3(0.5);
  if (kind == 0) {
    // houses and low blocks: punched sash windows in brick, render or siding
    st.floorH = 3.0; st.bayW = 3.4; st.win = vec4(0.3, 0.7, 0.32, 0.8); st.reveal = 0.12; st.mull = 2.0;
    st.frame = vec3(0.7, 0.69, 0.66); st.litP = 0.42; st.lamp = warmL; st.byFloor = 0.0;
    if (r < 0.3) { st.wall = mix(vec3(0.30, 0.10, 0.06), vec3(0.36, 0.17, 0.10), j); st.brick = 1.0; st.clad = j < 0.4 ? 9 : j < 0.8 ? 10 : 11; }
    else if (r < 0.5) { st.wall = mix(vec3(0.42, 0.30, 0.17), vec3(0.50, 0.40, 0.26), j); st.brick = 1.0; st.clad = 12; }
    else if (r < 0.8) { st.wall = mix(vec3(0.56, 0.52, 0.44), vec3(0.66, 0.63, 0.56), j); st.wRough = 0.9; st.clad = 13; }
    else { st.wall = mix(vec3(0.36, 0.38, 0.40), vec3(0.50, 0.50, 0.48), j); st.wRough = 0.6; st.clad = 14; }
  } else if (kind == 1) {
    if (r < 0.3) {        // limestone, punched windows in bronze frames
      st.wall = mix(vec3(0.48, 0.43, 0.34), vec3(0.60, 0.56, 0.47), j); st.reveal = 0.25; st.clad = 15;
      st.frame = vec3(0.05, 0.045, 0.04); st.frameMetal = 1.0; st.mull = 2.0;
    } else if (r < 0.55) { // brick loft, big steel windows
      st.wall = mix(vec3(0.24, 0.10, 0.06), vec3(0.33, 0.16, 0.10), j); st.brick = 1.0; st.clad = j < 0.6 ? 10 : 11; st.floorH = 4.0; st.bayW = 3.0;
      st.win = vec4(0.16, 0.84, 0.22, 0.88); st.reveal = 0.3; st.frame = vec3(0.04); st.mull = 3.0; st.lamp = warmL;
    } else if (r < 0.8) { // concrete frame, ribbon windows
      st.wall = mix(vec3(0.34, 0.33, 0.31), vec3(0.48, 0.47, 0.44), j); st.clad = 15; st.win = vec4(0.05, 0.95, 0.38, 0.92); st.reveal = 0.18;
      st.frame = vec3(0.55, 0.56, 0.58); st.frameMetal = 1.0; st.mull = 2.0; st.bayW = 3.2;
    } else {              // glass ribbons over panels
      st.wall = mix(vec3(0.20, 0.21, 0.22), vec3(0.42, 0.42, 0.40), j); st.clad = 16; st.win = vec4(0.02, 0.98, 0.33, 0.96); st.reveal = 0.05;
      st.tint = vec3(0.75, 0.88, 0.85); st.f0 = 0.08; st.trans = 0.6; st.frame = vec3(0.3); st.frameMetal = 1.0; st.bayW = 1.6;
    }
  } else {
    st.floorH = 3.9; st.bayW = 1.5;
    if (r < 0.35) {       // blue-green curtain wall
      st.wall = vec3(0.5, 0.52, 0.55); st.wMetal = 1.0; st.wRough = 0.35; st.win = vec4(0.04, 0.96, 0.24, 1.0); st.reveal = 0.03; st.curtain = 1.0;
      st.tint = mix(vec3(0.55, 0.72, 0.85), vec3(0.55, 0.8, 0.72), j); st.f0 = 0.13; st.trans = 0.45; st.frame = st.wall; st.frameMetal = 1.0;
    } else if (r < 0.55) { // dark steel, bronze glass
      st.wall = vec3(0.03, 0.03, 0.033); st.wRough = 0.45; st.bayW = 3.0; st.floorH = 3.8; st.win = vec4(0.1, 0.9, 0.2, 0.94);
      st.reveal = 0.12; st.tint = vec3(0.6, 0.48, 0.34); st.f0 = 0.10; st.trans = 0.45; st.frame = vec3(0.04); st.frameMetal = 1.0; st.mull = 2.0;
    } else if (r < 0.8) { // stone grid
      st.wall = mix(vec3(0.46, 0.44, 0.40), vec3(0.62, 0.6, 0.55), j); st.clad = 16; st.bayW = 1.8; st.floorH = 3.5; st.win = vec4(0.16, 0.84, 0.28, 0.88);
      st.reveal = 0.25; st.frame = vec3(0.3); st.frameMetal = 1.0;
    } else {              // silver reflective glass
      st.wall = vec3(0.6, 0.62, 0.64); st.wMetal = 1.0; st.wRough = 0.3; st.win = vec4(0.03, 0.97, 0.22, 1.0); st.reveal = 0.02; st.curtain = 1.0;
      st.tint = vec3(0.8, 0.82, 0.84); st.f0 = 0.25; st.trans = 0.3; st.frame = st.wall; st.frameMetal = 1.0;
    }
  }
  st.wall *= 0.8; // (weathered: real facades are darker than their swatches)
  return st;
}
`;

const FS = `#version 300 es
precision highp float;
precision highp sampler2DShadow;
precision highp sampler2DArray;
in vec3 v_pos;
in vec3 v_n;
in vec2 v_wall;
in float v_z;
in vec2 v_roof;
flat in vec4 v_info;
flat in vec3 v_col;
in float v_gz;
uniform vec3 u_cam;      // camera, flat frame
uniform int u_camOk;
uniform vec3 u_sun;      // toward the sun (east, north, up)
uniform vec3 u_haze;     // linear horizon colour
uniform float u_hazeK;   // per mercator unit
uniform float u_sWorld;  // a shadow-map texel (mercator)
uniform mat4 u_flat;
uniform float u_mpm;
uniform sampler2D u_cap;  // the map as drawn under the buildings (imagery, night, sea), mipmapped
uniform int u_capOk;
uniform sampler2DArray u_cladA;  // colour · metalness
uniform sampler2DArray u_cladB;  // facing x, y · roughness · crevices
uniform int u_cladOk;            // a bit for each that's there
const vec4 CLAD[${CLAD.length}] = vec4[](${CLAD.map((c) => `vec4(${[c[2], c[3], c[4], c[1]].map((v) => v.toFixed(3)).join()})`).join(',')});
#ifdef DEFERRED
layout(location = 0) out vec4 o_emit;  // its own light · 1
// (o_nrm: facing · √F0, the glass's own where there is some · how much of it is glass)
layout(location = 1) out vec4 o_sun;   // the sun's, unshadowed · roughness
layout(location = 2) out vec4 o_alb;   // √ diffuse colour · crevices
layout(location = 3) out vec4 o_nrm;   // which way it faces (octahedral) · √ reflectance
#else
out vec4 frag;
#endif
${GLSL_PBR}
${GLSL_SHADOW}

float h1(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h1(i), h1(i + vec2(1.0, 0.0)), f.x), mix(h1(i + vec2(0.0, 1.0)), h1(i + vec2(1.0, 1.0)), f.x), f.y);
}
// a pulse train ([a, b] in every unit), box-filtered over the pixel's width w: exact
// coverage however small the pattern gets, so window grids neither alias nor vanish
float pulseI(float x, float a, float b) { return floor(x) * (b - a) + clamp(fract(x), a, b) - a; }
float fpulse(float x, float a, float b, float w) {
  w = max(w, 1e-4);
  return (pulseI(x + 0.5 * w, a, b) - pulseI(x - 0.5 * w, a, b)) / w;
}
Material mk(vec3 a, float r, float mt) {
  Material m;
  m.albedo = a; m.rough = r; m.metal = mt; m.f0 = vec3(0.04); m.emit = vec3(0.0); m.ao = 1.0;
  return m;
}
Material mixMat(Material a, Material b, float t) {
  Material m;
  m.albedo = mix(a.albedo, b.albedo, t);
  m.rough = mix(a.rough, b.rough, t);
  m.metal = mix(a.metal, b.metal, t);
  m.f0 = mix(a.f0, b.f0, t);
  m.emit = mix(a.emit, b.emit, t);
  m.ao = mix(a.ao, b.ao, t);
  return m;
}

// the map under a point on the ground: its colour on screen before the buildings went on
// (w = 0 where that's off screen)
vec4 capAt(vec3 p, float lod) {
  if (u_capOk == 0) return vec4(0.0);
  vec4 c = u_flat * vec4(p, 1.0);
  if (c.w <= 0.0) return vec4(0.0);
  vec2 uv = c.xy / c.w * 0.5 + 0.5;
  vec2 e = min(uv, 1.0 - uv);
  float k = smoothstep(0.0, 0.03, min(e.x, e.y));
  return vec4(textureLod(u_cap, clamp(uv, 0.0, 1.0), lod).rgb, k);
}
float lumOf(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

${GLSL_STYLE}
${GLSL_ROOMS}
/** a photographed surface: its colour against its average, and everything else as it is */
struct Clad { vec3 k; float metal; vec3 n; float rough; float ao; float on; };
Clad cladAt(int i, vec2 uv, vec2 dx, vec2 dy) {
  Clad c;
  c.k = vec3(1.0); c.metal = 0.0; c.n = vec3(0.0, 0.0, 1.0); c.rough = 0.85; c.ao = 1.0; c.on = 0.0;
  if (i < 0 || (u_cladOk >> i & 1) == 0) return c;
  float s = 1.0 / CLAD[i].w;
  vec4 a = textureGrad(u_cladA, vec3(uv * s, float(i)), dx * s, dy * s), b = textureGrad(u_cladB, vec3(uv * s, float(i)), dx * s, dy * s);
  c.k = min(a.rgb / CLAD[i].rgb, vec3(4.0));
  c.metal = a.a;
  c.n = vec3(b.xy * 2.0 - 1.0, 0.0);
  c.n.z = sqrt(max(0.05, 1.0 - dot(c.n.xy, c.n.xy)));
  c.rough = b.z; c.ao = b.w; c.on = 1.0;
  return c;
}
void main() {
  float glass = 0.0, glassF = 0.04;
  int kind = int(v_info.x + 0.5);
  bool pitched = kind > 3;
  kind &= 3;
  float seed = v_info.y;
  float top = v_info.z;
  bool tagged = v_info.w > 0.5;
  // not every tower is glass, nor every mid-rise masonry
  float pickK = fract(seed * 13.71);
  if (kind == 2 && pickK < 0.4) kind = 1;
  else if (kind == 1 && pickK < 0.18) kind = 2;
  float day = smoothstep(-0.1, 0.06, u_sun.z), night = 1.0 - day;
  vec3 n = normalize(v_n);
  vec3 v = vec3(0.0, 0.0, 1.0);
  if (u_camOk == 1) {
    vec3 d = u_cam - v_pos;
    v = normalize(vec3(d.x, -d.y, d.z));
  }
  bool roof = n.z > 0.35;
  // where on its photograph (metres), and how fast that changes
  vec2 cuv = !roof ? vec2(v_wall.x, v_z) : pitched ? v_wall : v_roof;
  vec2 cdx = dFdx(cuv), cdy = dFdy(cuv);
  cuv += floor(vec2(fract(seed * 91.7), fract(seed * 57.3)) * 40.0);
  if (!roof && dot(n, v) < 0.0) n = -n; // (the inner face of a parapet)
  float sunVis = shadowAt(v_pos + vec3(n.x, -n.y, n.z) * u_sWorld * 1.5);
  float localVis = 1.0;

  Material m;
  vec4 roofImg = vec4(0.0);
  if (roof) {
    // pitched: shingles, slates, tiles or sheet metal; flat: tar, gravel, or a pale membrane
    float r = fract(seed * 5.31), j = fract(seed * 23.9);
    bool sheet = pitched && (n.z > 0.965 || r > 0.88);
    int i = sheet ? (j < 0.55 ? 5 : 6) : pitched ? (r < 0.46 ? 0 : r < 0.56 ? 1 : r < 0.7 ? 2 : r < 0.8 ? 3 : 4) : r < 0.35 ? 13 : r < 0.68 ? 8 : 7;
    vec3 a = CLAD[i].rgb;
    if (sheet) {
      float p = fract(seed * 41.3);
      a = p < 0.3 ? vec3(0.42, 0.43, 0.44) : p < 0.5 ? vec3(0.23, 0.24, 0.25) : p < 0.65 ? vec3(0.2, 0.05, 0.035) : p < 0.8 ? vec3(0.06, 0.13, 0.09) : p < 0.9 ? vec3(0.07, 0.1, 0.16) : vec3(0.2, 0.15, 0.1);
    } else if (pitched) a *= mix(0.7, 1.25, j) * mix(vec3(1.06, 1.0, 0.92), vec3(0.96, 1.0, 1.05), fract(seed * 3.9));
    else if (i == 13) a *= 0.65;
    else a *= 1.0 + 1.6 * j;
    // in the tones the map has there: a flat roof is all but the one photographed from above,
    // a pitched one keeps more of what it's made of
    roofImg = capAt(vec3(v_pos.xy, v_gz), pitched ? 2.5 : 0.6 + 2.5 * smoothstep(30.0, 150.0, top));
    vec3 ai = toLinear(roofImg.rgb) * 1.8;
    float li = clamp(lumOf(ai), 0.03, 0.55), keep = pitched ? 0.4 : 0.75;
    a = mix(a, mix(a * (li / max(lumOf(a), 1e-3)), ai / max(lumOf(ai), 1e-3) * li, pitched ? 0.35 : 0.7), keep * roofImg.w * day);
    Clad c = cladAt(i, cuv, cdx, cdy);
    float bl = vnoise(v_roof * 0.12 + seed * 9.0), stain = pitched ? 0.0 : smoothstep(0.62, 0.8, vnoise(v_roof * 0.05 + seed * 4.0));
    m = mk(a * c.k * (0.88 + 0.24 * bl) * (1.0 - 0.25 * stain), clamp(c.rough + (sheet ? -0.08 : 0.0), 0.2, 1.0), max(c.metal, sheet && fract(seed * 41.3) < 0.5 ? 0.3 : 0.0));
    m.ao = c.ao;
    if (pitched) {
      vec3 T = normalize(vec3(-n.y, n.x, 0.0));
      n = normalize(T * c.n.x + cross(n, T) * c.n.y + n * c.n.z);
      roofImg = vec4(0.0);
    } else {
      n = normalize(vec3(c.n.xy, c.n.z));
      roofImg.rgb *= pow(clamp(lumOf(c.k), 0.3, 2.0), 0.3);
    }
  } else {
    vec3 T = normalize(vec3(v_n.y, -v_n.x, 0.0)); // along the wall (u grows this way)
    vec3 N = normalize(vec3(n.xy, 0.0));
    Style st = styleFor(kind, seed);
    if (tagged) {
      // OSM's building:colour is a mapper's word for the whole look ("blue" for a glass
      // tower): toned down, it paints masonry and tints glass
      vec3 tc = toLinear(v_col);
      float tl = dot(tc, vec3(0.2126, 0.7152, 0.0722));
      tc = mix(vec3(tl), tc, 0.5);
      if (st.curtain > 0.5 || st.wMetal > 0.5 || st.wall.r < 0.06) {
        st.tint = mix(st.tint, tc / max(max(tc.r, tc.g), max(tc.b, 1e-3)), 0.6);
        st.wall = mix(st.wall, tc, 0.35);
      } else {
        st.wall = clamp(tc, vec3(0.04), vec3(0.7));
      }
    }
    // the wall takes the colour of its own footprint in the imagery (a few metres in),
    // blurred: hue fully, brightness halfway, so the city keeps the imagery's tones
    {
      vec3 Nf = vec3(N.x, -N.y, 0.0);
      vec4 fc = capAt(vec3(v_pos.xy - Nf.xy * 4.0 * u_mpm, v_gz), 3.5);
      if (fc.w > 0.0) {
        vec3 ai = toLinear(fc.rgb) * 1.8;
        float li = lumOf(ai), ls = lumOf(st.wall);
        vec3 hue = ai / max(li, 1e-3);
        float L = mix(ls, clamp(li, 0.05, 0.6), 0.85 * day);
        st.wall = mix(st.wall, clamp(hue * L, 0.0, 0.9), 0.85 * fc.w);
      }
    }
    float u = v_wall.x, len = v_wall.y, z = v_z;
    float pfu = max(fwidth(u), 1e-4), pfz = max(fwidth(z), 1e-4);
    float pf = max(pfu, pfz); // metres per pixel
    float nearK = 1.0 - smoothstep(0.07, 0.2, pf);

    // weathering: patchy, rain streaks under the windows, grime at the foot
    float big = vnoise(vec2(u * 0.07, z * 0.045) + seed * 61.0);
    float streak = vnoise(vec2(u * 1.3, z * 0.03) + seed * 17.0);
    vec3 wallA = st.wall * (0.88 + 0.24 * big) * (1.0 - 0.16 * (streak - 0.5) * (1.0 - smoothstep(0.3, 0.6, pf)))
      * mix(0.72, 1.0, smoothstep(0.0, 2.5, z));
    Clad clad = cladAt(st.clad, cuv, cdx, cdy);
    // (dark mortar and pale bricks average to the wall's own colour)
    wallA *= mix(vec3(1.0), clad.k, 0.85);
    Material wallM = mk(wallA, mix(st.wRough, clad.rough, clad.on), max(st.wMetal, clad.metal));
    wallM.ao = clad.ao;

    // shopfronts along the street, then the floors
    bool store = kind > 0 && top > 10.0;
    float gH = store ? 4.6 : 0.0;
    float cw, ch, cx, cy;
    vec4 rc = st.win;
    float rev = st.reveal, mullN = st.mull, litP = st.litP;
    vec3 frameC = st.frame;
    bool ground = z < gH;
    if (ground) {
      float nb = max(1.0, floor(len / 6.0 + 0.5));
      cw = len / nb; ch = gH; cx = u / cw; cy = z / ch;
      rc = vec4(0.05, 0.95, 0.1, 0.86); rev = 0.12; mullN = 2.0; frameC = vec3(0.04);
    } else {
      float nb = max(1.0, floor(len / st.bayW + 0.5));
      cw = len / nb; ch = st.floorH; cx = u / cw; cy = (z - gH) / ch;
    }
    vec2 cid = floor(vec2(cx, cy)) + (ground ? vec2(0.0, -50.0) : vec2(0.0));
    vec2 f = fract(vec2(cx, cy));
    float wxx = fpulse(cx, rc.x, rc.y, pfu / cw), wyy = fpulse(cy, rc.z, rc.w, pfz / ch);
    float win = wxx * wyy;
    float par = 1.0 + 0.1 * mod(floor(seed * 65535.0 + 0.5), 5.0);
    if (kind == 0 && !pitched) par *= 0.5;
    bool parapet = z > top + 0.02 && !pitched;
    bool crown = kind == 2 && top > 60.0 && z > top - 4.0 && !parapet;
    if (len < 1.5 || z > top - 0.5 || z < 0.3) win = 0.0;

    float gk = 1.0, spandrel = 0.0; // how much of a window, and of what's between them, is glass
    // between the windows: wall, or on a curtain wall the spandrel glass and the mullions
    if (st.curtain > 0.5 && !ground && !parapet && !crown) {
      Material sp = mk(st.tint * 0.1, 0.12, 0.0);
      sp.f0 = vec3(st.f0) * 0.9;
      spandrel = clamp(wxx * (1.0 - wyy) / max(1.0 - win, 1e-3), 0.0, 1.0);
      wallM = mixMat(wallM, sp, spandrel);
    }
    if (parapet) {
      wallM.albedo *= 1.05;
      if (z > top + par - 0.12) wallM = mk(vec3(0.32), 0.4, 0.6); // metal coping
    } else if (crown) {
      // mechanical floor: louvres
      float lv = fpulse(z / 0.2, 0.0, 0.5, pfz / 0.2);
      wallM = mk(mix(vec3(0.05), vec3(0.3), lv), 0.45, 0.8);
    }

    // the window: glass, with the room behind it
    float cellPx = min(cw, ch) / pf;
    float cellK = smoothstep(3.0, 6.0, cellPx);
    // (narrow panes: a few to a room)
    float wide = cw < 2.2 ? 3.0 : cw < 2.9 ? 2.0 : 1.0;
    vec2 rid = vec2(floor(cid.x / wide), cid.y);
    int what = ground ? 2 : kind == 0 || (kind == 1 && fract(seed * 23.7) < 0.45) ? 0 : 1;
    float rl = h1(rid * 1.37 + seed * 17.0);
    float lit = st.byFloor > 0.5 ? step(h1(vec2(cid.y, seed * 37.0)), litP * 1.3) * step(0.18, rl) : step(rl, litP);
    if (ground) lit = step(rl, 0.8);
    float NoV = max(dot(n, v), 1e-3);
    float Fg = st.f0 + (1.0 - st.f0) * pow(1.0 - NoV, 5.0);
    float roomV = 0.5 + 0.9 * h1(rid + seed * 3.3);
    st.lamp = mix(st.lamp, bulbOf(what, fract(seed * 77.7)), 0.4 * (1.0 - cellK));
    st.lamp = mix(st.lamp, bulbOf(what, st.byFloor > 0.5 && !ground ? h1(vec2(cid.y, seed * 91.0)) : h1(rid * 2.9 + seed * 5.0)), cellK * 0.8);
    vec3 dayIn = vec3(0.022, 0.021, 0.02) * day;
    vec3 litIn = st.lamp * 0.4;
    vec3 glassF0 = vec3(st.f0) * mix(vec3(1.0), st.tint, 0.5);
    vec3 tr = st.tint * st.trans * (1.0 - Fg);
    Material gFar = mk(vec3(0.0), 0.05, 0.0);
    gFar.f0 = glassF0;
    // (lit windows are bright points on a dark wall: their average in linear light reads far
    // brighter than the same wall seen close, so the far average is matched by eye)
    gFar.emit = (dayIn + litIn * (ground ? 0.8 : litP) * 0.3 * night) * tr;
    Material gMid = gFar;
    gMid.emit = (dayIn * roomV + litIn * lit * night * roomV) * tr;
    Material openM = mixMat(gFar, gMid, cellK);

    if (nearK > 0.0 && win > 0.0) {
      // in the wall's own frame: along it, up, out of it
      vec3 dr = -v;
      vec3 dt = vec3(dot(dr, T), dr.z, dot(dr, N));
      float dz = max(-dt.z, 0.03);
      vec2 pc = f * vec2(cw, ch);
      vec4 rm = rc * vec4(cw, cw, ch, ch);
      // the glass sits rev metres back in the wall: where the ray meets it
      vec2 q = pc + rev * dt.xy / dz;
      float ox = max(rm.x - q.x, q.x - rm.y), oy = max(rm.z - q.y, q.y - rm.w);
      Material near;
      if (max(ox, oy) > 0.0 && rev > 0.04) {
        // the reveal: jambs, sill and head, in the wall's material
        near = wallM;
        near.ao = 0.7;
        gk = 1.0 - nearK;
        vec3 rn = ox > oy ? (q.x < rm.x ? T : -T) : (q.y < rm.z ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 0.0, -1.0));
        if (nearK * win > 0.5) n = rn;
      } else {
        // reveal's shadow on the glass
        vec3 sT = vec3(dot(u_sun, T), u_sun.z, dot(u_sun, N));
        if (sT.z > 0.01) {
          vec2 o = q + rev * sT.xy / sT.z;
          localVis = mix(1.0, step(rm.x, o.x) * step(o.x, rm.y) * step(rm.z, o.y) * step(o.y, rm.w), nearK * win);
        }
        // the room: a box behind the glass, traced (interior mapping)
        float ceilH = ch - 0.35;
        vec2 rq = vec2(q.x + (cid.x - rid.x * wide) * cw, q.y);
        vec3 ph = roomLook(rq, vec2(cw * wide, ceilH), vec3(dt.xy, dz), roomFor(what, h1(rid * 3.1 + seed * 11.0)), pf);
        vec3 room = ph * (vec3(0.016, 0.0155, 0.015) * day + st.lamp * lit * night * 0.42 * roomV);
        // blinds, partly drawn
        float hasB = step(h1(cid * 3.7 + seed), 0.4);
        float bl = (0.15 + 0.75 * h1(cid * 5.3 + seed)) * (rm.w - rm.z);
        float blind = hasB * step(rm.w - bl, q.y);
        near = mk(vec3(0.55, 0.52, 0.46) * st.trans * blind, 0.04 + 0.03 * h1(cid), 0.0);
        near.f0 = glassF0;
        near.emit = (room * (1.0 - blind) + st.lamp * 0.14 * lit * night * blind) * tr;
        // frames and glazing bars
        float edge = min(min(q.x - rm.x, rm.y - q.x), min(q.y - rm.z, rm.w - q.y));
        float mx = (q.x - rm.x) / (rm.y - rm.x) * mullN;
        float dm = abs(fract(mx + 0.5) - 0.5) * (rm.y - rm.x) / mullN;
        float fW = 0.055;
        float fr = 1.0 - smoothstep(fW - pf, fW + pf, min(edge, dm));
        near = mixMat(near, mk(frameC, 0.4, st.frameMetal), fr);
        gk = 1.0 - fr * nearK;
      }
      openM = mixMat(openM, near, nearK);
    }
    m = mixMat(wallM, openM, win);
    if (win < 0.5 && !parapet && !crown) n = normalize(T * clad.n.x * (dot(n, N) < 0.0 ? -1.0 : 1.0) + vec3(0.0, 0.0, 1.0) * clad.n.y + n * clad.n.z);
#ifdef DEFERRED
    glass = win * gk + (1.0 - win) * spandrel;
    // (coated, as city glass mostly is: clearer mirrors than bare panes)
    glassF = min(st.f0 * 2.0 + 0.09, 0.55);
#else
    m.ao *= mix(0.5, 1.0, smoothstep(0.0, 3.0, z)) * mix(0.82, 1.0, smoothstep(0.0, 18.0, z));
#endif
  }
#ifdef DEFERRED
  // (the light arriving is worked out by src/render/SceneLight.ts)
  vec3 F0 = mix(m.f0, m.albedo, m.metal);
  float f0 = glass > 0.004 ? glassF : max(F0.r, max(F0.g, F0.b));
  vec3 q = n / (abs(n.x) + abs(n.y) + abs(n.z));
  if (q.z < 0.0) q.xy = (1.0 - abs(q.yx)) * vec2(q.x < 0.0 ? -1.0 : 1.0, q.y < 0.0 ? -1.0 : 1.0);
  o_emit = vec4(m.emit, 1.0);
  o_sun = vec4(pbrSunlit(m, n, v, u_sun) * localVis, m.rough);
  o_alb = vec4(sqrt(clamp(m.albedo * (1.0 - m.metal), 0.0, 1.0)), m.ao);
  o_nrm = vec4(q.xy * 0.5 + 0.5, sqrt(clamp(f0, 0.0, 1.0)), glass);
#else
  pbrSunVis = sunVis * localVis;
  vec3 c = pbrShade(m, n, v, u_sun);
  // exposure: the buildings sit on satellite imagery, which is photographed darker than
  // the eye sees a street; matched to it (the lit windows at night keep their glow)
  c = (c - m.emit) * 0.7 + m.emit;
  vec3 col = pbrDisplay(c);
  // graded as the imagery layer is (raster saturation −0.2, brightness max 0.72)
  col = mix(vec3(lumOf(col)), col, 0.85) * 0.92;
  if (roofImg.w > 0.0) {
    // the roof is the imagery itself, darkened where our shadows fall on it
    vec3 r = roofImg.rgb * mix(1.0, 0.45, (1.0 - pbrSunVis) * day);
    col = mix(col, r, roofImg.w);
  }
  // haze with distance, as MapLibre's fog does to the ground
  if (u_camOk == 1) {
    float fog = 1.0 - exp(-length(u_cam - v_pos) * u_hazeK);
    col = mix(col, pbrDisplay(u_haze), fog * 0.6 * (1.0 - roofImg.w)); // (the imagery has its own)
  }
  frag = vec4(col, 1.0);
#endif
}`;

/** from straight above, for the traced light: how high the building and its ground are (m), and its walls' colour */
const FS_TOP = `#version 300 es
precision highp float;
in vec3 v_pos;
flat in vec4 v_info;
flat in vec3 v_col;
in float v_gz;
uniform float u_mpmC;
layout(location = 0) out vec4 o_h;
layout(location = 1) out vec4 o_wall;  // √ colour · 0.6 masonry, 1 glass
layout(location = 2) out vec4 o_glow;  // √ what its windows send out by night, on the whole
${GLSL_STYLE}
void main() {
  int kind = int(v_info.x + 0.5);
  kind &= 3;
  float pickK = fract(v_info.y * 13.71);
  if (kind == 2 && pickK < 0.4) kind = 1;
  else if (kind == 1 && pickK < 0.18) kind = 2;
  Style st = styleFor(kind, v_info.y);
  // (as much of the wall as isn't window; a glass tower throws back little but reflections)
  vec3 c = mix(st.wall * (st.wMetal > 0.5 ? 0.25 : 0.7), st.tint * 0.08, st.curtain * 0.6);
  if (v_info.w > 0.5) c = mix(c, pow(v_col, vec3(2.2)), 0.4);
  o_h = vec4(v_pos.z / u_mpmC, v_gz / u_mpmC, 0.0, 1.0);
  o_wall = vec4(sqrt(clamp(c, 0.0, 1.0)), st.curtain > 0.5 ? 1.0 : 0.6);
  o_glow = vec4(sqrt(st.lamp * st.litP * 0.16), 1.0);
}`;

/** the shadow map: depth only */
const FS_DEPTH = `#version 300 es
precision mediump float;
void main() {}`;

/** shadows on the ground: a grid over the shadow map's area (draped on terrain), drawn as
 * premultiplied black into the buildings' own target (MAX-blended: never darkens them) */
const VS_G = `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_p;
uniform mat4 u_flat;
uniform vec2 u_org;
uniform float u_mpm;
out vec3 v_pos;
void main() {
  vec3 off = vec3(u_org + a_p.xy, (a_p.z + 1.5) * u_mpm);
  v_pos = off;
  gl_Position = u_flat * vec4(off, 1.0);
}`;
const FS_G = `#version 300 es
precision highp float;
precision highp sampler2DShadow;
in vec3 v_pos;
uniform float u_k;
out vec4 frag;
${GLSL_SHADOW}
void main() {
  float a = (1.0 - shadowAt(v_pos)) * u_k;
  if (a < 0.004) discard;
  frag = vec4(0.0, 0.0, 0.0, a);
}`;

/** upscaler composite: the low-res colour and depth, with the nearest depth around each pixel */
const VS_Q = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;
const FS_Q = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_col;
uniform highp sampler2D u_dep;
uniform vec2 u_size;
uniform int u_wide;   // averaged over frames: its edges reach a pixel further
uniform int u_pass;   // 0: the buildings (with depth), 1: the shadows on the ground (blended only)
out vec4 frag;
void main() {
  vec4 c = texture(u_col, v_uv);
  if (c.a < 0.01) discard;
  if ((u_pass == 0) != (c.a >= 0.999)) discard;
  vec2 p = v_uv * u_size - 0.5;
  ivec2 i = ivec2(floor(p));
  ivec2 mx = ivec2(u_size) - 1;
  float d = 1.0;
  for (int y = -u_wide; y < 2 + u_wide; y++)
    for (int x = -u_wide; x < 2 + u_wide; x++) d = min(d, texelFetch(u_dep, clamp(i + ivec2(x, y), ivec2(0), mx), 0).r);
  // (shadow-only pixels: as if a third nearer, so the grid they're drawn on, which only
  // approximates MapLibre's terrain mesh, still shows where it dips a little under it. Not the buildings' own soft edges, which
  // have colour: they'd show through hills)
  gl_FragDepth = u_pass == 1 && max(c.r, max(c.g, c.b)) < 0.004 ? d - 0.5 * (1.0 - d) : d;
  frag = c;
}`;

/** the buildings' surfaces on screen (see DEFERRED in FS) and their depth */
export interface Materials {
  tex: WebGLTexture[];
  depth: WebGLTexture;
  /** the depth range they were drawn with */
  range: [number, number];
  w: number;
  h: number;
}

interface Tile {
  key: string;
  x: number;
  y: number;
  state: 'loading' | 'ready' | 'empty' | 'error';
  vao?: WebGLVertexArrayObject;
  vbo?: WebGLBuffer;
  ibo?: WebGLBuffer;
  lods: number[];
  extent: number;
  centroids?: Float32Array;
  elev?: WebGLTexture;
  elevGen: number;
  /** ground heights being filled in, a slice per frame */
  elevData?: Float32Array;
  elevI: number;
  built?: BuildResult;
  used: number;
}

const tileX = (lon: number) => ((lon + 180) / 360) * 2 ** TZ;
const tileY = (lat: number) => {
  const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 2 ** TZ;
};

/** Captures the map just before the buildings (and the street labels under them): the
 * ground the roofs and walls take their colours from. */
class GroundCapture implements CustomLayerInterface {
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;
  constructor(
    readonly id: string,
    private owner: BuildingLayer,
  ) {}
  render(gl: WebGLRenderingContext | WebGL2RenderingContext) {
    this.owner.capture(gl as WebGL2RenderingContext);
  }
}

export class BuildingLayer implements CustomLayerInterface {
  readonly id = 'buildings-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;
  /** goes right before this layer, under the labels that are moved under it */
  readonly pre = new GroundCapture('buildings-3d-pre', this);
  visible = true;
  /** lit by the real sun for `time` (Day & night on the satellite map); else a fixed afternoon */
  realSun = true;
  time = Date.now();
  /** render scale ceiling (graphics tier); the upscaler goes below it as needed */
  maxScale = 1;
  minScale = 0.5;
  /** averaged over frames, each drawn a little to one side (see Temporal.ts) */
  temporal = false;
  /** the average, where this layer does its own lighting */
  private calm: Temporal | null = null;
  /** tiles kept in memory, and drawn at most */
  maxTiles = 64;

  /**
   * Draw only the buildings' materials, for src/render/SceneLight.ts to light (it comes
   * right after this layer), instead of lighting them here.
   */
  deferred: () => boolean = () => false;
  /** what that drew this frame: taken by the light, which clears it */
  materials: Materials | null = null;
  /** trees and the like, drawn along with the buildings (or without them) */
  plants: Plants | null = null;
  /** whole photographed cities, in place of both */
  photo: PhotoTiles | null = null;
  private version = 0;
  /** changes with what's standing (new tiles, new ground under them) */
  get standing(): string {
    return `${this.visible ? this.version : -1},${this.plants?.on ? this.plants.version : -1},${this.photo?.on ? this.photo.ground.toFixed(1) : -1}`;
  }
  /** anything at all to draw */
  private get some(): boolean {
    return this.visible || !!this.plants?.on || !!this.photo?.on;
  }
  /** the vector tiles' address, once known */
  get tilesUrl(): string | null {
    return this.templateUrl;
  }

  /** the buildings' own picture as last drawn, see-through where there are none */
  get cover(): WebGLTexture | undefined {
    return this.some && (this.map?.getZoom() ?? 0) >= 13.4 ? ((this.matOn ? this.mat?.tex[0] : this.tCol) ?? undefined) : undefined;
  }

  /** nothing still on its way */
  get ready(): boolean {
    if (this.photo?.on && !this.photo.ready) return false;
    return (!this.visible || !this.pending.size) && ((this.map?.getZoom() ?? 0) < 13.4 || (this.plants?.ready ?? true));
  }

  private map: MlMap | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private prog: WebGLProgram | null = null;
  private comp: WebGLProgram | null = null;
  private quad: WebGLVertexArrayObject | null = null;
  private quadBuf: WebGLBuffer | null = null;
  private zeroElev: WebGLTexture | null = null;
  private locs = new Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>();
  private tiles = new Map<string, Tile>();
  private workers: Worker[] = [];
  private nextWorker = 0;
  private reqId = 0;
  private pending = new Map<number, string>();
  private template: Promise<string | null>;
  private templateUrl: string | null = null;
  private demGen = 0;
  private frame = 0;
  // upscaler
  private fbo: WebGLFramebuffer | null = null;
  private tCol: WebGLTexture | null = null;
  private tDep: WebGLTexture | null = null;
  private size: [number, number] = [0, 0];
  private scale = 1;
  private lastAt = 0;
  private slow = 0;
  // sun shadows
  /** shadow map size (0: no shadows) */
  shadowSize = 2048;
  private depthProg: WebGLProgram | null = null;
  private groundProg: WebGLProgram | null = null;
  private sFbo: WebGLFramebuffer | null = null;
  private matProg: WebGLProgram | null = null;
  private matFbo: WebGLFramebuffer | null = null;
  private mat: Materials | null = null;
  private matOn = false;
  private topProg: WebGLProgram | null = null;
  private shown: Tile[] = [];
  private sTex: WebGLTexture | null = null;
  private sAt = 0;
  private sKey = '';
  private sData = '';
  private sTime = 0;
  private gVao: WebGLVertexArrayObject | null = null;
  private gBufs: WebGLBuffer[] = [];
  private gKey = '';
  private gCount = 0;
  private gOrg: [number, number] = [0, 0];
  // the map under the buildings
  private cap: WebGLTexture | null = null;
  private capSize: [number, number] = [0, 0];
  private capFrame = -1;

  capture(g: WebGL2RenderingContext) {
    const map = this.map;
    if (!map || !this.visible || map.getZoom() < 13.4) return;
    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    const w = vp[2], h = vp[3];
    if (!this.cap || this.capSize[0] !== w || this.capSize[1] !== h) {
      this.cap ??= g.createTexture();
      this.capSize = [w, h];
      g.bindTexture(g.TEXTURE_2D, this.cap);
      const lv = Math.floor(Math.log2(Math.max(w, h))) + 1;
      g.texStorage2D(g.TEXTURE_2D, lv, g.RGB8, w, h);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    }
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, this.cap);
    g.copyTexSubImage2D(g.TEXTURE_2D, 0, 0, 0, vp[0], vp[1], w, h);
    g.generateMipmap(g.TEXTURE_2D);
    g.bindTexture(g.TEXTURE_2D, null);
    this.capFrame = this.frame + 1; // (render increments frame before drawing)
  }

  /** sourceUrl: the TileJSON of an OpenMapTiles vector source */
  constructor(sourceUrl: string) {
    this.template = fetch(sourceUrl)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((tj: { tiles?: string[] }) => (this.templateUrl = tj.tiles?.[0] ?? null))
      .catch((e) => {
        console.warn('buildings: no tiles', e);
        return null;
      });
  }

  onAdd(map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    this.map = map;
    const g = (this.gl = gl as WebGL2RenderingContext);
    this.prog = program(g, VS, FS);
    this.comp = program(g, VS_Q, FS_Q);
    this.depthProg = program(g, VS, FS_DEPTH);
    this.groundProg = program(g, VS_G, FS_G);
    this.quad = g.createVertexArray();
    this.quadBuf = g.createBuffer();
    g.bindVertexArray(this.quad);
    g.bindBuffer(g.ARRAY_BUFFER, this.quadBuf);
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
    g.bindVertexArray(null);
    this.zeroElev = g.createTexture();
    g.bindTexture(g.TEXTURE_2D, this.zeroElev);
    g.texImage2D(g.TEXTURE_2D, 0, g.R32F, 1, 1, 0, g.RED, g.FLOAT, new Float32Array([0]));
    setNearest(g);
    g.bindTexture(g.TEXTURE_2D, null);
    if (!this.workers.length)
      for (let i = 0; i < 2; i++) {
        const w = new Worker(new URL('../buildings/buildings.worker.ts', import.meta.url), { type: 'module' });
        w.onmessage = (e: MessageEvent<BuildResult>) => this.onBuilt(e.data);
        this.workers.push(w);
      }
    this.plants?.attach(g, () => map.triggerRepaint());
    this.photo?.attach(g, () => map.triggerRepaint());
    map.on('sourcedata', this.onSource);
    map.on('moveend', this.sharpen);
  }

  /** how large the photographs of walls and roofs are kept */
  cladSize = 512;
  private clad: WebGLTexture[] = [];
  private cladIs = 0;
  private cladOk = 0;
  private cladder: Worker | null = null;
  private loadClad(g: WebGL2RenderingContext) {
    const S = this.cladSize, lv = Math.log2(S) + 1;
    const aniso = g.getExtension('EXT_texture_filter_anisotropic');
    this.dropClad(g);
    this.cladIs = S;
    this.clad = [g.SRGB8_ALPHA8, g.RGBA8].map((f) => {
      const t = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D_ARRAY, t);
      g.texStorage3D(g.TEXTURE_2D_ARRAY, lv, f, S, S, CLAD.length);
      g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
      if (aniso) g.texParameterf(g.TEXTURE_2D_ARRAY, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);
      return t;
    });
    g.bindTexture(g.TEXTURE_2D_ARRAY, null);
    const w = (this.cladder = new Worker(new URL('../buildings/materials.worker.ts', import.meta.url), { type: 'module' }));
    const got: MaterialResult[] = [];
    w.onmessage = (e: MessageEvent<MaterialResult>) => {
      if (this.cladder !== w) return;
      got.push(e.data);
      if (got.length < CLAD.length) return;
      // all at once: their smaller copies are made once
      w.terminate();
      this.cladder = null;
      g.activeTexture(g.TEXTURE0);
      this.clad.forEach((t, k) => {
        g.bindTexture(g.TEXTURE_2D_ARRAY, t);
        for (const r of got) {
          const d = k ? r.b : r.a;
          if (d) g.texSubImage3D(g.TEXTURE_2D_ARRAY, 0, 0, 0, r.i, S, S, 1, g.RGBA, g.UNSIGNED_BYTE, d);
          if (d && k) this.cladOk |= 1 << r.i;
        }
        g.generateMipmap(g.TEXTURE_2D_ARRAY);
      });
      g.bindTexture(g.TEXTURE_2D_ARRAY, null);
      this.map?.triggerRepaint();
    };
    CLAD.forEach(([name], i) => w.postMessage({ i, url: new URL(`textures/buildings/${name}.webp`, document.baseURI).href, size: S } satisfies MaterialRequest));
  }
  private dropClad(g: WebGL2RenderingContext) {
    this.cladder?.terminate();
    this.cladder = null;
    for (const t of this.clad) g.deleteTexture(t);
    this.clad = [];
    this.cladIs = this.cladOk = 0;
  }

  onRemove(map: MlMap) {
    this.calm?.free();
    this.calm = null;
    map.off('sourcedata', this.onSource);
    map.off('moveend', this.sharpen);
    const g = this.gl;
    this.plants?.detach();
    this.photo?.detach();
    if (g) {
      for (const t of this.tiles.values()) this.free(t);
      for (const t of [this.tCol, this.tDep, this.zeroElev]) if (t) g.deleteTexture(t);
      if (this.fbo) g.deleteFramebuffer(this.fbo);
      if (this.quadBuf) g.deleteBuffer(this.quadBuf);
      if (this.quad) g.deleteVertexArray(this.quad);
      for (const p of [this.prog, this.comp, this.depthProg, this.groundProg]) if (p) g.deleteProgram(p);
      if (this.sTex) g.deleteTexture(this.sTex);
      if (this.sFbo) g.deleteFramebuffer(this.sFbo);
      if (this.gVao) g.deleteVertexArray(this.gVao);
      for (const b of this.gBufs) g.deleteBuffer(b);
      if (this.cap) g.deleteTexture(this.cap);
      for (const p of [this.matProg, this.topProg]) if (p) g.deleteProgram(p);
      this.dropMaterials(g);
      this.dropClad(g);
    }
    this.matProg = this.topProg = null;
    this.shown = [];
    this.tiles.clear();
    this.pending.clear();
    this.locs.clear();
    this.fbo = this.tCol = this.tDep = null;
    this.sFbo = this.sTex = null;
    this.gVao = null;
    this.gBufs = [];
    this.cap = null;
    this.capSize = [0, 0];
    this.sAt = 0;
    this.sKey = this.gKey = '';
    this.size = [0, 0];
    this.map = null;
    this.gl = null;
  }

  private sharpen = () => this.map?.triggerRepaint();
  private demTimer = 0;
  private onSource = (e: { sourceId?: string; tile?: unknown }) => {
    if (e.sourceId !== 'dem' || !e.tile) return;
    clearTimeout(this.demTimer);
    this.demTimer = window.setTimeout(() => {
      this.demGen++;
      this.map?.triggerRepaint();
    }, 400);
  };

  private free(t: Tile) {
    const g = this.gl;
    if (!g) return;
    if (t.vao) g.deleteVertexArray(t.vao);
    if (t.vbo) g.deleteBuffer(t.vbo);
    if (t.ibo) g.deleteBuffer(t.ibo);
    if (t.elev) g.deleteTexture(t.elev);
    t.vao = t.vbo = t.ibo = t.elev = undefined;
  }

  private request(x: number, y: number) {
    const key = `${x}/${y}`;
    const t: Tile = { key, x, y, state: 'loading', lods: [0, 0, 0], extent: 4096, elevGen: -1, elevI: 0, used: this.frame };
    this.tiles.set(key, t);
    const url = this.templateUrl!.replace('{z}', String(TZ)).replace('{x}', String(x)).replace('{y}', String(y));
    const id = ++this.reqId;
    this.pending.set(id, key);
    const q: BuildRequest = { id, url, z: TZ, x, y };
    this.workers[this.nextWorker++ % this.workers.length].postMessage(q);
  }

  private onBuilt(r: BuildResult) {
    const key = this.pending.get(r.id);
    this.pending.delete(r.id);
    const t = key ? this.tiles.get(key) : undefined;
    const g = this.gl;
    if (!t || !g) return;
    if (r.error || !r.verts || !r.idx) {
      t.state = 'error';
      return;
    }
    if (!r.idx.length) {
      t.state = 'empty';
      return;
    }
    // uploaded from render, a few milliseconds' worth per frame
    t.built = r;
    this.map?.triggerRepaint();
  }

  private upload(t: Tile) {
    const g = this.gl!;
    const r = t.built!;
    t.built = undefined;
    t.vao = g.createVertexArray()!;
    t.vbo = g.createBuffer()!;
    t.ibo = g.createBuffer()!;
    g.bindVertexArray(t.vao);
    g.bindBuffer(g.ARRAY_BUFFER, t.vbo);
    g.bufferData(g.ARRAY_BUFFER, r.verts!, g.STATIC_DRAW);
    const attr = (loc: number, n: number, type: number, norm: boolean, off: number) => {
      g.enableVertexAttribArray(loc);
      g.vertexAttribPointer(loc, n, type, norm, STRIDE, off);
    };
    attr(0, 2, g.SHORT, false, 0);
    attr(1, 2, g.UNSIGNED_SHORT, false, 4);
    attr(2, 4, g.BYTE, false, 8);
    attr(3, 2, g.UNSIGNED_SHORT, false, 12);
    attr(4, 2, g.UNSIGNED_SHORT, false, 16);
    attr(5, 4, g.UNSIGNED_BYTE, true, 20);
    g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, t.ibo);
    g.bufferData(g.ELEMENT_ARRAY_BUFFER, r.idx!, g.STATIC_DRAW);
    g.bindVertexArray(null);
    t.lods = r.lods!;
    t.extent = r.extent!;
    t.centroids = r.centroids;
    t.state = 'ready';
    this.version++;
    this.map?.triggerRepaint();
  }

  /** z14 tiles that cover the view, nearest the camera first (sampled from the screen) */
  private wanted(map: MlMap, flat: ArrayLike<number>): { x: number; y: number; d: number }[] {
    const c = map.getCenter();
    // Where the screen meets the ground: rays through a grid of screen points, met with
    // a level plane at the height of the ground at the centre. (map.unproject ray-casts
    // the terrain mesh, a few hundred microseconds a point: 81 of them took over 10 ms a
    // frame.)
    const inv = invert4(flat);
    const zg = (map.getTerrain() ? (map.queryTerrainElevation(c) ?? 0) : 0) / (EARTH * Math.cos((c.lat * Math.PI) / 180));
    const ground = (nx: number, ny: number): [number, number] | null => {
      if (!inv) return null;
      const at = (z: number) => {
        const x = inv[0] * nx + inv[4] * ny + inv[8] * z + inv[12];
        const y = inv[1] * nx + inv[5] * ny + inv[9] * z + inv[13];
        const zz = inv[2] * nx + inv[6] * ny + inv[10] * z + inv[14];
        const w = inv[3] * nx + inv[7] * ny + inv[11] * z + inv[15];
        return [x / w, y / w, zz / w];
      };
      const a = at(-1), b = at(1);
      const dz = b[2] - a[2];
      if (Math.abs(dz) < 1e-18) return null;
      const t = (zg - a[2]) / dz;
      if (t < 0) return null;
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    };
    const cx = tileX(c.lng), cy = tileY(c.lat);
    // far tiles are pointless: buildings there are under a pixel. ~12 km at zoom 14,
    // less when the view is closer in
    const reach = Math.max(2.5, 7 * 2 ** (15 - map.getZoom()));
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let j = 0; j <= 8; j++)
      for (let i = 0; i <= 8; i++) {
        const m = ground((i / 8) * 2 - 1, 1 - (j / 8) * 2);
        if (!m || !Number.isFinite(m[0]) || !Number.isFinite(m[1])) continue;
        // (a ray over the horizon meets the plane behind the camera, t < 0: skipped; one
        // that meets it past the far plane still counts, bounded by the reach test)
        const tx = m[0] * 2 ** TZ, ty = m[1] * 2 ** TZ;
        if (Math.hypot(tx - cx, ty - cy) > reach) continue;
        x0 = Math.min(x0, tx); x1 = Math.max(x1, tx);
        y0 = Math.min(y0, ty); y1 = Math.max(y1, ty);
      }
    if (!Number.isFinite(x0)) return [];
    // a little margin past the edges, and the camera's own tile
    x0 = Math.min(x0, cx) - 0.3; x1 = Math.max(x1, cx) + 0.3;
    y0 = Math.min(y0, cy) - 0.3; y1 = Math.max(y1, cy) + 0.3;
    const out: { x: number; y: number; d: number }[] = [];
    for (let y = Math.floor(y0); y <= Math.floor(y1); y++)
      for (let x = Math.floor(x0); x <= Math.floor(x1); x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (d <= reach + 0.8) out.push({ x, y, d });
      }
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, this.maxTiles);
  }

  private loc(p: WebGLProgram, n: string) {
    let m = this.locs.get(p);
    if (!m) this.locs.set(p, (m = new Map()));
    if (!m.has(n)) m.set(n, this.gl!.getUniformLocation(p, n));
    return m.get(n)!;
  }

  /** each building's ground height under 3D terrain, a few tiles per frame */
  private updateElevation(map: MlMap, list: Tile[], until: number) {
    const g = this.gl!;
    const s = 2 ** TZ;
    for (const t of list) {
      if (t.state !== 'ready' || !t.centroids || t.elevGen === this.demGen) continue;
      const n = t.centroids.length / 2;
      const rows = Math.max(1, Math.ceil(n / ELEV_W));
      if (!t.elevData || t.elevData.length !== ELEV_W * rows) {
        t.elevData = new Float32Array(ELEV_W * rows);
        t.elevI = 0;
      }
      // (queryTerrainElevation costs microseconds a call: a big tile is thousands)
      for (; t.elevI < n; t.elevI++) {
        const i = t.elevI;
        if ((i & 63) === 0 && performance.now() > until) {
          map.triggerRepaint();
          return;
        }
        const mx = (t.x + t.centroids[i * 2] / t.extent) / s;
        const my = (t.y + t.centroids[i * 2 + 1] / t.extent) / s;
        const lon = mx * 360 - 180;
        const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * my))) * 180) / Math.PI;
        t.elevData[i] = map.queryTerrainElevation([lon, lat]) ?? 0;
      }
      if (!t.elev) t.elev = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D, t.elev);
      g.texImage2D(g.TEXTURE_2D, 0, g.R32F, ELEV_W, rows, 0, g.RED, g.FLOAT, t.elevData);
      setNearest(g);
      t.elevGen = this.demGen;
      this.version++;
      t.elevData = undefined;
      t.elevI = 0;
    }
  }

  private ensureTargets(g: WebGL2RenderingContext, w: number, h: number) {
    if (this.size[0] === w && this.size[1] === h && this.fbo) return;
    this.size = [w, h];
    this.fbo ??= g.createFramebuffer();
    this.tCol ??= g.createTexture();
    this.tDep ??= g.createTexture();
    g.bindTexture(g.TEXTURE_2D, this.tCol);
    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, w, h, 0, g.RGBA, g.UNSIGNED_BYTE, null);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    g.bindTexture(g.TEXTURE_2D, this.tDep);
    g.texImage2D(g.TEXTURE_2D, 0, g.DEPTH_COMPONENT24, w, h, 0, g.DEPTH_COMPONENT, g.UNSIGNED_INT, null);
    setNearest(g);
    const prev = g.getParameter(g.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    g.bindFramebuffer(g.FRAMEBUFFER, this.fbo);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, this.tCol, 0);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.DEPTH_ATTACHMENT, g.TEXTURE_2D, this.tDep, 0);
    g.bindFramebuffer(g.FRAMEBUFFER, prev);
    g.bindTexture(g.TEXTURE_2D, null);
  }

  private dropMaterials(g: WebGL2RenderingContext) {
    for (const t of this.mat ? [...this.mat.tex, this.mat.depth] : []) g.deleteTexture(t);
    if (this.matFbo) g.deleteFramebuffer(this.matFbo);
    this.mat = this.matFbo = null;
  }

  private ensureMaterials(g: WebGL2RenderingContext, w: number, h: number): Materials {
    if (this.mat?.w === w && this.mat.h === h) return this.mat;
    this.dropMaterials(g);
    const make = (f: number, fmt: number, type: number, filter: number) => {
      const t = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D, t);
      g.texImage2D(g.TEXTURE_2D, 0, f, w, h, 0, fmt, type, null);
      setNearest(g);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, filter);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, filter);
      return t;
    };
    const tex = [
      make(g.RGBA16F, g.RGBA, g.HALF_FLOAT, g.LINEAR), make(g.RGBA16F, g.RGBA, g.HALF_FLOAT, g.LINEAR),
      make(g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, g.LINEAR), make(g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, g.NEAREST),
    ];
    const depth = make(g.DEPTH_COMPONENT24, g.DEPTH_COMPONENT, g.UNSIGNED_INT, g.NEAREST);
    this.matFbo = g.createFramebuffer();
    g.bindFramebuffer(g.FRAMEBUFFER, this.matFbo);
    tex.forEach((t, i) => g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0 + i, g.TEXTURE_2D, t, 0));
    g.framebufferTexture2D(g.FRAMEBUFFER, g.DEPTH_ATTACHMENT, g.TEXTURE_2D, depth, 0);
    g.drawBuffers(tex.map((_, i) => g.COLOR_ATTACHMENT0 + i));
    g.bindTexture(g.TEXTURE_2D, null);
    return (this.mat = { tex, depth, range: [0, 1], w, h });
  }

  /**
   * Draw what's standing from above, into the caller's height and colour targets. `m`:
   * (mercator − origin) → clip; `size`: which buildings (LOD_SIZES), 2 for all.
   */
  drawTop(g: WebGL2RenderingContext, m: ArrayLike<number>, origin: [number, number], mpmC: number, size: 0 | 1 | 2) {
    const map = this.map;
    if (!map || !this.visible || map.getZoom() < 13.4 || !this.shown.length) return;
    const p = (this.topProg ??= program(g, VS, FS_TOP));
    const U = (n: string) => this.loc(p, n);
    const terrain = !!map.getTerrain();
    g.useProgram(p);
    g.uniformMatrix4fv(U('u_flat'), false, new Float32Array(m));
    g.uniform1f(U('u_hk'), smooth(13.5, 14.5, map.getZoom()));
    g.uniform1i(U('u_terrain'), terrain ? 1 : 0);
    g.uniform1f(U('u_mpmC'), mpmC);
    g.uniform1i(U('u_elev'), 0);
    g.activeTexture(g.TEXTURE0);
    const n = 2 ** TZ;
    for (const t of this.shown) {
      if (t.state !== 'ready' || !t.vao || !t.lods[size] || (terrain && !t.elev)) continue;
      const tx = t.x / n - origin[0], ty = t.y / n - origin[1];
      if (outside(m, [[tx, ty, 0], [tx + 1 / n, ty, 0], [tx, ty + 1 / n, 0], [tx + 1 / n, ty + 1 / n, 0]])) continue;
      g.uniform2f(U('u_tile'), tx, ty);
      g.uniform1f(U('u_tscale'), 1 / n / t.extent);
      g.uniform1f(U('u_mpm'), tileMpm(t.y));
      g.uniform1f(U('u_mpu'), 1);
      g.bindTexture(g.TEXTURE_2D, terrain && t.elev ? t.elev : this.zeroElev);
      g.bindVertexArray(t.vao);
      g.drawElements(g.TRIANGLES, t.lods[size], g.UNSIGNED_INT, 0);
    }
    g.bindVertexArray(null);
    g.bindTexture(g.TEXTURE_2D, null);
  }

  /** the sun's view of the buildings around the view centre, into the shadow map */
  private renderShadow(g: WebGL2RenderingContext, list: Tile[], O: [number, number], czM: number, s: [number, number, number], zoom: number, mpmC: number, hk: number, terrain: boolean) {
    const S = this.shadowSize;
    if (this.sAt !== S || !this.sFbo) {
      this.sAt = S;
      this.sTex ??= g.createTexture();
      this.sFbo ??= g.createFramebuffer();
      g.bindTexture(g.TEXTURE_2D, this.sTex);
      g.texImage2D(g.TEXTURE_2D, 0, g.DEPTH_COMPONENT24, S, S, 0, g.DEPTH_COMPONENT, g.UNSIGNED_INT, null);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_COMPARE_MODE, g.COMPARE_REF_TO_TEXTURE);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_COMPARE_FUNC, g.LEQUAL);
      g.bindFramebuffer(g.FRAMEBUFFER, this.sFbo);
      g.framebufferTexture2D(g.FRAMEBUFFER, g.DEPTH_ATTACHMENT, g.TEXTURE_2D, this.sTex, 0);
      g.drawBuffers([g.NONE]);
      g.readBuffer(g.NONE);
      g.bindTexture(g.TEXTURE_2D, null);
      this.sKey = '';
    }
    // an orthographic view down the sun's rays, over a square around the view centre
    // (smaller closer in: ~1 m texels at zoom 16 on 2048²)
    const Rmeters = Math.max(250, Math.min(3000, 1100 * 2 ** (16 - zoom)));
    const Rm = Rmeters * mpmC;
    const Lx = s[0], Ly = -s[1], Lz = s[2]; // toward the sun, in the flat frame (y south)
    const f: V3 = norm([-Lx, -Ly, -Lz]);
    const hint: V3 = Math.abs(Lz) > 0.95 ? [0, 1, 0] : [0, 0, 1];
    const r = norm(cross(f, hint));
    const u = cross(r, f);
    const C: V3 = [O[0], O[1], czM];
    const texel = (2 * Rm) / S;
    // snapped to whole texels, so the shadows' edges don't crawl as the map pans
    const kr = Math.round(dot(r, C) / texel) * texel, ku = Math.round(dot(u, C) / texel) * texel, kf = dot(f, C);
    const Oa: V3 = [O[0], O[1], 0];
    const tx = dot(r, Oa) - kr, ty = dot(u, Oa) - ku, tz = dot(f, Oa) - kf;
    const D = 2 * Rm + 3000 * mpmC;
    const L = [r[0] / Rm, u[0] / Rm, f[0] / D, 0, r[1] / Rm, u[1] / Rm, f[1] / D, 0, r[2] / Rm, u[2] / Rm, f[2] / D, 0, tx / Rm, ty / Rm, tz / D, 1];
    const ready = list.filter((t) => t.state === 'ready' && t.vao && (!terrain || t.elev));
    const view = `${kr},${ku},${s.map((x) => x.toFixed(4))},${hk.toFixed(3)},${S},${Rm},${terrain}`;
    // (what stands beside the view shades it too)
    const round = this.photo?.on ? this.photo.cover(ALONE, Math.round(O[0] / (Rm / 4)) * (Rm / 4), Math.round(O[1] / (Rm / 4)) * (Rm / 4), Rm * 1.6, Math.max(8, (Rmeters / S) * 6)) : '';
    const data = `${round},${this.standing},${ready.length},${ready.reduce((a, t) => a + t.elevGen, 0)},${this.demGen}`;
    const out = { L, texel, Rm, C };
    if (view === this.sKey && data === this.sData) return out;
    // (tiles still streaming in: redraw for them at most 4× a second)
    if (view === this.sKey && performance.now() - this.sTime < 250) {
      this.map?.triggerRepaint();
      return out;
    }
    this.sKey = view;
    this.sData = data;
    this.sTime = performance.now();

    g.bindFramebuffer(g.FRAMEBUFFER, this.sFbo);
    g.viewport(0, 0, S, S);
    // (MapLibre squeezes 3D layers' depth range a little below 1; the shadow lookups
    // compare against unsqueezed depth)
    const dr = g.getParameter(g.DEPTH_RANGE) as Float32Array;
    g.depthRange(0, 1);
    g.depthMask(true);
    g.clearBufferfv(g.DEPTH, 0, [1]);
    g.enable(g.DEPTH_TEST);
    g.depthFunc(g.LESS);
    g.disable(g.BLEND);
    g.enable(g.POLYGON_OFFSET_FILL);
    g.polygonOffset(1.5, 3);
    const p = this.depthProg!;
    const U = (n: string) => this.loc(p, n);
    g.useProgram(p);
    g.uniformMatrix4fv(U('u_flat'), false, new Float32Array(L));
    g.uniform1f(U('u_hk'), hk);
    g.uniform1i(U('u_terrain'), terrain ? 1 : 0);
    g.uniform1i(U('u_elev'), 0);
    g.activeTexture(g.TEXTURE0);
    const n = 2 ** TZ;
    for (const t of ready) {
      const ttx = t.x / n - O[0], tty = t.y / n - O[1], size = 1 / n;
      const mpm = tileMpm(t.y);
      const z0 = czM - 600 * mpm, z1 = czM + 500 * mpm;
      const corners: [number, number, number][] = [];
      for (const [a, b] of [[0, 0], [1, 0], [0, 1], [1, 1]]) for (const zz of [z0, z1]) corners.push([ttx + a * size, tty + b * size, zz]);
      if (outside(L, corners)) continue;
      g.uniform2f(U('u_tile'), ttx, tty);
      g.uniform1f(U('u_tscale'), size / t.extent);
      g.uniform1f(U('u_mpm'), mpm);
      g.bindTexture(g.TEXTURE_2D, terrain && t.elev ? t.elev : this.zeroElev);
      g.bindVertexArray(t.vao!);
      g.drawElements(g.TRIANGLES, t.lods[2], g.UNSIGNED_INT, 0);
    }
    g.bindVertexArray(null);
    g.bindTexture(g.TEXTURE_2D, null);
    this.plants?.drawShadow(g, L, O, s, zoom, this.map?.getTerrain()?.exaggeration ?? 1);
    if (this.photo?.on) this.photo.drawShadow(g, L, O, mpmC);
    g.activeTexture(g.TEXTURE0);
    g.disable(g.POLYGON_OFFSET_FILL);
    g.depthRange(dr[0], dr[1]);
    return out;
  }

  /** the grid the ground shadows are drawn on: flat, or draped over the terrain */
  private ensureGround(g: WebGL2RenderingContext, map: MlMap, C: V3, Rm: number, terrain: boolean) {
    const step = Rm / 4;
    const gx = Math.round(C[0] / step) * step, gy = Math.round(C[1] / step) * step;
    const key = `${gx},${gy},${Rm},${terrain ? this.demGen : -1}`;
    if (key === this.gKey && this.gVao) return;
    this.gKey = key;
    this.gOrg = [gx, gy];
    const R = Rm * 1.2;
    const N = terrain ? 24 : 1;
    const pos = new Float32Array((N + 1) * (N + 1) * 3);
    for (let j = 0, k = 0; j <= N; j++)
      for (let i = 0; i <= N; i++, k += 3) {
        const x = (i / N) * 2 * R - R, y = (j / N) * 2 * R - R;
        pos[k] = x;
        pos[k + 1] = y;
        if (terrain) {
          const lon = (gx + x) * 360 - 180;
          const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * (gy + y)))) * 180) / Math.PI;
          pos[k + 2] = map.queryTerrainElevation([lon, lat]) ?? 0;
        }
      }
    const idx = new Uint16Array(N * N * 6);
    for (let j = 0, k = 0; j < N; j++)
      for (let i = 0; i < N; i++) {
        const a = j * (N + 1) + i;
        idx.set([a, a + 1, a + N + 2, a, a + N + 2, a + N + 1], k);
        k += 6;
      }
    for (const b of this.gBufs) g.deleteBuffer(b);
    if (this.gVao) g.deleteVertexArray(this.gVao);
    this.gVao = g.createVertexArray();
    const vb = g.createBuffer()!, ib = g.createBuffer()!;
    this.gBufs = [vb, ib];
    g.bindVertexArray(this.gVao);
    g.bindBuffer(g.ARRAY_BUFFER, vb);
    g.bufferData(g.ARRAY_BUFFER, pos, g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 3, g.FLOAT, false, 0, 0);
    g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, ib);
    g.bufferData(g.ELEMENT_ARRAY_BUFFER, idx, g.STATIC_DRAW);
    g.bindVertexArray(null);
    this.gCount = idx.length;
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput) {
    const g = gl as WebGL2RenderingContext;
    const map = this.map;
    if (!map || !this.prog || !this.comp || !this.some) return;
    const zoom = map.getZoom();
    const photo = this.photo?.on ? this.photo : null;
    if (photo ? zoom < 9 : zoom < 13.4 || !this.templateUrl) {
      if (!photo && !this.templateUrl) void this.template.then(() => map.triggerRepaint());
      return;
    }
    const gv = globeView(args);
    if (gv.t > 0) return; // (the globe: far too far out for buildings)
    this.frame++;

    // frame pacing → the upscaler's scale: down when frames run long, back up when not
    const now = performance.now();
    const dt = now - this.lastAt;
    this.lastAt = now;
    if (dt > 0 && dt < 200) this.slow = this.slow * 0.9 + (dt > 24 ? 1 : dt < 15 ? -1 : 0) * 0.1;
    if (this.slow > 0.35) this.scale = Math.max(this.minScale, this.scale - 0.05);
    else if (this.slow < -0.35) this.scale = Math.min(this.maxScale, this.scale + 0.02);
    this.scale = Math.min(this.scale, this.maxScale);
    const scale = Math.max(this.minScale, this.scale * (map.isMoving() ? 0.75 : 1));

    // the tiles: what's wanted, requested if missing; old ones dropped past the budget
    const want = this.visible || photo || this.plants?.on ? this.wanted(map, gv.flat) : [];
    let inflight = this.pending.size;
    const list: Tile[] = [];
    for (const w of this.visible ? want : []) {
      const key = `${w.x}/${w.y}`;
      let t = this.tiles.get(key);
      if (!t && inflight < 8) {
        this.request(w.x, w.y);
        inflight++;
        t = this.tiles.get(key);
      }
      if (t) {
        t.used = this.frame;
        list.push(t);
      }
    }
    if (this.tiles.size > this.maxTiles * 1.5) {
      const old = [...this.tiles.values()].filter((t) => t.used !== this.frame && t.state !== 'loading').sort((a, b) => a.used - b.used);
      for (const t of old.slice(0, this.tiles.size - this.maxTiles)) {
        this.free(t);
        this.tiles.delete(t.key);
      }
    }
    // new tiles onto the GPU, nearest first, within a few milliseconds a frame
    const t0 = performance.now();
    for (const t of list) {
      if (!t.built) continue;
      if (performance.now() - t0 > 2) {
        map.triggerRepaint();
        break;
      }
      this.upload(t);
    }
    const terrain = !!map.getTerrain();
    // (with terrain a tile shows once its buildings know their ground)
    this.plants?.prepare(want, Math.max(2.5, 7 * 2 ** (15 - zoom)), terrain);
    if (terrain) this.updateElevation(map, list, performance.now() + 1.5);

    // frame: (mercator − origin) → clip, origin at the view centre (double precision)
    const c = map.getCenter();
    const ox = tileX(c.lng) / 2 ** TZ, oy = tileY(c.lat) / 2 ** TZ;
    const steady = mul(gv.flat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ox, oy, 0, 1]), flat = steady.slice();
    const cam = eyeOf(flat);
    const hk = smooth(13.5, 14.5, zoom);
    const mpmC = 1 / (EARTH * Math.cos((c.lat * Math.PI) / 180));
    const czM = (terrain ? (map.queryTerrainElevation(c) ?? 0) : 0) * mpmC;

    // the sun over the view
    const s: [number, number, number] = this.realSun ? sunLocal(sunEcef(this.time), c.lat, c.lng) : [0.35, 0.3, 0.88];
    const haze = hazeColor(s);

    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    photo?.prepare(steady, [ox, oy], mpmC, vp[3]);
    photo?.lights.prepare(g, want, s[2], () => map.triggerRepaint());
    const prevFb = g.getParameter(g.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const deferred = this.deferred();
    const w = Math.max(16, Math.round(vp[2] * scale)), h = Math.max(16, Math.round(vp[3] * scale));
    if (this.visible && this.cladIs !== this.cladSize) this.loadClad(g);
    if (this.temporal) {
      const [jx, jy] = jitterAt(this.frame);
      for (let i = 0; i < 16; i += 4) {
        flat[i] += ((jx * 2) / w) * flat[i + 3];
        flat[i + 1] += ((jy * 2) / h) * flat[i + 3];
      }
    }
    this.matOn = deferred;
    if (!deferred && this.mat) this.dropMaterials(g);
    this.shown = list;
    const shadows = !deferred && this.shadowSize > 0 && s[2] > -0.01 && !!this.depthProg;
    const sh = shadows ? this.renderShadow(g, list, [ox, oy], czM, s, zoom, mpmC, hk, terrain) : null;

    // the buildings go to their own colour + depth target (at `scale`), then onto the map
    const mat = deferred ? this.ensureMaterials(g, w, h) : null;
    if (mat) mat.range = Array.from(g.getParameter(g.DEPTH_RANGE) as Float32Array) as [number, number];
    else this.ensureTargets(g, w, h);
    g.bindFramebuffer(g.FRAMEBUFFER, mat ? this.matFbo : this.fbo);
    g.viewport(0, 0, w, h);
    // (clearBuffer*: leaves MapLibre's cached clear colour and depth alone)
    g.depthMask(true);
    for (let i = 0; i < (mat ? mat.tex.length : 1); i++) g.clearBufferfv(g.COLOR, i, [0, 0, 0, 0]);
    g.clearBufferfv(g.DEPTH, 0, [1]);

    const setShadow = (U: (n: string) => WebGLUniformLocation | null) => {
      g.uniform1i(U('u_shadowOn'), sh ? 1 : 0);
      g.uniform1i(U('u_shadow'), 1);
      if (sh) {
        g.uniformMatrix4fv(U('u_light'), false, new Float32Array(sh.L));
        g.uniform1f(U('u_sTexel'), 1 / this.shadowSize);
      }
      g.activeTexture(g.TEXTURE1);
      g.bindTexture(g.TEXTURE_2D, sh ? this.sTex : null);
      g.activeTexture(g.TEXTURE0);
    };

    const p = mat ? (this.matProg ??= program(g, VS, FS.replace('\n', '\n#define DEFERRED\n'))) : this.prog;
    const U = (n: string) => this.loc(p, n);
    g.useProgram(p);
    g.uniformMatrix4fv(U('u_flat'), false, new Float32Array(flat));
    g.uniform3f(U('u_cam'), cam?.[0] ?? 0, cam?.[1] ?? 0, cam?.[2] ?? 0);
    g.uniform1i(U('u_camOk'), cam ? 1 : 0);
    g.uniform3f(U('u_sun'), s[0], s[1], s[2]);
    g.uniform3f(U('u_haze'), haze[0], haze[1], haze[2]);
    g.uniform1f(U('u_hk'), hk);
    g.uniform1i(U('u_terrain'), terrain ? 1 : 0);
    g.uniform1i(U('u_elev'), 0);
    g.uniform1f(U('u_sWorld'), sh ? sh.texel : 0);
    const capOk = !!this.cap && this.capFrame === this.frame;
    g.uniform1i(U('u_capOk'), capOk ? 1 : 0);
    g.uniform1i(U('u_cap'), 2);
    g.activeTexture(g.TEXTURE2);
    g.bindTexture(g.TEXTURE_2D, capOk ? this.cap : null);
    g.uniform1i(U('u_cladOk'), this.cladOk);
    this.clad.forEach((t, i) => {
      g.uniform1i(U(i ? 'u_cladB' : 'u_cladA'), 3 + i);
      g.activeTexture(g.TEXTURE3 + i);
      g.bindTexture(g.TEXTURE_2D_ARRAY, t);
    });
    g.uniform1i(U('u_rooms'), 5);
    const rooms = roomPictures(g, () => this.map?.triggerRepaint());
    g.activeTexture(g.TEXTURE5);
    g.bindTexture(g.TEXTURE_2D_ARRAY, rooms);
    g.activeTexture(g.TEXTURE0);
    setShadow(U);
    g.enable(g.DEPTH_TEST);
    g.depthFunc(g.LEQUAL);
    g.disable(g.BLEND);
    g.disable(g.CULL_FACE);
    g.disable(g.STENCIL_TEST);

    const tilesN = 2 ** TZ;
    for (const t of list) {
      if (t.state !== 'ready' || !t.vao || (terrain && !t.elev)) continue;
      const tx = t.x / tilesN - ox, ty = t.y / tilesN - oy;
      const size = 1 / tilesN;
      const mpm = tileMpm(t.y);
      // cull: the tile's ground square (and 500 m up) against the view
      const corners: [number, number, number][] = [];
      for (const [a, b] of [[0, 0], [1, 0], [0, 1], [1, 1]]) for (const zz of [czM - 600 * mpm, czM + 500 * mpm]) corners.push([tx + a * size, ty + b * size, zz]);
      if (outside(flat, corners)) continue;
      // LOD: the on-screen size of 100 m at the tile's point nearest the camera. (Measured
      // at its middle, a tile running up to the camera, or with its middle behind it,
      // counted as far off and drew only its big buildings: the rest, and the parts of
      // buildings cut at its edge, vanished as the camera turned.)
      const nx = cam ? Math.min(Math.max(cam[0], tx), tx + size) : tx + size / 2;
      const ny = cam ? Math.min(Math.max(cam[1], ty), ty + size) : ty + size / 2;
      const px = screenLen(flat, nx, ny, 100 * mpm, vp[3] / 2);
      const lod = px > 26 ? 2 : px > 9 ? 1 : 0;
      const count = t.lods[lod];
      if (!count) continue;
      g.uniform2f(U('u_tile'), tx, ty);
      g.uniform1f(U('u_tscale'), size / t.extent);
      g.uniform1f(U('u_mpm'), mpm);
      g.uniform1f(U('u_mpu'), size / t.extent / mpm);
      g.uniform1f(U('u_hazeK'), 1 / (14000 * mpm));
      g.bindTexture(g.TEXTURE_2D, terrain && t.elev ? t.elev : this.zeroElev);
      g.bindVertexArray(t.vao);
      g.drawElements(g.TRIANGLES, count, g.UNSIGNED_INT, 0);
    }
    g.bindVertexArray(null);
    g.bindTexture(g.TEXTURE_2D, null);

    for (const u of [4, 3]) {
      g.activeTexture(g.TEXTURE0 + u);
      g.bindTexture(g.TEXTURE_2D_ARRAY, null);
    }
    g.activeTexture(g.TEXTURE0);

    photo?.draw(g, { flat, origin: [ox, oy], cam, sun: s, sky: mapEdge(map) }, steady, mpmC, !!mat, setShadow, sh ? sh.texel * 2 : 0);

    if (this.plants?.drawing) {
      if (photo) this.plants.noteBehind(g, w, h, !!mat);
      const view: PlantView = { flat, origin: [ox, oy], cam, sun: s, haze, zoom, terrain, exag: map.getTerrain()?.exaggeration ?? 1, half: vp[3] / 2, low: czM, sky: terrain ? 0 : mapEdge(map), turn: this.temporal ? this.frame : 0 };
      this.plants.draw(g, view, !!mat, setShadow, sh ? sh.texel * 2 : 0);
      g.activeTexture(g.TEXTURE1);
      g.bindTexture(g.TEXTURE_2D, sh ? this.sTex : null);
      g.activeTexture(g.TEXTURE0);
    }

    // the buildings' shadows on the ground
    if (sh && this.groundProg && !photo) {
      this.ensureGround(g, map, sh.C, sh.Rm, terrain);
      const q = this.groundProg;
      const V = (n: string) => this.loc(q, n);
      g.useProgram(q);
      g.uniformMatrix4fv(V('u_flat'), false, new Float32Array(flat));
      g.uniform2f(V('u_org'), this.gOrg[0] - ox, this.gOrg[1] - oy);
      g.uniform1f(V('u_mpm'), mpmC);
      // how much darker shade is than sun on the ground: the sun's share of its light
      const sunE = 3.4 * Math.max(0, s[2]);
      g.uniform1f(V('u_k'), 0.78 * (sunE / (sunE + 0.6)) * smooth(0, 0.08, s[2]));
      setShadow(V);
      g.enable(g.BLEND);
      g.blendEquation(g.MAX);
      g.bindVertexArray(this.gVao);
      g.drawElements(g.TRIANGLES, this.gCount, g.UNSIGNED_SHORT, 0);
      g.bindVertexArray(null);
      g.blendEquation(g.FUNC_ADD);
      g.activeTexture(g.TEXTURE1);
      g.bindTexture(g.TEXTURE_2D, null);
      g.activeTexture(g.TEXTURE0);
    }

    let done = mat ? null : this.tCol;
    if (!mat && this.temporal) {
      this.calm ??= new Temporal(g, () => {
        g.bindVertexArray(this.quad);
        g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
        g.bindVertexArray(null);
      });
      const range = Array.from(g.getParameter(g.DEPTH_RANGE) as Float32Array) as [number, number];
      done = this.calm.resolve(this.tCol!, this.tDep!, range, Array.from(steady), invert4, [ox, oy], vp[2], vp[3], false);
      if (this.calm.busy) map.triggerRepaint();
    } else if (this.calm) {
      this.calm.free();
      this.calm = null;
    }

    // composite at full resolution, with depth
    g.bindFramebuffer(g.FRAMEBUFFER, prevFb);
    g.viewport(vp[0], vp[1], vp[2], vp[3]);
    const q = this.comp;
    g.useProgram(q);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, mat ? mat.tex[0] : done);
    g.uniform1i(this.loc(q, 'u_wide'), !mat && this.temporal ? 1 : 0);
    g.uniform1i(this.loc(q, 'u_col'), 0);
    g.activeTexture(g.TEXTURE1);
    g.bindTexture(g.TEXTURE_2D, mat ? mat.depth : this.tDep);
    g.uniform1i(this.loc(q, 'u_dep'), 1);
    g.uniform2f(this.loc(q, 'u_size'), w, h);
    g.enable(g.DEPTH_TEST);
    g.depthFunc(g.LEQUAL);
    g.depthMask(true);
    g.enable(g.BLEND);
    g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
    g.bindVertexArray(this.quad);
    // the buildings, writing their depth; then their shadows on the ground, depth-tested
    // but not written, so trains, aircraft and the rest drawn later still go over them
    // (only their depth when the light's still to come: it draws them)
    if (mat) g.colorMask(false, false, false, false);
    g.uniform1i(this.loc(q, 'u_pass'), 0);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    g.colorMask(true, true, true, true);
    this.materials = mat;
    if (sh) {
      g.depthMask(false);
      g.uniform1i(this.loc(q, 'u_pass'), 1);
      g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    }
    g.bindVertexArray(null);
    g.bindTexture(g.TEXTURE_2D, null);
    g.activeTexture(g.TEXTURE2);
    g.bindTexture(g.TEXTURE_2D, null);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, null);
    g.depthMask(false);
    // still loading: come back for the rest
    if (list.some((t) => t.state === 'loading') || (terrain && list.some((t) => t.state === 'ready' && t.elevGen !== this.demGen))) map.triggerRepaint();
  }
}

/** the inverse of a column-major 4×4 matrix, or null */
function invert4(m: ArrayLike<number>): number[] | null {
  const a = Array.from(m);
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = a;
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) return null;
  const d = 1 / det;
  return [
    (a11 * b11 - a12 * b10 + a13 * b09) * d, (a02 * b10 - a01 * b11 - a03 * b09) * d, (a31 * b05 - a32 * b04 + a33 * b03) * d, (a22 * b04 - a21 * b05 - a23 * b03) * d,
    (a12 * b08 - a10 * b11 - a13 * b07) * d, (a00 * b11 - a02 * b08 + a03 * b07) * d, (a32 * b02 - a30 * b05 - a33 * b01) * d, (a20 * b05 - a22 * b02 + a23 * b01) * d,
    (a10 * b10 - a11 * b08 + a13 * b06) * d, (a01 * b08 - a00 * b10 - a03 * b06) * d, (a30 * b04 - a31 * b02 + a33 * b00) * d, (a21 * b02 - a20 * b04 - a23 * b00) * d,
    (a11 * b07 - a10 * b09 - a12 * b06) * d, (a00 * b09 - a01 * b07 + a02 * b06) * d, (a31 * b01 - a30 * b03 - a32 * b00) * d, (a20 * b03 - a21 * b01 + a22 * b00) * d,
  ];
}

type V3 = [number, number, number];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
/** mercator units per metre at the middle of a z14 tile row */
function tileMpm(y: number) {
  const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * ((y + 0.5) / 2 ** TZ))));
  return 1 / (EARTH * Math.cos(lat));
}

function smooth(a: number, b: number, x: number) {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** the horizon's colour (linear), as GLSL_SKY paints it (its pale haze by day, dark at night) */
function hazeColor(s: [number, number, number]): [number, number, number] {
  const day = smooth(-0.12, 0.08, s[2]);
  const tw = smooth(0.16, 0, Math.abs(s[2] + 0.03));
  const c = [0.03 + (0.66 - 0.03) * day, 0.04 + (0.76 - 0.04) * day, 0.06 + (0.86 - 0.06) * day];
  const t = [1, 0.52, 0.24];
  return c.map((v, i) => Math.pow(v + (t[i] - v) * tw * 0.4, 2.2) * 0.8) as [number, number, number];
}

function outside(m: ArrayLike<number>, pts: [number, number, number][]) {
  let l = 0, r = 0, b = 0, t = 0, n = 0;
  for (const [x, y, z] of pts) {
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (cx < -cw) l++;
    if (cx > cw) r++;
    if (cy < -cw) b++;
    if (cy > cw) t++;
    if (cw <= 0) n++;
  }
  const k = pts.length;
  return l === k || r === k || b === k || t === k || n === k;
}

/** screen length (px) of a horizontal span `len` (mercator) at (x, y) */
function screenLen(m: ArrayLike<number>, x: number, y: number, len: number, halfH: number) {
  const proj = (px: number, py: number) => {
    const w = m[3] * px + m[7] * py + m[15];
    return [(m[0] * px + m[4] * py + m[12]) / w, (m[1] * px + m[5] * py + m[13]) / w, w] as const;
  };
  const a = proj(x, y), b = proj(x + len, y), c = proj(x, y + len);
  // (at or behind the camera: as near as it gets)
  if (a[2] <= 0 || b[2] <= 0 || c[2] <= 0) return Infinity;
  return Math.max(Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(c[0] - a[0], c[1] - a[1])) * halfH;
}

function eyeOf(m: ArrayLike<number>): [number, number, number] | null {
  const a = m[0], b = m[4], c = m[8], d = m[1], e = m[5], f = m[9], g = m[3], h = m[7], i = m[11];
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (!det) return null;
  const r0 = -m[12], r1 = -m[13], r2 = -m[15];
  return [
    (r0 * (e * i - f * h) - b * (r1 * i - f * r2) + c * (r1 * h - e * r2)) / det,
    (a * (r1 * i - f * r2) - r0 * (d * i - f * g) + c * (d * r2 - r1 * g)) / det,
    (a * (e * r2 - r1 * h) - b * (d * r2 - r1 * g) + r0 * (d * h - e * g)) / det,
  ];
}

function setNearest(g: WebGL2RenderingContext) {
  g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.NEAREST);
  g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.NEAREST);
  g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
  g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
}

function program(g: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = g.createProgram()!;
  for (const [type, src] of [[g.VERTEX_SHADER, vs], [g.FRAGMENT_SHADER, fs]] as const) {
    const s = g.createShader(type)!;
    g.shaderSource(s, src);
    g.compileShader(s);
    if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(s) ?? 'building shader');
    g.attachShader(p, s);
  }
  g.linkProgram(p);
  if (!g.getProgramParameter(p, g.LINK_STATUS)) throw new Error(g.getProgramInfoLog(p) ?? 'building link');
  return p;
}
