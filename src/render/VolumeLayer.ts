// Volumetric radar rendering: GPU ray marching through Level II volumes.
//
// Polar fields stay in native radar coordinates: one R8 texture-array layer
// per tilt ([tilt][0.5° azimuth row][250 m gate]). For every pixel the shader
// casts a ray through a cylinder around the radar (local km frame: x east,
// y north, z height MSL), converts each step to (azimuth, slant range,
// elevation angle) with the 4/3-earth beam model and interpolates between the
// two tilts that bracket it. Ground distance/azimuth come from a warp texture
// holding the true great-circle offset of each local point.
//
// The cloud "mix" product is a Cartesian RGBA volume (extinction, sun and sky
// light, material) built on the CPU, so its shading costs one texture read.
//
// Speed:
// - a coarse min/max occupancy grid per volume lets rays jump over empty
//   space cell by cell instead of stepping through it
// - the march renders into an offscreen target at reduced resolution, and is
//   skipped entirely when nothing that affects it changed since the last frame
//   (other layers animate, e.g. pulsing warnings, without re-marching)
//
// Time: up to two volumes ("slots") are sampled per step and blended. Each is
// advected by its storm-motion field (semi-Lagrangian, midpoint rule) by its
// own time offset, which gives interpolation between scans, extrapolation past
// the latest one, and morphing when a new scan replaces the forecast.

import * as maplibregl from 'maplibre-gl';
import { GLSL_STORMS, MAX_STORMS, setStorms, stormsNow, type ShownStorm } from './stormShape.ts';
import { globeView } from './globe.ts';
import { NOISE as BILLOW_N, NOISE_FS as BILLOW_FS } from './CloudTracer.ts';
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MlMap } from 'maplibre-gl';
import { GATE0_KM, GATE_KM, LOOKUP_MIN, LOOKUP_N, LOOKUP_STEP, tiltLookup, type Volume } from '../level2/parse.ts';
import { echoTopKm, type MotionField } from '../level2/prep.ts';
import type { StormCell } from '../level2/storms.ts';

const WARP_N = 768;
const NOISE_N = 32;

const QUAD_VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;

const COMPOSITE_FS = (stands: string) => `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_opacity;
uniform int u_smooth;  // clouds: enlarge with a cubic B-spline, not bilinear (no steps or grain)
uniform sampler2D u_gi;   // light bounced off the things around (Ultra)
uniform int u_bounce;     // 1: add it to the clouds; 2: draw what it adds to the map under them
uniform int u_deep;       // hills and buildings hide what's behind them
uniform sampler2D u_dist; // distance along the ray × opacity, opacity
uniform mat4 u_P, u_invP;
uniform vec2 u_range;     // the depth range MapLibre gave this layer
uniform vec2 u_far;       // Google's cities: their far depths are squeezed (PhotoTiles' squeeze)
uniform sampler2D u_shade0, u_shade1; // sunlight reaching the ground
uniform vec4 u_shadeAt;   // their radii (km), how much of the second, how strong
uniform float u_floor;    // the ground's height (km)
uniform int u_hid;        // 1: where something hides the cloud, the shade it stands in (as in the middle of the view)
out vec4 frag;
${stands}
void rayHere(vec2 uv, out vec3 ro, out vec3 rd) {
  vec4 n4 = u_invP * vec4(uv * 2.0 - 1.0, -1.0, 1.0), f4 = u_invP * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
  ro = n4.xyz / n4.w;
  rd = normalize((f4.xyz * n4.w - n4.xyz * f4.w) * sign(n4.w));
}
float shadeOn(vec2 p) {
  float lit = mix(texture(u_shade0, p / (2.0 * u_shadeAt.x) + 0.5).r, texture(u_shade1, p / (2.0 * u_shadeAt.y) + 0.5).r, u_shadeAt.z);
  return (1.0 - lit) * u_shadeAt.w * (1.0 - smoothstep(0.85, 1.0, length(p) / u_shadeAt.x));
}
/** the cloud 'c' as buildings leave it: only what's in front of them, and its shade on them */
vec4 among(vec4 c, out bool any_) {
  vec2 px = fwidth(v_uv) * 0.3;
  vec3 ro, rd;
  rayHere(v_uv, ro, rd);
  vec2 d = texture(u_dist, v_uv).xy;
  float far = d.y > 0.02 ? d.x / d.y : 1e4;
  vec4 sum = vec4(0.0);
  any_ = false;
  for (int i = 0; i < 5; i++) {
    vec2 uv = clamp(v_uv + (i == 0 ? vec2(0.0) : vec2(i < 3 ? 1.0 : -1.0, (i & 1) == 0 ? 1.0 : -1.0) * px), 0.0, 0.9999);
    float z = standsZ(uv), w = i == 0 ? 2.0 : 1.0;
    if (z > 1.5) { sum += c * w; continue; }
    any_ = true;
    vec4 q = u_invP * vec4(uv * 2.0 - 1.0, z, 1.0);
    vec3 p = q.xyz / q.w;
    vec4 f = c * smoothstep(0.75, 1.3, length(p - ro) / far);
    float sh = shadeOn(p.xy);
    sum += (f + (1.0 - f.a) * sh * vec4(0.0, 0.006, 0.02, 1.0)) * w;
  }
  return sum / 6.0;
}
/** the depth of the cloud here (what's only its shadow on the ground lies on everything) */
float depthHere() {
  vec2 px = 1.0 / vec2(textureSize(u_dist, 0)), d = vec2(0.0);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) d += texture(u_dist, v_uv + vec2(x, y) * px).xy;
  if (d.y < 0.02) return u_range.x;
  vec3 ro, rd;
  rayHere(v_uv, ro, rd);
  if (rd.z < 0.0 && d.x / d.y > 0.8 * (u_floor - ro.z) / rd.z) return u_range.x;
  vec4 q = u_P * vec4(ro + rd * (d.x / d.y), 1.0);
  float z = q.z / q.w;
  if (u_far.y > 0.0 && z > u_far.x) { float u = z - u_far.x; z = u_far.x + u * (1.0 - u_far.x) / (u_far.y + u); }
  return mix(u_range.x, u_range.y, clamp(z * 0.5 + 0.5, 0.0, 0.99999));
}
vec4 spline(vec2 uv) {
  vec2 size = vec2(textureSize(u_tex, 0));
  vec2 x = uv * size - 0.5, i = floor(x), f = x - i;
  // 4×4 texels in four bilinear reads
  vec2 w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0, w1 = (4.0 - 6.0 * f * f + 3.0 * f * f * f) / 6.0;
  vec2 w3 = f * f * f / 6.0, w2 = 1.0 - w0 - w1 - w3;
  vec2 a = w0 + w1, b = w2 + w3;
  vec2 lo = (i - 0.5 + w1 / a) / size, hi = (i + 1.5 + w3 / b) / size;
  return (texture(u_tex, lo) * a.x + texture(u_tex, vec2(hi.x, lo.y)) * b.x) * a.y +
         (texture(u_tex, vec2(lo.x, hi.y)) * a.x + texture(u_tex, hi) * b.x) * b.y;
}
void main() {
  gl_FragDepth = u_deep == 1 ? depthHere() : 0.0;
  frag = u_smooth == 1 ? spline(v_uv) : texture(u_tex, v_uv);
  if (u_bounce > 0) {
    vec3 gi = texture(u_gi, v_uv).rgb;
    if (u_bounce == 2) {
      frag = vec4(gi * (1.0 - frag.a) * u_opacity, 0.0);
      return;
    }
    // most where they're in shade: sunlit cloud is as bright as it gets
    float lum = dot(frag.rgb, vec3(0.2126, 0.7152, 0.0722)) / max(frag.a, 1e-3);
    float cloud = smoothstep(0.12, 0.3, lum);  // (not on the shadows they cast)
    frag.rgb += gi * frag.a * cloud * 0.4 * max(1.0 - lum, 0.0);
  }
  if (u_deep == 1) {
    bool some;
    frag = among(frag, some);
    if (some) gl_FragDepth = u_range.x;
    if (u_hid == 1) {
      vec3 ro, rd;
      rayHere(vec2(0.5), ro, rd);
      if (some || rd.z > -1e-3) discard;
      frag = shadeOn((ro + rd * (u_floor - ro.z) / rd.z).xy) * vec4(0.0, 0.006, 0.02, 1.0);
    }
  }
  frag *= u_opacity;
}`;

// Clouds: each march looks through a slightly different point of its pixels, and is
// averaged into the ones before it at a finer resolution. When the camera has moved, the
// average is first looked up where each bit of cloud was on screen (from its distance),
// and kept within the range of colours the new march shows there, so nothing trails.
const RESOLVE_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_cur;
uniform sampler2D u_hist;
uniform sampler2D u_dist;  // distance along the ray × opacity, opacity
uniform vec2 u_shift;      // this march's offset, in its texture coordinates
uniform float u_mix;
uniform bool u_moved;      // the camera moved since the average was made
uniform bool u_loose;      // the average may be out of date: hold it to the new march
uniform mat4 u_invP;
uniform mat4 u_prevP;
uniform int u_nSpin;
uniform float u_spinMix[${MAX_STORMS * 2}];
uniform vec4 u_spin[${MAX_STORMS * 2}]; // where on screen clouds turn: too quick to average much
out vec4 frag;
// Catmull-Rom (nine bilinear reads): looking the average up again every frame of a move
// with plain bilinear reads would blur it more and more
vec4 sharp(vec2 uv) {
  vec2 size = vec2(textureSize(u_hist, 0));
  vec2 x = uv * size, c = floor(x - 0.5) + 0.5, f = x - c;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f)), w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f)), w3 = f * f * (-0.5 + 0.5 * f), w = w1 + w2;
  vec2 a = (c - 1.0) / size, b = (c + w2 / w) / size, d = (c + 2.0) / size;
  return (texture(u_hist, a) * w0.x + texture(u_hist, vec2(b.x, a.y)) * w.x + texture(u_hist, vec2(d.x, a.y)) * w3.x) * w0.y +
         (texture(u_hist, vec2(a.x, b.y)) * w0.x + texture(u_hist, b) * w.x + texture(u_hist, vec2(d.x, b.y)) * w3.x) * w.y +
         (texture(u_hist, vec2(a.x, d.y)) * w0.x + texture(u_hist, vec2(b.x, d.y)) * w.x + texture(u_hist, d) * w3.x) * w3.y;
}
void main() {
  vec2 at = v_uv - u_shift;
  vec4 cur = texture(u_cur, at);
  frag = cur;
  if (u_mix >= 1.0) return;
  float turns = 0.0;
  for (int i = 0; i < u_nSpin; i++) if (all(greaterThan(v_uv, u_spin[i].xy)) && all(lessThan(v_uv, u_spin[i].zw))) turns = max(turns, u_spinMix[i]);
  vec2 px = 1.0 / vec2(textureSize(u_cur, 0));
  vec4 hist;
  if (u_moved) {
    vec2 d = vec2(0.0);
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) d += texture(u_dist, at + vec2(i, j) * px).xy;
    if (d.y < 0.01) return;  // clear sky
    vec2 ndc = v_uv * 2.0 - 1.0;
    vec4 n4 = u_invP * vec4(ndc, -1.0, 1.0), f4 = u_invP * vec4(ndc, 1.0, 1.0);
    vec3 rd = normalize((f4.xyz * n4.w - n4.xyz * f4.w) * sign(n4.w));
    vec4 q = u_prevP * vec4(n4.xyz / n4.w + rd * (d.x / d.y), 1.0);
    vec2 uv = q.xy / q.w * 0.5 + 0.5;
    if (q.w <= 0.0 || any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return;
    hist = max(sharp(uv), 0.0);
  } else hist = texture(u_hist, v_uv);
  if (u_loose || turns > 0.0) {
    vec4 m = vec4(0.0), m2 = vec4(0.0);
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
      vec4 c = texture(u_cur, at + vec2(i, j) * px);
      m += c;
      m2 += c * c;
    }
    m /= 9.0;
    vec4 sd = 1.25 * sqrt(max(m2 / 9.0 - m * m, 0.0));
    hist = clamp(hist, m - sd, m + sd);
  }
  frag = mix(hist, cur, max(u_mix, turns));
}`;

/** sub-pixel offsets: the (2, 3) Halton sequence, centred */
const OFFSETS = Array.from({ length: 16 }, (_, k) => {
  const h = (base: number) => {
    let f = 1, r = 0;
    for (let i = k + 1; i > 0; i = Math.floor(i / base)) r += (f /= base) * (i % base);
    return r - 0.5;
  };
  return [h(2), h(3)] as const;
});

// Lightning channels: segments widened to quads in screen space; drawn additively
// over the composite, dimmed where the volume in front is opaque.
const BOLT_VS = `#version 300 es
in vec3 a_p;
in vec3 a_q;
in float a_side;
in float a_bright;
uniform mat4 u_P;
uniform vec2 u_vp;
uniform float u_width;
out float v_side;
out float v_bright;
void main() {
  vec4 cp = u_P * vec4(a_p, 1.0);
  vec4 cq = u_P * vec4(a_q, 1.0);
  vec2 sp = cp.xy / cp.w * u_vp, sq = cq.xy / cq.w * u_vp;
  vec2 d = sq - sp;
  d = length(d) > 1e-4 ? normalize(d) : vec2(1.0, 0.0);
  cp.xy += vec2(-d.y, d.x) * a_side * u_width / u_vp * cp.w;
  v_side = a_side;
  v_bright = a_bright;
  gl_Position = cp;
}`;

const BOLT_FS = `#version 300 es
precision highp float;
in float v_side;
in float v_bright;
uniform float u_core;
uniform sampler2D u_vol;
uniform vec4 u_vpRect;
out vec4 frag;
void main() {
  float d = abs(v_side);
  float a = u_core > 0.5 ? 1.0 - smoothstep(0.35, 1.0, d) : exp(-d * d * 3.5) * 0.5;
  float occ = texture(u_vol, (gl_FragCoord.xy - u_vpRect.xy) / u_vpRect.zw).a;
  vec3 c = u_core > 0.5 ? vec3(1.0, 0.98, 1.0) : vec3(0.6, 0.68, 1.0);
  frag = vec4(c * a * v_bright * (1.0 - 0.6 * occ), 0.0);
}`;

/** How finely clouds are drawn: 0 as the grid has them, 1 billows carved into them that shade themselves, 2 finer still. */
export type VolumeDetail = 0 | 1 | 2;

function marchSource(cart: boolean, two: boolean, detail: VolumeDetail, ssr = false) {
  const src = `#version 300 es
#define DETAIL ${cart ? detail : 0}
#define CART ${cart ? 1 : 0}
#define TWO ${two ? 1 : 0}
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
precision highp sampler3D;

uniform mat4 u_invP;
uniform vec2 u_viewport;
uniform float u_R;        // cylinder radius, km
uniform float u_top;      // km MSL
uniform float u_density;
uniform float u_maxSteps;
uniform float u_minStep;
uniform vec2 u_off;       // sub-pixel offset (clouds)
uniform float u_frame;
uniform float u_pix;      // pixel size at rest ÷ this march's (coarser while the camera moves)
uniform vec4 u_clip;      // vertical clip plane: nx, ny, d, enabled
uniform float u_exag;
uniform float u_light;
uniform int u_mode;       // 0 cloud, 1 surface
uniform vec2 u_iso;       // shell levels in intensity units
uniform vec4 u_vis;       // visible code intervals [x,y] and [z,w]
uniform float u_w;        // blend weight of slot 1

// per slot: motion field (km/min), time offset (min), occupancy grid
uniform sampler2D u_mot0;
uniform float u_dt0;
uniform float u_motR0;
uniform sampler3D u_occ0;
uniform vec3 u_occDims0;
uniform vec2 u_occBox0;   // radius, top
#if TWO
uniform sampler2D u_mot1;
uniform float u_dt1;
uniform float u_motR1;
uniform sampler3D u_occ1;
uniform vec3 u_occDims1;
uniform vec2 u_occBox1;
#endif

#if CART
uniform sampler3D u_cart0;
uniform vec2 u_cartBox0;  // radius, top
#if TWO
uniform sampler3D u_cart1;
uniform vec2 u_cartBox1;
#endif
uniform sampler3D u_noise;
uniform sampler3D u_billow;
uniform float u_base;     // cloud base, km MSL
uniform float u_time;     // seconds, drives the boiling of cloud edges
uniform vec3 u_drift;     // export: how far the noise has travelled (km), and 1 to use it
uniform vec3 u_sun;       // direction toward the sun
uniform float u_night;    // 0 day … 1 night: dim, cool moonlit clouds
uniform sampler2D u_shadow0;  // sunlight reaching the ground through each column
uniform sampler2D u_shadow1;
uniform float u_ground;   // height of the map's ground in this frame (km)
uniform float u_shadowK;  // shadow strength (0 = off)
uniform int u_nFlash;     // lightning flashes lighting the cloud from inside
uniform vec4 u_flash[8];  // xyz local km, w brightness
uniform float u_flashR[8];
#if DETAIL > 0
#define STORM_NOISE(p, l) textureLod(u_billow, p, l).rgb
#define STORM_TEXELS ${BILLOW_N.toFixed(1)}
#else
#define STORM_NOISE(p, l) textureLod(u_noise, p, l).rrr
#define STORM_TEXELS ${NOISE_N.toFixed(1)}
#endif
uniform int u_fine;       // how much detail tornadoes get, 0...2
${GLSL_STORMS}
#else
uniform float u_ant;      // antenna height, km MSL
uniform sampler2D u_lut;
uniform sampler2D u_maskLut;
uniform sampler2D u_warp;
uniform int u_useMask;
uniform sampler2DArray u_data0;
uniform sampler2DArray u_mask0;
uniform sampler2D u_tilt0;
uniform int u_nt0;
#if TWO
uniform sampler2DArray u_data1;
uniform sampler2DArray u_mask1;
uniform sampler2D u_tilt1;
uniform int u_nt1;
#endif
#endif

layout(location = 0) out vec4 frag;
#if CART
layout(location = 1) out vec2 dist;  // mean distance of what's seen × opacity, opacity
#endif

const float RE = ${(6371 * 4 / 3).toFixed(3)};
const float G0 = ${GATE0_KM.toFixed(4)};
const float GK = ${GATE_KM.toFixed(4)};

vec2 advect(sampler2D mot, float motR, float dt, vec2 xy) {
  if (dt == 0.0) return xy;
  vec2 m1 = texture(mot, (xy + motR) / (2.0 * motR)).xy;
  vec2 mid = xy - m1 * dt * 0.5;
  vec2 m2 = texture(mot, (mid + motR) / (2.0 * motR)).xy;
  return xy - m2 * dt;
}

// Occupancy: is anything visible in q's cell? Also returns the ray distance to
// the cell's exit (q and the ray share direction rd).
bool occVisible(sampler3D occ, vec3 dims, vec2 box, vec3 q, vec3 rd, out float tExit) {
  vec3 c = vec3((q.xy + box.x) / (2.0 * box.x), q.z / box.y) * dims;
  vec3 ic = floor(c);
  vec3 cellKm = vec3(2.0 * box.x, 2.0 * box.x, box.y) / dims;
  vec3 lo = vec3(ic.xy * cellKm.xy - box.x, ic.z * cellKm.z);
  vec3 hi = lo + cellKm;
  vec3 inv = 1.0 / max(abs(rd), vec3(1e-6));
  vec3 tt = mix((lo - q) * -inv, (hi - q) * inv, step(0.0, rd));
  tExit = min(min(tt.x, tt.y), tt.z);
  if (any(lessThan(ic, vec3(0.0))) || any(greaterThanEqual(ic, dims))) return false;
  vec2 mm = texelFetch(occ, ivec3(ic), 0).rg * 255.0;
  return (mm.y >= u_vis.x && mm.x <= u_vis.y) || (mm.y >= u_vis.z && mm.x <= u_vis.w);
}

struct Smp { vec3 rgb; float a; float k; };

Smp mixSmp(Smp a, Smp b, float w) {
  Smp o;
  float wa = a.a * (1.0 - w), wb = b.a * w;
  o.rgb = (wa + wb) > 1e-5 ? (a.rgb * wa + b.rgb * wb) / (wa + wb) : mix(a.rgb, b.rgb, w);
  o.a = mix(a.a, b.a, w);
  o.k = mix(a.k, b.k, w);
  return o;
}

#if !CART
// LUT row 0: rgb + opacity per km; row 1: r = intensity (0 at threshold → 1 strong)
vec4 lutColor(float code) { return texture(u_lut, vec2((code * 255.0 + 0.5) / 256.0, 0.25)); }
float lutK(float code) { return texture(u_lut, vec2((code * 255.0 + 0.5) / 256.0, 0.75)).r; }
float maskA(float code) { return texture(u_maskLut, vec2((code * 255.0 + 0.5) / 256.0, 0.5)).a; }

Smp samplePolar(sampler2DArray data, sampler2DArray mask, sampler2D tiltLk, int nt, vec3 p) {
  Smp o = Smp(vec3(0.0), 0.0, 0.0);
  vec2 uv = (p.xy + u_R) / (2.0 * u_R);
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return o;
  vec2 en = texture(u_warp, uv).xy;
  float s = length(en);
  float h = p.z - u_ant;
  float phi = s / RE;
  float Rr = RE + h;
  float x = Rr * sin(phi);
  float y = Rr * cos(phi) - RE;
  float elev = degrees(atan(y, x));
  int k = int(floor((elev - ${LOOKUP_MIN.toFixed(1)}) / ${LOOKUP_STEP} + 0.5));
  if (k < 0 || k >= ${LOOKUP_N}) return o;
  float f = texelFetch(tiltLk, ivec2(k, 0), 0).r;
  if (f < 0.0) return o;
  float r = sqrt(x * x + y * y);
  float gate = (r - G0) / GK;
  float width = float(textureSize(data, 0).x);
  if (gate < -0.5 || gate > width - 0.5) return o;
  float az = atan(en.x, en.y) / 6.283185307 + 1.0;  // wraps via REPEAT
  float t0 = floor(f);
  float t1 = min(t0 + 1.0, float(nt - 1));
  float w = f - t0;
  vec2 tc = vec2((gate + 0.5) / width, az);
  float c0 = texture(data, vec3(tc, t0)).r;
  float c1 = texture(data, vec3(tc, t1)).r;
  vec4 a = lutColor(c0);
  vec4 b = lutColor(c1);
  float wa = a.a * (1.0 - w), wb = b.a * w;
  o.rgb = (wa + wb) > 1e-5 ? (a.rgb * wa + b.rgb * wb) / (wa + wb) : mix(a.rgb, b.rgb, w);
  o.a = mix(a.a, b.a, w);
  o.k = mix(lutK(c0), lutK(c1), w);
  if (u_useMask == 1 && (o.a > 0.0 || o.k > 0.0)) {
    float mw = float(textureSize(mask, 0).x);
    vec2 mc = vec2((gate + 0.5) / mw, az);
    float m = mix(maskA(texture(mask, vec3(mc, t0)).r), maskA(texture(mask, vec3(mc, t1)).r), w);
    o.a *= m;
    o.k *= m;
  }
  return o;
}

Smp sampleAll(vec3 q0, vec3 q1) {
  Smp a = samplePolar(u_data0, u_mask0, u_tilt0, u_nt0, q0);
#if TWO
  Smp b = samplePolar(u_data1, u_mask1, u_tilt1, u_nt1, q1);
  return mixSmp(a, b, u_w);
#else
  return a;
#endif
}

vec3 normalAt(vec3 q0, vec3 q1) {
  // tetrahedral central differences: 4 samples instead of 6
  const vec2 h = vec2(1.0, -1.0);
  vec3 e = vec3(0.45, 0.45, 0.25) * 0.5773;
  vec3 a = h.xyy * e, b = h.yyx * e, c = h.yxy * e, d = h.xxx * e;
  vec3 grad = h.xyy * sampleAll(q0 + a, q1 + a).k + h.yyx * sampleAll(q0 + b, q1 + b).k +
              h.yxy * sampleAll(q0 + c, q1 + c).k + h.xxx * sampleAll(q0 + d, q1 + d).k;
  grad.z /= u_exag;
  float l = length(grad);
  return l > 1e-6 ? -grad / l : vec3(0.0, 0.0, 1.0);
}

const vec3 LIGHT = vec3(-0.4383, -0.3409, 0.8318);

vec3 shadeSurface(vec3 col, vec3 n, vec3 rd, float z) {
  float diff = max(dot(n, LIGHT), 0.0);
  float wrap = 0.5 + 0.5 * dot(n, LIGHT);
  vec3 hv = normalize(LIGHT - rd);
  float spec = pow(max(dot(n, hv), 0.0), 28.0);
  float rim = pow(1.0 - abs(dot(n, rd)), 2.5);
  float ao = 0.75 + 0.25 * clamp((z - 1.0) / 8.0, 0.0, 1.0);
  return col * (0.28 + 0.55 * diff + 0.25 * wrap) * ao + vec3(0.35) * spec + col * rim * 0.35;
}
#else
vec4 sampleCart(sampler3D tex, vec2 box, vec3 q) {
  vec3 uvw = vec3((q.xy + box.x) / (2.0 * box.x), q.z / box.y);
  if (any(lessThan(uvw, vec3(0.0))) || any(greaterThan(uvw, vec3(1.0)))) return vec4(0.0);
  return textureLod(tex, uvw, 0.0);
}
// both scans' clouds, blended
vec4 cloudMix(vec3 q0, vec3 q1) {
  vec4 s = sampleCart(u_cart0, u_cartBox0, q0);
#if TWO
  vec4 s1 = sampleCart(u_cart1, u_cartBox1, q1);
  if (u_w > 1.0) {
    // carried past the latest scan: only the density follows the trend, and growth
    // only strengthens cloud the latest scan already has (no new features appear);
    // light and material stay those of the latest scan
    float e = u_w - 1.0;
    // (faint echo is left alone, or a boost would lift it past the edge erosion)
    float grow = max(s1.r - s.r, 0.0) * smoothstep(0.12, 0.3, s1.r), decay = max(s.r - s1.r, 0.0);
    s = vec4(clamp(s1.r + e * (0.6 * grow - decay), 0.0, 1.0), s1.gba);
  } else s = mix(s, s1, u_w);
#endif
  return s;
}
vec4 cloudAt(vec3 p) {
  vec3 q0 = vec3(advect(u_mot0, u_motR0, u_dt0, p.xy), p.z), q1 = q0;
#if TWO
  q1 = vec3(advect(u_mot1, u_motR1, u_dt1, p.xy), p.z);
#endif
  return cloudMix(q0, q1);
}
vec3 albedoOf(float code) {
  float m = code * 3.0;  // 0 cloud, 1 rain, 2 hail, 3 debris
  vec3 rainC = vec3(0.52, 0.57, 0.64);
  vec3 hailC = vec3(0.82, 0.9, 1.0);
  vec3 debrisC = vec3(0.34, 0.27, 0.2);
  return m < 1.0 ? mix(vec3(1.0), rainC, m) : m < 2.0 ? mix(rainC, hailC, m - 1.0) : mix(hailC, debrisC, m - 2.0);
}
vec3 shade(vec4 s, float sunT, float skyT, float fwd) {
  vec3 col = albedoOf(s.b) * (vec3(1.0, 0.96, 0.88) * (0.06 + 1.05 * sunT + fwd) + vec3(0.5, 0.6, 0.76) * (0.18 + 0.42 * skyT));
  return col * mix(vec3(1.0), vec3(0.3, 0.34, 0.43), u_night);
}
#if DETAIL > 0
// Billows cut into the grid's soft cloud, as the ray tracer does (CloudTracer): rounded heads
// from three or four sizes of noise, riding with the storms. e: the grid's extinction there.
// around: how thick the cloud is thereabouts, so thin veils and solid towers are carved alike.
float around0(vec3 q0, vec3 q1) {
  vec3 uvw = vec3((q0.xy + u_cartBox0.x) / (2.0 * u_cartBox0.x), q0.z / u_cartBox0.y);
  float a = textureLod(u_cart0, uvw, 2.4).r;
#if TWO
  uvw = vec3((q1.xy + u_cartBox1.x) / (2.0 * u_cartBox1.x), q1.z / u_cartBox1.y);
  a = mix(a, textureLod(u_cart1, uvw, 2.4).r, min(u_w, 1.0));
#endif
  return a;
}
float heads(vec3 q, float l, bool rough) {
  vec3 a = textureLod(u_billow, q / 17.0 - vec3(0.0, 0.0, u_time * 0.0012), max(l - 4.09, 0.0)).rgb;
  vec2 small = vec2(0.5);
  if (!rough) {
    small.x = textureLod(u_billow, q / 4.7 + a.r * 0.12 - vec3(0.0, 0.0, u_time * 0.003), max(l - 2.23, 0.0)).b;
#if DETAIL > 1
    small.y = textureLod(u_billow, q.zxy / 1.7 + 0.37, max(l - 0.77, 0.0)).g;
#endif
  }
  return 1.0 - (a.r * 0.16 + a.g * 0.48 + small.x * 0.25 + small.y * 0.11);
}
float carved(float e, float around, vec3 p, float foot, bool rough) {
  float l = log2(max(foot, 1e-3) * ${BILLOW_N.toFixed(1)});
  vec3 at;
  vec2 wh = u_nStorm > 0 ? whirl(p, at) : vec2(0.0);
  float n = wh.x < 0.99 ? heads(vec3(p.xy - u_drift.xy, p.z * u_exag), l, rough) : 0.0;
  if (wh.x > 0.0) n = mix(n, heads(vec3(at.xy, p.z * u_exag), l, rough), wh.x);
  if (wh.y > 0.0) n += 0.13 * wh.y * bands(at, u_exag);
  n = clamp((n - 0.5) * 2.0 + 0.5, 0.0, 1.0);
  float top = clamp(around * 2.6, max(e, 0.04), 1.0);
  float c = min(top * smoothstep(n * 0.8, n * 0.8 + 0.22, e / top), min(1.0, e * 1.35));
  return mix(e, c, smoothstep(u_base - 0.3, u_base + 0.3, p.z));
}
float sigmaOf(float e) { return e * (5.0 + ${detail > 1 ? '22.0' : '14.0'} * smoothstep(0.15, 0.7, e)) * u_density; }
#endif
#endif

void main() {
  vec2 ndc = (gl_FragCoord.xy + u_off) / u_viewport * 2.0 - 1.0;
  vec4 n4 = u_invP * vec4(ndc, -1.0, 1.0);
  vec4 f4 = u_invP * vec4(ndc, 1.0, 1.0);
  vec3 ro = n4.xyz / n4.w;
  // direction without dividing by the far point's w: at steep pitch MapLibre's far
  // plane lies past the horizon, where that w changes sign and rf - ro would point
  // backwards (rays above that line marched the wrong way: a hard cut in the clouds)
  vec3 rd = normalize((f4.xyz * n4.w - n4.xyz * f4.w) * sign(n4.w));
  // angle one pixel spans (taken before any discard, so derivatives are valid):
  // distance × this = a pixel's footprint, used to fade detail that can't be resolved
  float pixAng = max(length(dFdx(rd)), length(dFdy(rd)));

  // slab test against [z = 0, z = top]
  // not limited by the far plane: at low, steep views it sits just past the visible
  // ground and would cut distant clouds off in a straight line (the slab and
  // cylinder below bound the ray instead)
  float tn = 0.0, tf = 1e6;
  if (abs(rd.z) < 1e-6) {
    if (ro.z < 0.0 || ro.z > u_top) discard;
  } else {
    float ta = (0.0 - ro.z) / rd.z, tb = (u_top - ro.z) / rd.z;
    tn = max(tn, min(ta, tb));
    tf = min(tf, max(ta, tb));
  }
  // infinite vertical cylinder of radius R
  float a = dot(rd.xy, rd.xy);
  float b = dot(ro.xy, rd.xy);
  float c = dot(ro.xy, ro.xy) - u_R * u_R;
  if (a < 1e-9) {
    if (c > 0.0) discard;
  } else {
    float disc = b * b - a * c;
    if (disc < 0.0) discard;
    float sq = sqrt(disc);
    tn = max(tn, (-b - sq) / a);
    tf = min(tf, (-b + sq) / a);
  }
  if (tf <= tn) discard;

  float seg = tf - tn;
  float dt = max(u_minStep, seg / u_maxSteps);
#if CART
  float dt0 = dt, lowIn[${MAX_STORMS}], lowOut[${MAX_STORMS}];
  for (int i = 0; i < u_nStorm; i++) {
    // the stretch of the ray under each storm
    vec2 o = ro.xy - u_storm[i].xy;
    float aa = max(dot(rd.xy, rd.xy), 1e-9), bb = dot(o, rd.xy), dd = bb * bb - aa * (dot(o, o) - LOW_R * LOW_R);
    float z0 = (u_ground - ro.z) / (abs(rd.z) < 1e-6 ? 1e-6 : rd.z), z1 = (u_base + 0.4 - ro.z) / (abs(rd.z) < 1e-6 ? 1e-6 : rd.z);
    lowIn[i] = max(max(min(z0, z1), (-bb - sqrt(max(dd, 0.0))) / aa), tn);
    lowOut[i] = dd > 0.0 ? min(min(max(z0, z1), (-bb + sqrt(max(dd, 0.0))) / aa), tf) : -1.0;
  }
#endif
#if DETAIL > 0
  // steps about as long as a pixel is wide there
  float fine = pixAng * u_pix;
  dt = max(u_minStep, tn * fine);
#endif
#if CART
  // evenly spread between neighbours, and over successive frames, so it averages out
  float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + u_frame * 0.61803399);
#else
  float jitter = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
#endif
  vec4 acc = vec4(0.0);
  float far = 0.0;
  float t = tn + dt * jitter;
  float prevK = 0.0;
  vec3 prevP = ro + rd * t;
  bool prevClipped = true;
  for (int i = 0; i < 1400; i++) {
    if (t >= tf) break;
#if DETAIL > 0
    dt = max(u_minStep, t * fine);
#elif CART
    dt = dt0;
#endif
#if CART
    bool low = false;
    float next = 1e9;
    for (int k = 0; k < u_nStorm; k++) {
      if (t >= lowIn[k] && t < lowOut[k]) low = true;
      else if (t < lowIn[k] && lowOut[k] > lowIn[k]) next = min(next, lowIn[k] - t);
    }
    float px = t * pixAng * u_pix;  // what a pixel covers there
    if (low) dt = min(dt, lowStride(ro + rd * t, px, u_fine));
#endif
    vec3 p = ro + rd * t;
    if (u_clip.w > 0.5 && dot(u_clip.xy, p.xy) + u_clip.z > 0.0) {
      prevClipped = true;
      prevK = 0.0;
      t += dt;
      continue;
    }
    vec3 q0 = vec3(advect(u_mot0, u_motR0, u_dt0, p.xy), p.z);
    float e0;
    bool vis = occVisible(u_occ0, u_occDims0, u_occBox0, q0, rd, e0);
#if TWO
    vec3 q1 = vec3(advect(u_mot1, u_motR1, u_dt1, p.xy), p.z);
    float e1;
    vis = occVisible(u_occ1, u_occDims1, u_occBox1, q1, rd, e1) || vis;
    e0 = min(e0, e1);
#else
    vec3 q1 = q0;
#endif
#if CART
    e0 = min(e0, next);
    vis = vis || low;
#endif
    if (!vis) {
      // empty cell: jump to its far side, staying on the step lattice
      float tNew = t + max(e0, 0.0) + 1e-3;
      t += max(dt, ceil((tNew - t) / dt) * dt);
      prevK = 0.0;
      prevClipped = false;
      prevP = ro + rd * (t - dt);
      continue;
    }
    t += dt;
#if CART
    vec4 s = cloudMix(q0, q1);
    vec3 hang = vec3(0.0);
    if (low) {
      hang = under(p, u_time, px, u_fine, true);
    }
    if (u_nStorm > 0 && p.z < u_base + 0.2) s.r *= cleared(p);
    float ext = s.r;
#if DETAIL > 0
    if (max(ext, hang.x) < 0.004) { if (!low) t += dt; continue; }  // (strides through clear air)
    float foot = t * fine, near = around0(q0, q1);
    if (ext >= 0.004) ext = carved(ext, near, p, foot, false);
    if (max(ext, hang.x) <= 0.002) continue;
    float sigma = sigmaOf(ext);
    // The billows shade themselves: a short walk toward the sun through the same detail,
    // then the grid's own light for all the cloud beyond. Light scattered many times gets
    // through far more than a straight ray would: the slower terms.
    float od = 0.0, reach = 0.0, st = ${detail > 1 ? '0.12' : '0.22'};
    vec4 v = s;
    vec3 o = vec3(0.0);
    if (acc.a < 0.9 && hang.x <= ext) {
      for (int k = 0; k < ${detail > 1 ? 6 : 3}; k++) {
        o = u_sun * (reach + st * 0.6);
        v = cloudMix(q0 + o, q1 + o);
        if (v.r > 0.004) od += sigmaOf(carved(v.r, near, p + o, max(foot, st * 0.5), k > ${detail > 1 ? 3 : 1})) * st;
        reach += st;
        st *= 1.7;
      }
    }
    float beyond = mix(1.0, pow(v.g, 0.65), smoothstep(0.0, 0.06, v.r));
    float sunT = beyond * (0.55 * exp(-od * 1.2) + 0.3 * exp(-od * 0.25) + 0.15 * exp(-od * 0.05));
    float skyT = s.a;
#if DETAIL > 1
    // and less of the sky reaches into the creases
    o = vec3(0.0, 0.0, 0.45);
    v = cloudMix(q0 + o, q1 + o);
    skyT *= 0.45 + 0.55 * exp(-sigmaOf(carved(v.r, near, p + o, 0.3, true)) * 0.2);
#endif
#else
    if (max(ext, hang.x) < 0.004) continue;
    // cloud edges billow: erode thin extinction with noise that travels with the cloud
    float above = smoothstep(u_base - 0.3, u_base + 0.3, p.z);
    // Fine detail evolves in place: three offset copies of the noise fade in and out
    // in turn (renormalised so contrast stays constant), and drift upward like
    // rising turrets. Shapes churn without the cloud itself going anywhere.
    // (exported video: carried at the storms' mean motion, so it doesn't jump at each new scan)
    vec3 qn = u_drift.z > 0.5 ? vec3(p.xy - u_drift.xy, p.z) : q0;
    vec3 qa = qn * vec3(0.07, 0.07, 0.16);
    vec3 qb = qn * vec3(0.19, 0.19, 0.4) + vec3(0.0, 0.0, -u_time * 0.012);
    float ph = u_time * 0.21;
    vec3 wt = max(vec3(0.0), 0.5 + 0.5 * cos(ph + vec3(0.0, 2.094, 4.189)));
    // read at the mip level a pixel (or a step) covers: finer detail would alias into speckle
    float lod = log2(max(max(t * pixAng * u_pix * 1.7, dt), 1e-3) * float(${NOISE_N}));
    float lf = max(lod + log2(0.19), 0.0), lc = max(lod + log2(0.07), 0.0);
    vec3 nb = vec3(textureLod(u_noise, qb, lf).r, textureLod(u_noise, qb + vec3(0.37, 0.71, 0.13), lf).r,
                   textureLod(u_noise, qb + vec3(0.83, 0.29, 0.57), lf).r) - 0.5;
    float fine = 0.5 + dot(wt, nb) / max(length(wt), 1e-3);
    float coarse = textureLod(u_noise, qa + vec3(0.0, 0.0, -u_time * 0.004), lc).r;
    // Far away (low over the horizon) a pixel or a step covers more than the noise
    // wavelength: unresolved detail would just sparkle as it animates, so it fades
    // to its mean (fine ~5 km, coarse ~14 km wavelengths).
    // seen at a grazing angle a pixel smears across the cloud tops, so its
    // footprint there grows as the ray flattens out
    float foot = max(t * pixAng / max(abs(rd.z), 0.08), dt);
    fine = mix(fine, 0.5, smoothstep(1.0, 3.0, foot));
    coarse = mix(coarse, 0.5, smoothstep(3.0, 8.0, foot));
    float nz = coarse * 0.62 + fine * 0.38;
    if (u_nStorm > 0) {
      vec3 at;
      vec2 wh = whirl(p, at);
      if (wh.x > 0.0) nz = mix(nz, textureLod(u_noise, at * vec3(0.07, 0.07, 0.16), lc).r * 0.62 + textureLod(u_noise, at * vec3(0.19, 0.19, 0.4), lf).r * 0.38, wh.x);
      nz += 0.13 * wh.y * bands(at, u_exag);
    }
    float er = clamp(ext * 1.35 - 0.75 * nz * (1.0 - ext) - 0.06, 0.0, 1.0);
    ext = mix(ext, er, above);
    if (max(ext, hang.x) <= 0.0) continue;
    float sigma = ext * 6.0 * u_density;
    float sunT = pow(s.g, 0.65);
    float skyT = s.a;
#endif
    if (hang.x > ext) {
      ext = hang.x;
      sunT = hang.z;
      skyT = mix(0.2, 0.3, hang.y);
      sigma = max(sigma, ext * LOW_SIGMA * u_density);
    }
    float alpha = 1.0 - exp(-sigma * dt);
    vec3 alb = albedoOf(s.b);
    // (droplets to dirt; the shading below multiplies by the grid's own)
    vec3 tint = vec3(1.0);
    if (hang.x > 0.0 && hang.x >= ext) {
      tint = mix(vec3(0.74, 0.77, 0.81), vec3(0.4, 0.355, 0.305), hang.y) / max(alb, 0.05);
      alb *= tint;
    }
    // forward scattering brightens edges seen against the sun (silver lining)
    float fwd = pow(max(dot(rd, u_sun), 0.0), 6.0) * (1.0 - ext) * 0.8;
    vec3 col = shade(s, sunT, skyT, fwd) * tint;
#if DETAIL > 0
    // (a soft shoulder: sunlit heads keep their shape instead of all reaching white)
    col = 1.0 - exp(-col * vec3(1.42, 1.44, 1.5));
#endif
    float fl = 0.0;
    for (int f = 0; f < 8; f++) {
      if (f >= u_nFlash) break;
      vec3 d = p - u_flash[f].xyz;
      d.z *= 1.4;  // light spreads more sideways than up and down
      float r = u_flashR[f];
      fl += u_flash[f].w * exp(-dot(d, d) / (r * r));
    }
    // a flash lights the cloud from within, scattering out through it
    col += alb * vec3(0.76, 0.83, 1.0) * fl * 4.5;
    acc.rgb += (1.0 - acc.a) * alpha * min(col, vec3(1.2 + fl * 2.0));
    far += (1.0 - acc.a) * alpha * t;
    acc.a += (1.0 - acc.a) * alpha;
    if (acc.a > 0.985) break;
#else
    Smp s = sampleAll(q0, q1);
    if (u_mode == 1) {
      // isosurfaces: translucent shell at the threshold, solid core inside
      for (int lv = 0; lv < 2; lv++) {
        float iso = lv == 0 ? u_iso.x : u_iso.y;
        bool entering = s.k >= iso && (prevK < iso || prevClipped);
        if (!entering) continue;
        float fr = prevClipped ? 1.0 : clamp((iso - prevK) / max(s.k - prevK, 1e-5), 0.0, 1.0);
        vec3 ph = mix(prevP, p, fr);
        vec3 dq = ph - p;
        // on the clip plane the cut face is flat: use the plane normal
        vec3 nrm = prevClipped && u_clip.w > 0.5 ? vec3(u_clip.xy, 0.0) * -1.0 : normalAt(q0 + dq, q1 + dq);
        if (dot(nrm, rd) > 0.0) nrm = -nrm;
        Smp sh = sampleAll(q0 + dq, q1 + dq);
        vec3 col = shadeSurface(sh.rgb, nrm, rd, ph.z);
        float al = lv == 0 ? clamp(0.22 * u_density, 0.0, 0.9) : clamp(0.88 * u_density, 0.0, 1.0);
        acc.rgb += (1.0 - acc.a) * al * col;
        acc.a += (1.0 - acc.a) * al;
      }
      prevK = s.k;
      prevP = p;
      prevClipped = false;
      if (acc.a > 0.985) break;
      continue;
    }
    prevClipped = false;
    if (s.a <= 0.002) continue;
    // opacity per km, corrected for step length
    float alpha = 1.0 - pow(1.0 - min(s.a * u_density, 0.995), dt);
    vec3 col = s.rgb;
    float shade = 0.7 + 0.3 * clamp((p.z - 1.0) / 9.0, 0.0, 1.0);
    if (u_light > 0.5 && s.k > u_iso.x * 0.5) {
      vec3 nrm = normalAt(q0, q1);
      float diff = max(dot(nrm, LIGHT), 0.0);
      shade *= 0.55 + 0.6 * diff;
    }
    col *= shade;
    acc.rgb += (1.0 - acc.a) * alpha * col;
    acc.a += (1.0 - acc.a) * alpha;
    if (acc.a > 0.985) break;
#endif
  }
#if CART
  // Cloud shadows on the ground: the farthest thing along the ray, so they sit
  // behind every cloud already accumulated and darken only the map beneath.
  if (u_shadowK > 0.0 && rd.z < -1e-4 && acc.a < 0.985) {
    float tg = (u_ground - ro.z) / rd.z;
    vec3 g = ro + rd * tg;
    float rg = length(g.xy);
    if (tg > 0.0 && rg < u_R) {
      vec2 g0 = advect(u_mot0, u_motR0, u_dt0, g.xy);
      float lit = texture(u_shadow0, (g0 + u_cartBox0.x) / (2.0 * u_cartBox0.x)).r;
#if TWO
      vec2 g1 = advect(u_mot1, u_motR1, u_dt1, g.xy);
      float lit1 = texture(u_shadow1, (g1 + u_cartBox1.x) / (2.0 * u_cartBox1.x)).r;
      lit = u_w > 1.0 ? lit1 : mix(lit, lit1, u_w);
#endif
      // fades out toward the edge of the volume, so its rim leaves no hard line
      float sh = (1.0 - lit) * u_shadowK * (1.0 - u_night) * (1.0 - smoothstep(0.85, 1.0, rg / u_R));
      acc.rgb += (1.0 - acc.a) * sh * vec3(0.0, 0.006, 0.02);
      far += (1.0 - acc.a) * sh * tg;
      acc.a += (1.0 - acc.a) * sh;
    }
  }
#endif
  if (acc.a < 0.003) discard;
  frag = acc;
#if CART
  dist = vec2(far, acc.a);
#endif
}`;
  return ssr ? src.slice(0, src.indexOf('void main()')).replace('layout(location = 1) out vec2 dist;', '') + SSR_MAIN : src;
}

// ---- Ultra: light between the clouds and what's around them, from what's on screen ----
//
// Both work on the finished picture of the clouds and how far away each part of it is.

/** shared: where things on screen are. Distances are along each pixel's own ray. */
const SCREEN = `
uniform mat4 u_P;
uniform mat4 u_prevP;
uniform sampler2D u_shown;   // the clouds as averaged so far (premultiplied)
uniform sampler2D u_distT;   // distance × opacity, opacity
uniform sampler2D u_last;    // this pass's own running average
uniform float u_mix;         // how much of it the new picture replaces
uniform float u_seed;
float rnd1(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))) + u_seed * 0.61803399); }
float rnd2(vec2 p) { return fract(52.9829189 * fract(dot(p.yx + 37.0, vec2(0.06711056, 0.00583715))) + u_seed * 0.75487767); }
void rayAt(vec2 uv, out vec3 ro, out vec3 rd) {
  vec4 n4 = u_invP * vec4(uv * 2.0 - 1.0, -1.0, 1.0), f4 = u_invP * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
  ro = n4.xyz / n4.w;
  rd = normalize((f4.xyz * n4.w - n4.xyz * f4.w) * sign(n4.w));
}
bool inside(vec2 uv) { return all(greaterThan(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0))); }
vec4 averaged(vec4 now, vec3 p) {
  vec4 q = u_prevP * vec4(p, 1.0);
  vec2 uv = q.xy / q.w * 0.5 + 0.5;
  return q.w > 0.0 && inside(uv) ? mix(texture(u_last, uv), now, u_mix) : now;
}`;

// Bounce light (SSGI): each pixel looks at the lit things around it on screen, clouds and
// ground, and adds up what they throw its way. Bright storms light the land under them, the
// ground lights the clouds' undersides, and one tower lights the next.
const GI_FS = `#version 300 es
precision highp float;
uniform mat4 u_invP;
uniform vec2 u_viewport;
uniform float u_ground;
uniform float u_exag;
uniform sampler2D u_map;     // the map under the clouds
out vec4 frag;
${SCREEN}
const float REACH = 28.0;  // km
// what's seen there, and where: mostly cloud, else the ground (false: sky)
bool seen(vec2 uv, out vec3 p, out float a, out float km) {
  vec3 ro, rd;
  rayAt(uv, ro, rd);
  vec2 d = texture(u_distT, uv).xy;
  a = d.y;
  if (a > 0.5) km = d.x / d.y;
  else {
    km = (u_ground - ro.z) / rd.z;
    if (rd.z > -1e-4 || km < 0.0) {
      if (a < 0.05) return false;
      km = d.x / d.y;
    }
  }
  p = ro + rd * km;
  return true;
}
void main() {
  vec2 uv = gl_FragCoord.xy / u_viewport;
  frag = vec4(0.0);
  vec3 p, q, ro, rd, ro2, rd2;
  float a, b, km, km2;
  rayAt(uv, ro, rd);
  rayAt(uv + vec2(0.0, 1.0 / u_viewport.y), ro2, rd2);
  float ang = length(rd2 - rd);
  if (!seen(uv, p, a, km)) return;
  bool ground = p.z < u_ground + 0.4;
  float px = max(km * ang, 1e-4);                         // km a pixel spans there
  float reach = clamp(REACH / px, 4.0, u_viewport.y * 0.5);
  float turn = rnd1(gl_FragCoord.xy) * 6.2831853, along = rnd2(gl_FragCoord.xy);
  vec3 sum = vec3(0.0);
  const int DIRS = 4, STEPS = 6;
  for (int i = 0; i < DIRS; i++) {
    float th = turn + float(i) * 1.5707963;
    vec2 dir = vec2(cos(th), sin(th));
    for (int k = 0; k < STEPS; k++) {
      float u = (float(k) + along) / float(STEPS);
      float r = reach * u * u;
      vec2 at = uv + dir * r / u_viewport;
      if (!inside(at) || !seen(at, q, b, km2)) continue;
      vec4 c = texture(u_shown, at);
      vec3 light = c.rgb + (1.0 - c.a) * texture(u_map, at).rgb;
      vec3 v = (q - p) * vec3(1.0, 1.0, u_exag);
      float d2 = dot(v, v);
      float face = ground ? max(v.z, 0.0) / sqrt(d2 + 1e-3) : 0.5;  // (a cloud takes light from all sides)
      float wide = km2 * ang;
      // the patch of scene this look stands for: a ring segment, as big as it is there
      float patch_ = 6.2831853 * r * reach * 2.0 * u / float(STEPS * DIRS) * wide * wide;
      sum += light * min(face * patch_ / (3.14159265 * (d2 + 1.0)), 0.5);
    }
  }
  frag = averaged(vec4(min(sum, vec3(1.5)), 1.0), p);
}`;

// Reflections (SSR): off the water's waves, the ray is followed across the screen to the
// clouds in view, at their full detail. What it can't find there (off the edge of the
// screen, or behind something) is marched through the cloud volume instead, more simply.
const SSR_MAIN = `
uniform sampler2D u_surf;    // the water in view (WaterLayer's surface)
uniform sampler2D u_solid;   // buildings standing in front of it
uniform int u_hasSolid;
${SCREEN}
void main() {
  vec2 uv = gl_FragCoord.xy / u_viewport;
  frag = vec4(0.0);
  vec3 ro, rd;
  rayAt(uv, ro, rd);
  float tg = (u_ground - ro.z) / rd.z;
  if (rd.z > -1e-4 || tg < 0.0) return;
  vec4 w = texture(u_surf, uv);
  if (u_hasSolid == 1) w.a *= 1.0 - texture(u_solid, uv).a;
  if (w.a < 0.01) return;
  vec3 g = ro + rd * tg;
  // one facet of the waves: those drawn, and by chance those too small to see (calmed, as
  // the ray tracer does, so a storm's image doesn't smear away). Heights as they're shown.
  vec3 V = -normalize(vec3(rd.xy, rd.z * u_exag));
  float an = 6.2831853 * rnd1(gl_FragCoord.xy), j = rnd2(gl_FragCoord.xy);
  float am = fract(j * 7.31 + u_seed * 0.569840291);
  vec2 slope = w.xy / sqrt(max(0.05, 1.0 - dot(w.xy, w.xy))) + sqrt(-w.z * 0.3 * log(1.0 - am * 0.99)) * vec2(cos(an), sin(an));
  vec3 H = normalize(vec3(slope, 1.0));
  float vh = dot(V, H);
  vec4 found = vec4(0.0);
  if (vh > 0.0) {
    float F = 0.04 + 0.96 * pow(1.0 - vh, 5.0);
    F = min(F * min(vh / max(V.z * H.z, 1e-3), 2.0), 1.0) * w.a;
    vec3 R = reflect(-V, H);
    vec3 d = normalize(vec3(R.xy, max(abs(R.z), 1e-3) / u_exag));
    // out of the top or the rim of the clouds' box
    float gb = dot(g.xy, d.xy), ga = max(dot(d.xy, d.xy), 1e-6), gc = dot(g.xy, g.xy) - u_R * u_R;
    float end = gc < 0.0 ? min((u_top - g.z) / d.z, (-gb + sqrt(gb * gb - ga * gc)) / ga) : 0.0;
    float first = min(0.6 / max(d.z, 1e-3), end * 0.25);
    // across the screen
    const int N = 40;
    for (int i = 0; i < N; i++) {
      float s = (float(i) + j) / float(N), t = first + (end - first) * s * s;
      if (t >= end || found.a > 0.97) break;
      vec3 p = g + d * t;
      vec4 c4 = u_P * vec4(p, 1.0);
      vec2 at = c4.xy / c4.w * 0.5 + 0.5;
      if (c4.w <= 0.0 || !inside(at)) break;
      vec2 dd = texture(u_distT, at).xy;
      if (dd.y < 0.02) continue;
      vec3 o2, r2;
      rayAt(at, o2, r2);
      float thick = 2.0 + (end - first) * 2.0 * s / float(N);
      float hit = 1.0 - smoothstep(thick * 0.6, thick, abs(length(p - o2) - dd.x / dd.y));
      if (hit <= 0.0) continue;
      vec4 c = texture(u_shown, at) * hit;
      found += (1.0 - found.a) * c;
    }
    // through the volume
    if (found.a < 0.9) {
      vec4 m = vec4(0.0);
      const int M = 36;
      for (int i = 0; i < M; i++) {
        float s = (float(i) + j) / float(M), t = first + (end - first) * s * s, dt = (end - first) * 2.0 * s / float(M);
        vec3 p = g + d * t;
        vec4 v = cloudAt(p);
        float e = clamp(v.r * 1.725 - 0.435, 0.0, 1.0);
        if (e <= 0.0) continue;
        float al = 1.0 - exp(-e * 6.0 * u_density * dt);
        m.rgb += (1.0 - m.a) * al * min(shade(v, pow(v.g, 0.65), v.a, 0.0), vec3(1.2));
        m.a += (1.0 - m.a) * al;
        if (m.a > 0.97) break;
      }
      found += (1.0 - found.a) * m;
    }
    found *= F;
  }
  frag = averaged(found, g);
}`;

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

function mul(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const o = new Float64Array(16);
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 4; j++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + j] * b[i * 4 + k];
      o[i * 4 + j] = s;
    }
  return o;
}

function invert(m: ArrayLike<number>): Float64Array | null {
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = Array.from(m);
  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) return null;
  det = 1 / det;
  return Float64Array.from([
    (a11 * b11 - a12 * b10 + a13 * b09) * det,
    (a02 * b10 - a01 * b11 - a03 * b09) * det,
    (a31 * b05 - a32 * b04 + a33 * b03) * det,
    (a22 * b04 - a21 * b05 - a23 * b03) * det,
    (a12 * b08 - a10 * b11 - a13 * b07) * det,
    (a00 * b11 - a02 * b08 + a03 * b07) * det,
    (a32 * b02 - a30 * b05 - a33 * b01) * det,
    (a20 * b05 - a22 * b02 + a23 * b01) * det,
    (a10 * b10 - a11 * b08 + a13 * b06) * det,
    (a01 * b08 - a00 * b10 - a03 * b06) * det,
    (a30 * b04 - a31 * b02 + a33 * b00) * det,
    (a21 * b02 - a20 * b04 - a23 * b00) * det,
    (a11 * b07 - a10 * b09 - a12 * b06) * det,
    (a00 * b09 - a01 * b07 + a02 * b06) * det,
    (a31 * b01 - a30 * b03 - a32 * b00) * det,
    (a20 * b03 - a21 * b01 + a22 * b00) * det,
  ]);
}

const DEG = Math.PI / 180;

export interface VolumeStyle {
  /** 256×2 RGBA transfer function for the displayed moment (alpha = opacity per km) */
  lut: Uint8Array;
  /** 256×4 RGBA; alpha masks the displayed moment by reflectivity. null = no mask */
  maskLut: Uint8Array | null;
  density: number;
  /** isosurface levels (intensity units): outer shell, inner core */
  iso: [number, number];
  /** cloud base, km above ground (mix product) */
  baseKm?: number;
  /** velocity: no filtering across codes */
  nearest?: boolean;
}

interface SiteInfo {
  lat: number;
  lon: number;
  antKm: number;
}

/** A polar field of one volume, prepared for rendering. */
export interface PolarSource extends SiteInfo {
  kind: 'polar';
  tilts: number[];
  data: Uint8Array;
  width: number;
  /** smoothed reflectivity, for masking other fields */
  mask: Uint8Array | null;
  maskWidth: number;
  occ: Uint8Array;
  R: number;
  top: number;
}

/** The cloud mix of one volume: Cartesian RGBA grid. */
export interface CartSource extends SiteInfo {
  kind: 'cart';
  rgba: Uint8Array;
  n: number;
  nz: number;
  rKm: number;
  dz: number;
  occ: Uint8Array;
  occDims: [number, number, number];
  sun: [number, number];
  night?: number;
  /** n×n sunlight reaching the ground (255 = clear) */
  shadow?: Uint8Array;
}

export type VolumeSource = PolarSource | CartSource;

export interface Slot {
  src: VolumeSource;
  /** the supercells in it (clouds) */
  cells?: StormCell[];
  motion: MotionField | null;
  /** advection time, minutes (display time − scan time; already scaled by any motion ramp) */
  dtMin: number;
}

interface GLTex {
  tex: WebGLTexture;
  bytes: number;
  used: number;
}

/** a running average of light, and the camera it was last drawn from */
interface Light {
  t: { tex: WebGLTexture; fb: WebGLFramebuffer }[];
  w: number;
  h: number;
  n: number;
  seed: number;
  P?: Float64Array;
}

const TEX_BUDGET = 420e6;

export class VolumeLayer implements CustomLayerInterface {
  id = 'radar-volume';
  type = 'custom' as const;
  renderingMode = '3d' as const;

  private map?: MlMap;
  private gl?: WebGL2RenderingContext;
  private progs = new Map<string, { prog: WebGLProgram; loc: Map<string, WebGLUniformLocation | null> }>();
  private comp?: WebGLProgram;
  private cloc: Record<string, WebGLUniformLocation | null> = {};
  private quad?: WebGLBuffer;
  private vao?: WebGLVertexArrayObject;
  private fbo?: WebGLFramebuffer;
  private fboTex?: WebGLTexture;
  /** how far away the clouds of the last march are (where float targets are supported) */
  private distTex?: WebGLTexture;
  private fboSize = [0, 0];
  // clouds' running average: two targets, read and written in turn
  private resolve?: WebGLProgram;
  private rloc: Record<string, WebGLUniformLocation | null> = {};
  private hist: { tex: WebGLTexture; fb: WebGLFramebuffer }[] = [];
  private histSize = [0, 0];
  private histFloat = false;
  /** marches averaged so far (0: start over), and the options and camera they're of */
  private histN = 0;
  private histOpts = '';
  private histP?: Float64Array;
  /** another scan was put up since the last march */
  private histNew = false;
  private histDt = 0;
  private histFlash = false;
  /** the texture the last march ended up in */
  private shown?: WebGLTexture;
  private texCache = new Map<object, GLTex>();
  private fixed: Partial<Record<'lut' | 'maskLut' | 'warp' | 'noise' | 'billow' | 'zeroMot' | 'noShadow', WebGLTexture>> = {};
  private floatLinear = false;

  slots: Slot[] = [];
  private w = 0;
  private style?: VolumeStyle;
  private styleDirty = true;
  private vis: [number, number, number, number] = [1, 255, 999, -1];
  private warpFor = '';
  private lastKey = '';
  private version = 0;

  exaggeration = 2;
  /** cloud shadows on the ground (clouds product) */
  shadows = true;
  lighting = true;
  mode: 'cloud' | 'surface' = 'surface';
  opacity = 1;
  /** fraction of CSS-pixel resolution to ray march at */
  quality = 0.5;
  /** vertical clip plane through two local-km points; null = off */
  private clipLine: [[number, number], [number, number]] | null = null;
  visible = false;
  maxSteps = 600;
  minStep = 0.3;
  /** …and while the camera moves, at most */
  moving = 0.35;
  /** how finely clouds are drawn */
  detail: VolumeDetail = 0;
  /** among photographed cities (Photoreal): tornadoes as detailed as they come */
  vivid = false;
  /** Ultra: reflections of the clouds in water, and light bounced between clouds and ground */
  bounce = false;
  /** how far off the building at a pixel is, and what sets that up (SceneLight's GLSL_STANDS) */
  stands: { glsl: string; set: (g: WebGL2RenderingContext, L: (n: string) => WebGLUniformLocation | null, unit: number) => void } | null = null;
  /** how the far depths of what's drawn are squeezed (Google's cities; else 0, 0) */
  far: () => readonly [number, number] = () => [0, 0];
  /** the water in view and what stands in front of it, for the reflections */
  water: () => { water?: WebGLTexture; solid?: WebGLTexture } = () => ({});
  /** the clouds' fine detail rides along by this much, km */
  carried: [number, number] = [0, 0];
  /** milliseconds of the graphics card's time a march may take before it drops resolution (0: any) */
  budget = 0;
  /** what they cost lately, ms per million pixels, and the share of `quality` that leaves */
  private cost = 0;
  private ease = 1;
  private timer?: { ext: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null; q: WebGLQuery | null; mp: number };
  /** frames marched (for diagnostics) */
  marches = 0;

  onAdd(map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    map.on('moveend', this.refine);
    const g = gl as WebGL2RenderingContext;
    this.gl = g;
    this.floatLinear = !!g.getExtension('OES_texture_float_linear');
    // (without it, 8 bits: the average settles a little less finely)
    this.histFloat = !!(g.getExtension('EXT_color_buffer_float') ?? g.getExtension('EXT_color_buffer_half_float'));
    this.resolve = compile(g, QUAD_VS, RESOLVE_FS);
    for (const n of ['u_cur', 'u_hist', 'u_dist', 'u_shift', 'u_mix', 'u_moved', 'u_loose', 'u_invP', 'u_prevP', 'u_nSpin', 'u_spin', 'u_spinMix']) this.rloc[n] = g.getUniformLocation(this.resolve, n);
    this.comp = compile(g, QUAD_VS, COMPOSITE_FS(this.stands?.glsl ?? 'float standsZ(vec2 uv) { return 2.0; }'));
    for (const n of ['u_tex', 'u_opacity', 'u_smooth', 'u_gi', 'u_bounce']) this.cloc[n] = g.getUniformLocation(this.comp, n);
    this.quad = g.createBuffer()!;
    this.vao = g.createVertexArray()!;
    g.bindVertexArray(this.vao);
    g.bindBuffer(g.ARRAY_BUFFER, this.quad);
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
    g.bindVertexArray(null);
    this.styleDirty = true;
    this.warpFor = '';
    this.lastKey = '';
  }

  private refine = () => {
    if (this.visible && this.slots.length) this.map?.triggerRepaint();
  };

  onRemove(): void {
    this.map?.off('moveend', this.refine);
    const g = this.gl;
    if (g) {
      for (const t of this.texCache.values()) g.deleteTexture(t.tex);
      for (const t of Object.values(this.fixed)) if (t) g.deleteTexture(t);
      if (this.fboTex) g.deleteTexture(this.fboTex);
      if (this.distTex) g.deleteTexture(this.distTex);
      if (this.fbo) g.deleteFramebuffer(this.fbo);
      for (const t of this.hist) {
        g.deleteTexture(t.tex);
        g.deleteFramebuffer(t.fb);
      }
      if (this.resolve) g.deleteProgram(this.resolve);
      this.dropLight();
      if (this.giProg) g.deleteProgram(this.giProg.prog);
      if (this.timer?.q) g.deleteQuery(this.timer.q);
      if (this.quad) g.deleteBuffer(this.quad);
      if (this.vao) g.deleteVertexArray(this.vao);
      for (const p of this.progs.values()) g.deleteProgram(p.prog);
      if (this.comp) g.deleteProgram(this.comp);
      if (this.boltProg) g.deleteProgram(this.boltProg);
      if (this.boltVao) g.deleteVertexArray(this.boltVao);
      if (this.boltBuf) g.deleteBuffer(this.boltBuf);
    }
    this.boltProg = this.boltVao = this.boltBuf = undefined;
    this.texCache.clear();
    this.progs.clear();
    this.giProg = this.timer = undefined;
    this.fixed = {};
    this.fbo = this.fboTex = this.distTex = this.shown = undefined;
    this.hist = [];
    this.histSize = [0, 0];
    this.histN = 0;
    this.fboSize = [0, 0];
    this.gl = undefined;
  }

  /** Set the volumes to draw: one, or two blended with weight w toward the second (beyond 1 for cloud trends). */
  setSlots(slots: Slot[], w = 0) {
    if (slots.length !== this.slots.length || slots.some((s, i) => s.src !== this.slots[i].src)) this.histNew = true;
    this.slots = slots.slice(0, 2);
    // w > 1 extrapolates past the second volume (live cloud trend); only cloud volumes use it
    const hi = this.slots[0]?.src.kind === 'cart' ? 2 : 1;
    this.w = this.slots.length > 1 ? Math.max(0, Math.min(hi, w)) : 0;
    this.storms = this.slots[0]?.src.kind === 'cart' ? stormsNow(this.slots, this.w) : [];
    this.version++;
    this.map?.triggerRepaint();
  }

  /** The volume that dominates the picture (blend weight ≥ ½, or the latest in a trend). */
  get dominant(): Slot | null {
    if (!this.slots.length) return null;
    return this.slots.length > 1 && this.w >= 0.5 ? this.slots[1] : this.slots[0];
  }

  /** the supercells being drawn, where they are now */
  storms: ShownStorm[] = [];

  get hasData() {
    return this.slots.length > 0;
  }

  setStyle(style: VolumeStyle) {
    this.style = style;
    this.styleDirty = true;
    this.vis = visibleIntervals(style);
    this.histN = 0;
    this.version++;
    this.map?.triggerRepaint();
  }

  // lightning (cloud volumes only)
  private flashN = 0;
  private flashData = new Float32Array(32);
  private flashR = new Float32Array(8);
  private bolts: Float32Array | null = null;
  private boltVerts = 0;
  private boltProg?: WebGLProgram;
  private boltLoc: Record<string, WebGLUniformLocation | null> = {};
  private boltVao?: WebGLVertexArrayObject;
  private boltBuf?: WebGLBuffer;

  /**
   * Active lightning: flashes light the cloud around them (x, y, z local km,
   * brightness, radius km); bolts are channel segments, 8 floats per vertex
   * (p xyz, q xyz, side, brightness), 6 vertices per segment.
   */
  setLightning(flashes: { x: number; y: number; z: number; I: number; r: number }[], bolts: Float32Array | null) {
    const n = Math.min(8, flashes.length);
    if (!n && !this.flashN && !this.boltVerts && !bolts?.length) return;
    this.flashN = n;
    for (let i = 0; i < n; i++) {
      const f = flashes[i];
      this.flashData.set([f.x, f.y, f.z, f.I], i * 4);
      this.flashR[i] = f.r;
    }
    this.bolts = bolts;
    this.boltVerts = bolts ? bolts.length / 8 : 0;
    if (this.slots[0]?.src.kind === 'cart') this.version++;
    this.map?.triggerRepaint();
  }

  /** Clock for animated cloud detail (seconds); only cloud volumes use it. */
  private animTime = 0;
  setTime(t: number) {
    if (t === this.animTime) return;
    this.animTime = t;
    if (this.slots[0]?.src.kind === 'cart') {
      this.version++;
      this.map?.triggerRepaint();
    }
  }

  /** Export (src/export): how far the cloud detail has been carried, km. null = with each scan */
  drift: [number, number] | null = null;
  /** Export: draw this picture instead of marching (the ray tracer's), and note the view it needs. */
  hold: { site: SiteInfo; tex: WebGLTexture | null; view?: { inv: Float64Array; w: number; h: number } } | null = null;
  /** Export: march once more into the average. */
  again() {
    this.version++;
  }

  /** Anything else that changes the picture (mode, exaggeration, quality…). */
  invalidate() {
    this.histN = 0;
    this.version++;
    this.map?.triggerRepaint();
  }

  /** Cut the volume along a vertical plane through a→b (lng/lat); the half nearer the camera is removed. */
  setClip(line: [[number, number], [number, number]] | null) {
    this.clipLine = line;
    this.histN = 0;
    this.version++;
    this.map?.triggerRepaint();
  }

  /** what the picture was last drawn from: the way back from the screen to km around the radar (x east, y north, z above sea level) */
  seen: { inv: Float64Array; lat: number; lon: number } | null = null;
  get clip() {
    return this.clipLine;
  }

  private kmToMerc(lat: number, lon: number) {
    return maplibregl.MercatorCoordinate.fromLngLat([lon, lat]).meterInMercatorCoordinateUnits() * 1000;
  }

  private program(cart: boolean, two: boolean, ssr = false) {
    const detail = cart && !ssr ? this.detail : 0;
    const key = `${+cart}${+two}${detail}${+ssr}`;
    let p = this.progs.get(key);
    if (!p) {
      const prog = compile(this.gl!, QUAD_VS, marchSource(cart, two, detail, ssr));
      p = { prog, loc: new Map() };
      this.progs.set(key, p);
    }
    return p;
  }

  // --- textures -------------------------------------------------------------

  private cached(key: object, make: (g: WebGL2RenderingContext) => [WebGLTexture, number]): WebGLTexture {
    const hit = this.texCache.get(key);
    const now = performance.now();
    if (hit) {
      hit.used = now;
      return hit.tex;
    }
    const g = this.gl!;
    g.pixelStorei(g.UNPACK_ALIGNMENT, 1);
    const [tex, bytes] = make(g);
    this.texCache.set(key, { tex, bytes, used: now });
    this.evict();
    return tex;
  }

  private evict() {
    let total = 0;
    for (const t of this.texCache.values()) total += t.bytes;
    // (Ultra's grids are 150 MB each)
    const budget = this.bounce ? TEX_BUDGET * 2 : TEX_BUDGET;
    if (total <= budget) return;
    const keep = new Set<object>();
    for (const s of this.slots) {
      keep.add(s.src.occ);
      if (s.src.kind === 'polar') {
        keep.add(s.src.data);
        if (s.src.mask) keep.add(s.src.mask);
        keep.add(s.src.tilts);
      } else {
        keep.add(s.src.rgba);
        if (s.src.shadow) keep.add(s.src.shadow);
      }
      if (s.motion) keep.add(s.motion.field);
    }
    const order = [...this.texCache.entries()].filter(([k]) => !keep.has(k)).sort((a, b) => a[1].used - b[1].used);
    for (const [k, t] of order) {
      if (total <= budget) break;
      this.gl!.deleteTexture(t.tex);
      this.texCache.delete(k);
      total -= t.bytes;
    }
  }

  private params(g: WebGL2RenderingContext, target: number, filter: number, wrapT: number = g.CLAMP_TO_EDGE) {
    g.texParameteri(target, g.TEXTURE_MIN_FILTER, filter);
    g.texParameteri(target, g.TEXTURE_MAG_FILTER, filter);
    g.texParameteri(target, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(target, g.TEXTURE_WRAP_T, wrapT);
    if (target === g.TEXTURE_3D) g.texParameteri(target, g.TEXTURE_WRAP_R, g.CLAMP_TO_EDGE);
  }

  private polarTex(data: Uint8Array, width: number, nt: number, nearest: boolean) {
    // velocity stays nearest-filtered: no-data must not blend into values
    return this.cached(data, (g) => {
      const t = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D_ARRAY, t);
      g.texImage3D(g.TEXTURE_2D_ARRAY, 0, g.R8, width, 720, nt, 0, g.RED, g.UNSIGNED_BYTE, data);
      this.params(g, g.TEXTURE_2D_ARRAY, nearest ? g.NEAREST : g.LINEAR, g.REPEAT);
      return [t, data.length];
    });
  }

  private tiltTex(tilts: number[]) {
    return this.cached(tilts, (g) => {
      const t = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D, t);
      g.texImage2D(g.TEXTURE_2D, 0, g.R32F, LOOKUP_N, 1, 0, g.RED, g.FLOAT, tiltLookup(tilts));
      this.params(g, g.TEXTURE_2D, g.NEAREST);
      return [t, LOOKUP_N * 4];
    });
  }

  private occTex(occ: Uint8Array, dims: [number, number, number]) {
    return this.cached(occ, (g) => {
      const t = g.createTexture()!;
      g.bindTexture(g.TEXTURE_3D, t);
      g.texImage3D(g.TEXTURE_3D, 0, g.RG8, dims[0], dims[1], dims[2], 0, g.RG, g.UNSIGNED_BYTE, occ);
      this.params(g, g.TEXTURE_3D, g.NEAREST);
      return [t, occ.length];
    });
  }

  private cartTex(src: CartSource) {
    return this.cached(src.rgba, (g) => {
      const t = g.createTexture()!;
      g.bindTexture(g.TEXTURE_3D, t);
      g.texImage3D(g.TEXTURE_3D, 0, g.RGBA8, src.n, src.n, src.nz, 0, g.RGBA, g.UNSIGNED_BYTE, src.rgba);
      this.params(g, g.TEXTURE_3D, g.LINEAR);
      // (coarser copies: how thick the cloud is around a point)
      g.generateMipmap(g.TEXTURE_3D);
      g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
      return [t, src.rgba.length * 1.15];
    });
  }

  private shadowTex(src: CartSource) {
    if (!src.shadow) {
      if (!this.fixed.noShadow) {
        const g = this.gl!;
        const t = g.createTexture()!;
        g.bindTexture(g.TEXTURE_2D, t);
        g.texImage2D(g.TEXTURE_2D, 0, g.R8, 1, 1, 0, g.RED, g.UNSIGNED_BYTE, new Uint8Array([255]));
        this.params(g, g.TEXTURE_2D, g.NEAREST);
        this.fixed.noShadow = t;
      }
      return this.fixed.noShadow;
    }
    return this.cached(src.shadow, (g) => {
      const t = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D, t);
      g.texImage2D(g.TEXTURE_2D, 0, g.R8, src.n, src.n, 0, g.RED, g.UNSIGNED_BYTE, src.shadow!);
      this.params(g, g.TEXTURE_2D, g.LINEAR);
      return [t, src.shadow!.length];
    });
  }

  /**
   * Height (in this layer's km frame) of the ground MapLibre draws under a site: sea
   * level on a flat map; with 3D terrain, the site's elevation, scaled by the terrain's
   * exaggeration relative to the volume's.
   */
  groundKm(site: SiteInfo): number {
    const terr = this.map?.getTerrain();
    if (!terr) return 0;
    return (Math.max(0, site.antKm - 0.03) * (terr.exaggeration ?? 1)) / this.exaggeration;
  }

  private motionTex(m: MotionField | null) {
    if (!m) {
      if (!this.fixed.zeroMot) {
        const g = this.gl!;
        const t = g.createTexture()!;
        g.bindTexture(g.TEXTURE_2D, t);
        g.texImage2D(g.TEXTURE_2D, 0, g.RG16F, 1, 1, 0, g.RG, g.FLOAT, new Float32Array(2));
        this.params(g, g.TEXTURE_2D, g.NEAREST);
        this.fixed.zeroMot = t;
      }
      return this.fixed.zeroMot;
    }
    return this.cached(m.field, (g) => {
      const t = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D, t);
      // half float: always filterable
      g.texImage2D(g.TEXTURE_2D, 0, g.RG16F, m.m, m.m, 0, g.RG, g.FLOAT, m.field);
      this.params(g, g.TEXTURE_2D, g.LINEAR);
      return [t, m.field.length * 2];
    });
  }

  private uploadFixed(site: SiteInfo, R: number) {
    const g = this.gl!;
    g.pixelStorei(g.UNPACK_ALIGNMENT, 1);
    if (this.styleDirty && this.style) {
      const lut = (name: 'lut' | 'maskLut', data: Uint8Array, rows: number) => {
        if (!this.fixed[name]) this.fixed[name] = g.createTexture()!;
        g.bindTexture(g.TEXTURE_2D, this.fixed[name]!);
        g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, 256, rows, 0, g.RGBA, g.UNSIGNED_BYTE, data);
        // velocity colours must not blend across the no-data code either
        this.params(g, g.TEXTURE_2D, this.style!.nearest ? g.NEAREST : g.LINEAR);
      };
      lut('lut', this.style.lut, 2);
      lut('maskLut', this.style.maskLut ?? new Uint8Array(1024).fill(255), 1);
      this.styleDirty = false;
    }
    const warpKey = `${site.lat},${site.lon},${R}`;
    if (this.warpFor !== warpKey) {
      if (!this.fixed.warp) this.fixed.warp = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D, this.fixed.warp);
      g.texImage2D(g.TEXTURE_2D, 0, g.RG32F, WARP_N, WARP_N, 0, g.RG, g.FLOAT, buildWarp(site.lat, site.lon, R, this.kmToMerc(site.lat, site.lon)));
      this.params(g, g.TEXTURE_2D, this.floatLinear ? g.LINEAR : g.NEAREST);
      this.warpFor = warpKey;
    }
    if (!this.fixed.noise) {
      this.fixed.noise = g.createTexture()!;
      g.bindTexture(g.TEXTURE_3D, this.fixed.noise);
      g.texImage3D(g.TEXTURE_3D, 0, g.R8, NOISE_N, NOISE_N, NOISE_N, 0, g.RED, g.UNSIGNED_BYTE, buildNoise());
      g.generateMipmap(g.TEXTURE_3D);
      g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
      g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MAG_FILTER, g.LINEAR);
      for (const p of [g.TEXTURE_WRAP_S, g.TEXTURE_WRAP_T, g.TEXTURE_WRAP_R]) g.texParameteri(g.TEXTURE_3D, p, g.REPEAT);
    }
  }

  /** the ray tracer's noise, drawn on the card */
  private makeBillow(g: WebGL2RenderingContext) {
    const t = g.createTexture()!, n = BILLOW_N;
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_3D, t);
    g.texStorage3D(g.TEXTURE_3D, Math.log2(n) + 1, g.RGBA8, n, n, n);
    const prog = compile(g, QUAD_VS, BILLOW_FS), fb = g.createFramebuffer()!;
    g.bindFramebuffer(g.FRAMEBUFFER, fb);
    g.viewport(0, 0, n, n);
    for (const c of [g.DEPTH_TEST, g.STENCIL_TEST, g.CULL_FACE, g.SCISSOR_TEST, g.BLEND]) g.disable(c);
    g.colorMask(true, true, true, true);
    g.useProgram(prog);
    g.bindVertexArray(this.vao!);
    const z = g.getUniformLocation(prog, 'u_z');
    for (let k = 0; k < n; k++) {
      g.framebufferTextureLayer(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, t, 0, k);
      g.uniform1f(z, k + 0.5);
      g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    }
    g.bindVertexArray(null);
    g.deleteFramebuffer(fb);
    g.deleteProgram(prog);
    g.generateMipmap(g.TEXTURE_3D);
    g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
    g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MAG_FILTER, g.LINEAR);
    this.fixed.billow = t;
  }

  private ensureTarget(w: number, h: number) {
    const g = this.gl!;
    if (this.fbo && this.fboSize[0] === w && this.fboSize[1] === h) return;
    if (!this.fboTex) this.fboTex = g.createTexture()!;
    g.bindTexture(g.TEXTURE_2D, this.fboTex);
    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, w, h, 0, g.RGBA, g.UNSIGNED_BYTE, null);
    this.params(g, g.TEXTURE_2D, g.LINEAR);
    if (!this.fbo) this.fbo = g.createFramebuffer()!;
    g.bindFramebuffer(g.FRAMEBUFFER, this.fbo);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, this.fboTex, 0);
    if (this.histFloat) {
      if (!this.distTex) this.distTex = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D, this.distTex);
      g.texImage2D(g.TEXTURE_2D, 0, g.RG16F, w, h, 0, g.RG, g.HALF_FLOAT, null);
      this.params(g, g.TEXTURE_2D, g.LINEAR);
      g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT1, g.TEXTURE_2D, this.distTex, 0);
    }
    this.fboSize = [w, h];
    this.lastKey = '';
  }

  // --- render ---------------------------------------------------------------

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    const g = gl as WebGL2RenderingContext;
    const hold = this.hold;
    if (!this.visible || (!hold && !this.slots.length) || !this.style || !this.comp || !this.vao) return;
    const s0 = hold?.site ?? this.slots[0].src;
    const cart = !hold && this.slots[0].src.kind === 'cart';
    // both slots must be the same kind; otherwise draw only the first
    const slots = this.slots.length > 1 && this.slots[1].src.kind === this.slots[0].src.kind ? this.slots : this.slots.slice(0, 1);
    const two = slots.length > 1;
    // On the globe (zoomed out) a storm volume is a few pixels tall: the ray march works
    // in a flat local frame, so it waits for the flat map (zoom ≥ 6.5)
    const gv = globeView(args);
    if (gv.t > 0) return;

    // local km frame → mercator: x east, y north, z up (km MSL, exaggerated)
    const c = maplibregl.MercatorCoordinate.fromLngLat([s0.lon, s0.lat]);
    const k = this.kmToMerc(s0.lat, s0.lon);
    const model = [k, 0, 0, 0, 0, -k, 0, 0, 0, 0, k * this.exaggeration, 0, c.x, c.y, 0, 1];
    const P = mul(gv.flat, model);
    const inv = invert(P);
    if (!inv) return;
    this.seen = { inv, lat: s0.lat, lon: s0.lon };

    const prevFb = g.getParameter(g.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    if (hold) {
      hold.view = { inv, w: vp[2], h: vp[3] };
      if (hold.tex) this.composite(g, prevFb, vp, hold.tex, false);
      return;
    }
    // quality is relative to CSS pixels so retina screens don't pay 4× for it;
    // while the camera moves, drop resolution (the idle frame after moveend is full quality)
    const moving = this.map?.isMoving() ?? false;
    const q = (moving ? Math.min(this.quality, this.moving) : this.quality) * (cart ? this.ease : 1);
    const dpr = this.map?.getPixelRatio() || window.devicePixelRatio || 1;
    const scale = Math.min(1, q / dpr);
    const w = Math.max(1, Math.round(vp[2] * scale));
    const h = Math.max(1, Math.round(vp[3] * scale));
    this.ensureTarget(w, h);

    // Re-march only when something that affects the picture changed.
    const opts = `${s0.lat},${s0.lon}|${this.exaggeration}|${this.map?.getTerrain()?.exaggeration ?? 0}|${this.shadows}|${this.mode}|${this.lighting}|${this.maxSteps}|${this.minStep}|${this.detail}|${this.vivid}`;
    let key = `${this.version}|${w}x${h}|${opts}`;
    for (let i = 0; i < 16; i++) key += '|' + inv[i].toPrecision(9);
    const lit = cart && this.bounce && this.histFloat;
    if (!lit) this.dropLight();
    if (key !== this.lastKey) {
      const off = cart ? OFFSETS[this.marches % OFFSETS.length] : [0, 0];
      this.march(g, slots, cart, two, inv, w, h, off, Math.min(1, scale / Math.min(1, this.quality / dpr)));
      this.shown = this.fboTex;
      if (cart) {
        // the average keeps its size while a moving camera lowers the march's
        const fine = Math.min(1, (this.quality / dpr) * 2);
        this.average(g, { opts, P, inv }, w, h, Math.max(1, Math.round(vp[2] * fine)), Math.max(1, Math.round(vp[3] * fine)), off);
      } else this.histN = 0;
      if (lit) this.gather(g, prevFb, vp, s0, P, inv);
      this.lastKey = key;
      this.marches++;
    }

    const pond = lit ? this.water() : null;
    if (pond?.water) {
      this.reflect(g, slots, two, pond as { water: WebGLTexture; solid?: WebGLTexture }, vp, P, inv);
      this.composite(g, prevFb, vp, this.mirrorLight!.t[0].tex, false);
    }
    if (lit && this.giLight) this.composite(g, prevFb, vp, this.shown!, cart, 2);
    this.composite(g, prevFb, vp, this.shown!, cart, lit && this.giLight ? 1 : 0, cart && this.distTex ? { P, inv, src: slots.map((s) => s.src as CartSource) } : null);
    if (cart && this.boltVerts && this.bolts) this.drawBolts(g, P, vp);
    g.bindVertexArray(null);
    g.activeTexture(g.TEXTURE0);
  }

  /**
   * Put the volume's picture on the map. Every piece of state it depends on is set here:
   * inheriting MapLibre's (depth test against the terrain, stencil, culling) on frames that
   * skip the march but not on frames that run it made the picture alternate, e.g. a
   * flickering horizon while clouds animate.
   */
  private composite(g: WebGL2RenderingContext, fb: WebGLFramebuffer | null, vp: Int32Array, tex: WebGLTexture, smooth: boolean, bounce = 0, deep: { P: Float64Array; inv: Float64Array; src: CartSource[] } | null = null) {
    g.bindFramebuffer(g.FRAMEBUFFER, fb);
    g.viewport(vp[0], vp[1], vp[2], vp[3]);
    if (deep) {
      g.enable(g.DEPTH_TEST);
      g.depthFunc(g.LEQUAL);
    } else g.disable(g.DEPTH_TEST);
    g.disable(g.STENCIL_TEST);
    g.disable(g.CULL_FACE);
    g.disable(g.SCISSOR_TEST);
    g.depthMask(false);
    g.colorMask(true, true, true, true);
    g.useProgram(this.comp!);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, tex);
    g.uniform1i(this.cloc.u_tex, 0);
    g.uniform1i(this.cloc.u_smooth, smooth ? 1 : 0);
    g.uniform1i(this.cloc.u_gi, 1);
    g.uniform1i(this.cloc.u_bounce, bounce);
    g.activeTexture(g.TEXTURE1);
    g.bindTexture(g.TEXTURE_2D, bounce ? this.giLight!.t[0].tex : null);
    g.activeTexture(g.TEXTURE0);
    g.uniform1f(this.cloc.u_opacity, this.opacity);
    const at = (n: string) => g.getUniformLocation(this.comp!, n);
    g.uniform1i(at('u_deep'), deep ? 1 : 0);
    g.uniform1i(at('u_dist'), 2);
    if (deep) {
      const range = g.getParameter(g.DEPTH_RANGE) as Float32Array, far = this.far();
      g.activeTexture(g.TEXTURE2);
      g.bindTexture(g.TEXTURE_2D, this.distTex!);
      g.activeTexture(g.TEXTURE0);
      g.uniformMatrix4fv(at('u_P'), false, new Float32Array(deep.P));
      g.uniformMatrix4fv(at('u_invP'), false, new Float32Array(deep.inv));
      g.uniform2f(at('u_range'), range[0], range[1]);
      g.uniform2f(at('u_far'), far[0], far[1]);
      const a = deep.src[0], b = deep.src[1] ?? a;
      [this.shadowTex(a), this.shadowTex(b)].forEach((t, i) => {
        g.activeTexture(g.TEXTURE3 + i);
        g.bindTexture(g.TEXTURE_2D, t);
        g.uniform1i(at(`u_shade${i}`), 3 + i);
      });
      g.uniform4f(at('u_shadeAt'), a.rKm, b.rKm, Math.min(1, this.w), this.shadows ? 0.6 * (1 - (a.night ?? 0)) : 0);
      g.uniform1f(at('u_floor'), this.groundKm(a));
      this.stands?.set(g, at, 5);
      g.useProgram(this.comp!);
    }
    g.enable(g.BLEND);
    // (light on the map: as much of it as the map's own colour sends back)
    if (bounce === 2) g.blendFunc(g.DST_COLOR, g.ONE);
    else g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
    g.bindVertexArray(this.vao!);
    g.uniform1i(at('u_hid'), 0);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    if (deep && this.shadows) {
      g.uniform1i(at('u_hid'), 1);
      g.depthFunc(g.GREATER);
      g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
      g.depthFunc(g.LEQUAL);
    }
    g.bindVertexArray(null);
    g.disable(g.DEPTH_TEST);
    g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
  }

  // --- light between the clouds, the ground and the water (Ultra) ---------------

  private giProg?: { prog: WebGLProgram; loc: Map<string, WebGLUniformLocation | null> };
  private giLight?: Light;
  private mirrorLight?: Light;
  private mapTex?: { tex: WebGLTexture; w: number; h: number };

  private dropLight() {
    const g = this.gl;
    if (g)
      for (const l of [this.giLight, this.mirrorLight])
        for (const t of l?.t ?? []) {
          g.deleteTexture(t.tex);
          g.deleteFramebuffer(t.fb);
        }
    if (g && this.mapTex) g.deleteTexture(this.mapTex.tex);
    this.giLight = this.mirrorLight = this.mapTex = undefined;
  }

  /** a pair of targets for a running average of w×h, ready to draw the next into */
  private light(g: WebGL2RenderingContext, l: Light | undefined, w: number, h: number): Light {
    if (!l || l.w !== w || l.h !== h) {
      const t = l?.t ?? [0, 1].map(() => ({ tex: g.createTexture()!, fb: g.createFramebuffer()! }));
      g.activeTexture(g.TEXTURE0);
      for (const x of t) {
        g.bindTexture(g.TEXTURE_2D, x.tex);
        g.texImage2D(g.TEXTURE_2D, 0, g.RGBA16F, w, h, 0, g.RGBA, g.HALF_FLOAT, null);
        this.params(g, g.TEXTURE_2D, g.LINEAR);
        g.bindFramebuffer(g.FRAMEBUFFER, x.fb);
        g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, x.tex, 0);
      }
      l = { t, w, h, n: 0, seed: l?.seed ?? 0 };
    }
    if (!this.histN) l.n = 0;
    return l;
  }

  /** draw one more picture into a running average */
  private lightPass(g: WebGL2RenderingContext, l: Light, L: (n: string) => WebGLUniformLocation | null, unit: number, P: Float64Array, inv: Float64Array) {
    const moved = !!l.P && l.P.some((v, i) => v !== P[i]);
    [this.shown!, this.distTex!, l.t[0].tex].forEach((t, i) => {
      g.activeTexture(g.TEXTURE0 + unit + i);
      g.bindTexture(g.TEXTURE_2D, t);
      g.uniform1i(L(['u_shown', 'u_distT', 'u_last'][i]), unit + i);
    });
    g.uniformMatrix4fv(L('u_P'), false, new Float32Array(P));
    g.uniformMatrix4fv(L('u_prevP'), false, new Float32Array(l.P ?? P));
    g.uniformMatrix4fv(L('u_invP'), false, new Float32Array(inv));
    g.uniform2f(L('u_viewport'), l.w, l.h);
    g.uniform1f(L('u_seed'), l.seed++ % 1024);
    g.uniform1f(L('u_mix'), Math.max(1 / (l.n + 1), moved ? 0.16 : this.flashN ? 0.4 : 0.06));
    g.bindFramebuffer(g.FRAMEBUFFER, l.t[1].fb);
    g.viewport(0, 0, l.w, l.h);
    for (const c of [g.DEPTH_TEST, g.STENCIL_TEST, g.CULL_FACE, g.SCISSOR_TEST, g.BLEND]) g.disable(c);
    g.colorMask(true, true, true, true);
    g.bindVertexArray(this.vao!);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    g.bindVertexArray(null);
    l.t.reverse();
    l.P = P;
    l.n++;
  }

  /** The light things on screen throw on each other. */
  private gather(g: WebGL2RenderingContext, fb: WebGLFramebuffer | null, vp: Int32Array, site: SiteInfo, P: Float64Array, inv: Float64Array) {
    // the map as drawn so far
    if (this.mapTex?.w !== vp[2] || this.mapTex.h !== vp[3]) {
      const tex = this.mapTex?.tex ?? g.createTexture()!;
      g.activeTexture(g.TEXTURE0);
      g.bindTexture(g.TEXTURE_2D, tex);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, vp[2], vp[3], 0, g.RGBA, g.UNSIGNED_BYTE, null);
      this.params(g, g.TEXTURE_2D, g.LINEAR);
      this.mapTex = { tex, w: vp[2], h: vp[3] };
    }
    g.bindFramebuffer(g.FRAMEBUFFER, fb);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, this.mapTex.tex);
    g.copyTexSubImage2D(g.TEXTURE_2D, 0, 0, 0, vp[0], vp[1], vp[2], vp[3]);

    const s = Math.min(1, 900 / Math.max(vp[2], vp[3])); // (it's soft light: this many pixels show all of it)
    const l = (this.giLight = this.light(g, this.giLight, Math.max(1, Math.round(vp[2] * s)), Math.max(1, Math.round(vp[3] * s))));
    const { prog, loc } = (this.giProg ??= { prog: compile(g, QUAD_VS, GI_FS), loc: new Map() });
    g.useProgram(prog);
    const L = (n: string) => {
      if (!loc.has(n)) loc.set(n, g.getUniformLocation(prog, n));
      return loc.get(n)!;
    };
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, this.mapTex.tex);
    g.uniform1i(L('u_map'), 0);
    g.uniform1f(L('u_ground'), this.groundKm(site));
    g.uniform1f(L('u_exag'), this.exaggeration);
    this.lightPass(g, l, L, 1, P, inv);
  }

  /** The clouds in the water. */
  private reflect(g: WebGL2RenderingContext, slots: Slot[], two: boolean, pond: { water: WebGLTexture; solid?: WebGLTexture }, vp: Int32Array, P: Float64Array, inv: Float64Array) {
    const s = Math.min(1, 1400 / Math.max(vp[2], vp[3]));
    const l = (this.mirrorLight = this.light(g, this.mirrorLight, Math.max(1, Math.round(vp[2] * s)), Math.max(1, Math.round(vp[3] * s))));
    const { L, unit } = this.setup(g, slots, true, two, inv, l.w, l.h, [0, 0], 1, true);
    [pond.water, pond.solid ?? pond.water].forEach((t, i) => {
      g.activeTexture(g.TEXTURE0 + unit + i);
      g.bindTexture(g.TEXTURE_2D, t);
      g.uniform1i(L(['u_surf', 'u_solid'][i]), unit + i);
    });
    g.uniform1i(L('u_hasSolid'), pond.solid ? 1 : 0);
    this.lightPass(g, l, L, unit + 2, P, inv);
  }

  /** Note what the last march cost the graphics card, and settle the next ones' resolution by it. */
  private pace(g: WebGL2RenderingContext) {
    if (!this.budget) {
      this.ease = 1;
      return;
    }
    const t = (this.timer ??= { ext: g.getExtension('EXT_disjoint_timer_query_webgl2'), q: null, mp: 0 });
    if (!t.ext || !t.q || !g.getQueryParameter(t.q, g.QUERY_RESULT_AVAILABLE)) return;
    const ms = g.getQueryParameter(t.q, g.QUERY_RESULT) / 1e6;
    g.deleteQuery(t.q);
    t.q = null;
    if (g.getParameter(t.ext.GPU_DISJOINT_EXT) || t.mp < 0.02) return;
    this.cost = this.cost ? this.cost * 0.8 + (ms / t.mp) * 0.2 : ms / t.mp;
    const c = g.canvas, dpr = this.map?.getPixelRatio() || 1, full = ((c.width * c.height) / 1e6) * Math.min(1, this.quality / dpr) ** 2;
    const want = Math.max(0.45, Math.min(1, Math.sqrt(this.budget / (this.cost * full))));
    // (in steps, and only for a real difference: each change is a new set of targets)
    if (Math.abs(want - this.ease) > 0.12 || (want === 1 && this.ease < 1)) this.ease = Math.round(want * 20) / 20;
  }

  private drawBolts(g: WebGL2RenderingContext, P: ArrayLike<number>, vp: Int32Array) {
    if (!this.boltProg) {
      this.boltProg = compile(g, BOLT_VS, BOLT_FS);
      for (const n of ['u_P', 'u_vp', 'u_width', 'u_core', 'u_vol', 'u_vpRect']) this.boltLoc[n] = g.getUniformLocation(this.boltProg, n);
      this.boltVao = g.createVertexArray()!;
      this.boltBuf = g.createBuffer()!;
      g.bindVertexArray(this.boltVao);
      g.bindBuffer(g.ARRAY_BUFFER, this.boltBuf);
      const attr = (name: string, size: number, off: number) => {
        const i = g.getAttribLocation(this.boltProg!, name);
        if (i < 0) return;
        g.enableVertexAttribArray(i);
        g.vertexAttribPointer(i, size, g.FLOAT, false, 32, off * 4);
      };
      attr('a_p', 3, 0);
      attr('a_q', 3, 3);
      attr('a_side', 1, 6);
      attr('a_bright', 1, 7);
    }
    g.useProgram(this.boltProg);
    g.bindVertexArray(this.boltVao!);
    g.bindBuffer(g.ARRAY_BUFFER, this.boltBuf!);
    g.bufferData(g.ARRAY_BUFFER, this.bolts!, g.DYNAMIC_DRAW);
    const L = this.boltLoc;
    g.uniformMatrix4fv(L.u_P, false, new Float32Array(P));
    g.uniform2f(L.u_vp, vp[2] / 2, vp[3] / 2);
    g.uniform4f(L.u_vpRect, vp[0], vp[1], vp[2], vp[3]);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, this.shown!);
    g.uniform1i(L.u_vol, 0);
    g.blendFunc(g.ONE, g.ONE);
    const dpr = this.map?.getPixelRatio() || window.devicePixelRatio || 1;
    // soft glow, then the white-hot core
    g.uniform1f(L.u_core, 0);
    g.uniform1f(L.u_width, 12 * dpr);
    g.drawArrays(g.TRIANGLES, 0, this.boltVerts);
    g.uniform1f(L.u_core, 1);
    g.uniform1f(L.u_width, 1.7 * dpr);
    g.drawArrays(g.TRIANGLES, 0, this.boltVerts);
    g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
  }

  /** the boxes on screen (0…1) that hold turning clouds, and how much of each new march they take */
  private spinning(P: Float64Array) {
    const out: { box: number[]; mix: number }[] = [];
    const base = (this.slots[0]?.src.antKm ?? 0) + (this.style?.baseKm ?? 1.2);
    for (const [s, torn] of this.storms.flatMap((s) => [[s, false], [s, true]] as const)) {
      if (s.k * (torn ? s.torn : s.tight) < 0.02) continue;
      const box = [1, 1, 0, 0], r = torn ? 2.6 : s.r * 2.2, tall = torn ? base : s.top + 1.5;
      for (let i = 0; i < 8; i++) {
        const x = s.x + (i & 1 ? r : -r), y = s.y + (i & 2 ? r : -r), z = i & 4 ? tall : 0;
        const w = P[3] * x + P[7] * y + P[11] * z + P[15];
        if (w <= 0) {
          box.splice(0, 4, 0, 0, 1, 1);
          break;
        }
        const u = ((P[0] * x + P[4] * y + P[8] * z + P[12]) / w) * 0.5 + 0.5, v = ((P[1] * x + P[5] * y + P[9] * z + P[13]) / w) * 0.5 + 0.5;
        box.splice(0, 4, Math.min(box[0], u), Math.min(box[1], v), Math.max(box[2], u), Math.max(box[3], v));
      }
      out.push({ box, mix: torn ? 0.5 : 0.25 });
    }
    return out;
  }

  /** Average the march just made into the ones before it. */
  private average(g: WebGL2RenderingContext, view: { opts: string; P: Float64Array; inv: Float64Array }, w: number, h: number, W: number, H: number, off: readonly number[]) {
    if (this.histSize[0] !== W || this.histSize[1] !== H) {
      for (let i = 0; i < 2; i++) {
        const t = (this.hist[i] ??= { tex: g.createTexture()!, fb: g.createFramebuffer()! });
        g.activeTexture(g.TEXTURE0);
        g.bindTexture(g.TEXTURE_2D, t.tex);
        if (this.histFloat) g.texImage2D(g.TEXTURE_2D, 0, g.RGBA16F, W, H, 0, g.RGBA, g.HALF_FLOAT, null);
        else g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, W, H, 0, g.RGBA, g.UNSIGNED_BYTE, null);
        this.params(g, g.TEXTURE_2D, g.LINEAR);
        g.bindFramebuffer(g.FRAMEBUFFER, t.fb);
        g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, t.tex, 0);
      }
      this.histSize = [W, H];
      this.histN = 0;
    }
    if (view.opts !== this.histOpts) this.histN = 0;
    this.histOpts = view.opts;
    const prevP = this.histP;
    const moved = !!prevP && prevP.some((v, i) => v !== view.P[i]);
    this.histP = view.P;
    if (moved && !this.histFloat) this.histN = 0; // (no distances to follow the clouds by)
    // storms carried along (playback): the further they moved since the last march, the
    // less of the average is kept. Lightning is too quick to average much.
    const dt = this.slots[0].dtMin;
    const carried = Math.abs(dt - this.histDt);
    this.histDt = dt;
    const flash = this.flashN > 0;
    const flashed = flash || this.histFlash;
    this.histFlash = flash;
    const loose = moved || flashed || this.histNew || carried > 0.02;
    this.histNew = false;
    if (loose) this.histN = Math.min(this.histN, 6);
    const share = Math.max(1 / (this.histN + 1), moved ? 0.1 : 0.06, Math.min(0.3, carried * 8), flashed ? 0.6 : 0);
    const to = this.hist[1];
    g.bindFramebuffer(g.FRAMEBUFFER, to.fb);
    g.viewport(0, 0, W, H);
    g.disable(g.SCISSOR_TEST);
    g.useProgram(this.resolve!);
    [this.fboTex!, this.hist[0].tex, this.distTex ?? this.fboTex!].forEach((t, i) => {
      g.activeTexture(g.TEXTURE0 + i);
      g.bindTexture(g.TEXTURE_2D, t);
    });
    g.uniform1i(this.rloc.u_cur, 0);
    g.uniform1i(this.rloc.u_hist, 1);
    g.uniform1i(this.rloc.u_dist, 2);
    const spins = this.spinning(view.P);
    g.uniform1i(this.rloc.u_nSpin, spins.length);
    if (spins.length) {
      g.uniform4fv(this.rloc.u_spin, new Float32Array(spins.flatMap((s) => s.box)));
      g.uniform1fv(this.rloc.u_spinMix, new Float32Array(spins.map((s) => s.mix)));
    }
    g.uniform2f(this.rloc.u_shift, off[0] / w, off[1] / h);
    g.uniform1f(this.rloc.u_mix, share);
    g.uniform1i(this.rloc.u_moved, moved ? 1 : 0);
    g.uniform1i(this.rloc.u_loose, loose ? 1 : 0);
    g.uniformMatrix4fv(this.rloc.u_invP, false, new Float32Array(view.inv));
    g.uniformMatrix4fv(this.rloc.u_prevP, false, new Float32Array(prevP ?? view.P));
    g.bindVertexArray(this.vao!);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    g.bindVertexArray(null);
    this.hist.reverse();
    this.histN++;
    this.shown = to.tex;
  }

  private march(g: WebGL2RenderingContext, slots: Slot[], cart: boolean, two: boolean, inv: Float64Array, w: number, h: number, off: readonly number[], pix: number) {
    this.pace(g);
    if (cart && this.detail && !this.fixed.billow) this.makeBillow(g);

    g.bindFramebuffer(g.FRAMEBUFFER, this.fbo!);
    g.drawBuffers(cart && this.distTex ? [g.COLOR_ATTACHMENT0, g.COLOR_ATTACHMENT1] : [g.COLOR_ATTACHMENT0]);
    g.viewport(0, 0, w, h);
    g.clearColor(0, 0, 0, 0);
    g.clear(g.COLOR_BUFFER_BIT);
    g.disable(g.DEPTH_TEST);
    g.disable(g.STENCIL_TEST);
    g.disable(g.CULL_FACE);
    g.disable(g.BLEND);

    this.setup(g, slots, cart, two, inv, w, h, off, pix);
    const t = this.timer;
    const timed = cart && this.budget && t?.ext && !t.q;
    if (timed) {
      t.q = g.createQuery();
      t.mp = (w * h) / 1e6;
      g.beginQuery(t.ext!.TIME_ELAPSED_EXT, t.q!);
    }
    g.bindVertexArray(this.vao!);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    g.bindVertexArray(null);
    if (timed) g.endQuery(t.ext!.TIME_ELAPSED_EXT);
  }

  /** The march's program and everything it reads; returns where the next texture can go. */
  private setup(g: WebGL2RenderingContext, slots: Slot[], cart: boolean, two: boolean, inv: Float64Array, w: number, h: number, off: readonly number[], pix: number, ssr = false) {
    const s0 = slots[0].src;
    const R = Math.max(...slots.map((s) => (s.src.kind === 'cart' ? s.src.rKm : s.src.R)));
    const top = Math.max(...slots.map((s) => (s.src.kind === 'cart' ? s.src.nz * s.src.dz : s.src.top)));
    this.uploadFixed(s0, R);
    const { prog, loc } = this.program(cart, two, ssr);
    g.useProgram(prog);
    const L = (n: string) => {
      if (!loc.has(n)) loc.set(n, g.getUniformLocation(prog, n));
      return loc.get(n)!;
    };
    const style = this.style!;
    g.uniformMatrix4fv(L('u_invP'), false, new Float32Array(inv));
    g.uniform2f(L('u_viewport'), w, h);
    g.uniform2f(L('u_off'), off[0], off[1]);
    if (cart) {
      g.uniform1f(L('u_frame'), this.marches % 1024);
      g.uniform1f(L('u_pix'), pix);
    }
    g.uniform1f(L('u_R'), R);
    g.uniform1f(L('u_top'), top);
    g.uniform1f(L('u_density'), style.density);
    g.uniform1f(L('u_exag'), this.exaggeration);
    g.uniform1f(L('u_light'), this.lighting ? 1 : 0);
    g.uniform1i(L('u_mode'), this.mode === 'surface' ? 1 : 0);
    g.uniform2f(L('u_iso'), style.iso[0], style.iso[1]);
    g.uniform1f(L('u_maxSteps'), this.maxSteps);
    g.uniform1f(L('u_minStep'), cart ? (this.detail ? this.minStep : Math.max(this.minStep, 0.25)) : this.minStep);
    g.uniform1f(L('u_w'), this.w);
    const vis = cart ? [1, 255, 999, -1] : this.vis;
    g.uniform4f(L('u_vis'), vis[0], vis[1], vis[2], vis[3]);
    this.setClipUniform(g, L('u_clip'), inv, s0);

    let unit = 0;
    const bind = (target: number, tex: WebGLTexture, name: string) => {
      g.activeTexture(g.TEXTURE0 + unit);
      g.bindTexture(target, tex);
      g.uniform1i(L(name), unit);
      unit++;
    };
    slots.forEach((s, i) => {
      const m = s.motion;
      bind(g.TEXTURE_2D, this.motionTex(m), `u_mot${i}`);
      g.uniform1f(L(`u_dt${i}`), m ? s.dtMin : 0);
      g.uniform1f(L(`u_motR${i}`), m ? m.rKm : 1);
      const src = s.src;
      if (src.kind === 'cart') {
        bind(g.TEXTURE_3D, this.occTex(src.occ, src.occDims), `u_occ${i}`);
        g.uniform3f(L(`u_occDims${i}`), ...src.occDims);
        g.uniform2f(L(`u_occBox${i}`), src.rKm, Math.ceil(src.nz / 4) * 4 * src.dz);
        bind(g.TEXTURE_3D, this.cartTex(src), `u_cart${i}`);
        bind(g.TEXTURE_2D, this.shadowTex(src), `u_shadow${i}`);
        g.uniform2f(L(`u_cartBox${i}`), src.rKm, src.nz * src.dz);
      } else {
        bind(g.TEXTURE_3D, this.occTex(src.occ, [128, 128, 32]), `u_occ${i}`);
        g.uniform3f(L(`u_occDims${i}`), 128, 128, 32);
        g.uniform2f(L(`u_occBox${i}`), src.R, src.top);
        bind(g.TEXTURE_2D_ARRAY, this.polarTex(src.data, src.width, src.tilts.length, !!style.nearest), `u_data${i}`);
        const mask = src.mask ?? src.data;
        bind(g.TEXTURE_2D_ARRAY, mask === src.data ? this.polarTex(src.data, src.width, src.tilts.length, !!style.nearest) : this.polarTex(mask, src.maskWidth, src.tilts.length, false), `u_mask${i}`);
        bind(g.TEXTURE_2D, this.tiltTex(src.tilts), `u_tilt${i}`);
        g.uniform1i(L(`u_nt${i}`), src.tilts.length);
      }
    });
    if (cart) {
      const src = s0 as CartSource;
      bind(g.TEXTURE_3D, this.fixed.noise!, 'u_noise');
      g.uniform1f(L('u_base'), src.antKm + (style.baseKm ?? 1.2));
      g.uniform1f(L('u_time'), this.animTime);
      setStorms(g, L, this.storms, this.animTime);
      g.uniform1i(L('u_fine'), this.vivid ? (this.detail ? 2 : 1) : this.detail);
      const by = this.drift ?? this.carried;
      g.uniform3f(L('u_drift'), by[0], by[1], this.drift ? 1 : 0);
      if (this.detail && !ssr) bind(g.TEXTURE_3D, this.fixed.billow!, 'u_billow');
      g.uniform1i(L('u_nFlash'), this.flashN);
      if (this.flashN) {
        g.uniform4fv(L('u_flash'), this.flashData);
        g.uniform1fv(L('u_flashR'), this.flashR);
      }
      g.uniform1f(L('u_night'), src.night ?? 0);
      g.uniform1f(L('u_ground'), this.groundKm(src));
      g.uniform1f(L('u_shadowK'), this.shadows ? 0.6 : 0);
      const [az, el] = src.sun;
      g.uniform3f(L('u_sun'), Math.sin(az * DEG) * Math.cos(el * DEG), Math.cos(az * DEG) * Math.cos(el * DEG), Math.sin(el * DEG));
    } else {
      g.uniform1f(L('u_ant'), s0.antKm);
      g.uniform1i(L('u_useMask'), style.maskLut && (s0 as PolarSource).mask ? 1 : 0);
      bind(g.TEXTURE_2D, this.fixed.lut!, 'u_lut');
      bind(g.TEXTURE_2D, this.fixed.maskLut!, 'u_maskLut');
      bind(g.TEXTURE_2D, this.fixed.warp!, 'u_warp');
    }

    return { L, unit };
  }


  private setClipUniform(g: WebGL2RenderingContext, loc: WebGLUniformLocation | null, inv: Float64Array, site: SiteInfo) {
    if (!this.clipLine) {
      g.uniform4f(loc, 0, 0, 0, 0);
      return;
    }
    const k = this.kmToMerc(site.lat, site.lon);
    const c = maplibregl.MercatorCoordinate.fromLngLat([site.lon, site.lat]);
    const pa = maplibregl.MercatorCoordinate.fromLngLat(this.clipLine[0]);
    const pb = maplibregl.MercatorCoordinate.fromLngLat(this.clipLine[1]);
    const ax = (pa.x - c.x) / k;
    const ay = -(pa.y - c.y) / k;
    const bx = (pb.x - c.x) / k;
    const by = -(pb.y - c.y) / k;
    let nx = -(by - ay);
    let ny = bx - ax;
    const len = Math.hypot(nx, ny) || 1;
    nx /= len;
    ny /= len;
    let d = -(nx * ax + ny * ay);
    // remove the half the camera is on, so the cut face looks at the viewer
    const cam = this.cameraLocal(inv);
    if (cam && nx * cam[0] + ny * cam[1] + d < 0) {
      nx = -nx;
      ny = -ny;
      d = -d;
    }
    g.uniform4f(loc, nx, ny, d, 1);
  }

  /** Camera position in the local km frame (from the inverse view-projection). */
  private cameraLocal(inv: Float64Array): [number, number, number] | null {
    const tf = (x: number, y: number, z: number) => {
      const o = [0, 0, 0, 0];
      for (let r = 0; r < 4; r++) o[r] = inv[r] * x + inv[4 + r] * y + inv[8 + r] * z + inv[12 + r];
      return [o[0] / o[3], o[1] / o[3], o[2] / o[3]];
    };
    const n = tf(0, 0, -1);
    const f = tf(0, 0, 1);
    if (!n.every(Number.isFinite)) return null;
    const d = [n[0] - f[0], n[1] - f[1], n[2] - f[2]];
    const len = Math.hypot(d[0], d[1], d[2]) || 1;
    return [n[0] + (d[0] / len) * 0.01, n[1] + (d[1] / len) * 0.01, n[2] + (d[2] / len) * 0.01];
  }
}

/**
 * Code intervals the transfer function can make visible (opacity > 0 or
 * intensity above the outer shell), merged to at most two.
 */
function visibleIntervals(style: VolumeStyle): [number, number, number, number] {
  const runs: [number, number][] = [];
  const isoCode = style.iso[0] * 255 - 1;
  for (let c = 2; c < 256; c++) {
    const v = style.lut[c * 4 + 3] > 0 || style.lut[1024 + c * 4] >= isoCode;
    if (!v) continue;
    const last = runs[runs.length - 1];
    if (last && last[1] === c - 1) last[1] = c;
    else runs.push([c, c]);
  }
  while (runs.length > 2) {
    let best = 0;
    for (let i = 1; i < runs.length - 1; i++) if (runs[i + 1][0] - runs[i][1] < runs[best + 1][0] - runs[best][1]) best = i;
    runs.splice(best, 2, [runs[best][0], runs[best + 1][1]]);
  }
  const a = runs[0] ?? [999, -1];
  const b = runs[1] ?? [999, -1];
  return [a[0], a[1], b[0], b[1]];
}

/** For each local-km cell: true (east, north) km from the radar along the great circle. */
function buildWarp(lat0: number, lon0: number, R: number, k: number): Float32Array {
  const out = new Float32Array(WARP_N * WARP_N * 2);
  const c = maplibregl.MercatorCoordinate.fromLngLat([lon0, lat0]);
  const p1 = lat0 * DEG;
  const RE = 6371;
  for (let j = 0; j < WARP_N; j++) {
    const Y = -R + ((j + 0.5) / WARP_N) * 2 * R;
    const my = c.y - Y * k;
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * my)));
    for (let i = 0; i < WARP_N; i++) {
      const X = -R + ((i + 0.5) / WARP_N) * 2 * R;
      const lon = (c.x + X * k) * 2 * Math.PI - Math.PI;
      const dl = lon - lon0 * DEG;
      const dp = lat - p1;
      const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(lat) * Math.sin(dl / 2) ** 2;
      const s = 2 * RE * Math.asin(Math.min(1, Math.sqrt(a)));
      const az = Math.atan2(Math.sin(dl) * Math.cos(lat), Math.cos(p1) * Math.sin(lat) - Math.sin(p1) * Math.cos(lat) * Math.cos(dl));
      const o = (j * WARP_N + i) * 2;
      out[o] = s * Math.sin(az);
      out[o + 1] = s * Math.cos(az);
    }
  }
  return out;
}

/** Tileable smoothed value noise for cloud-edge detail. */
function buildNoise(): Uint8Array {
  const N = NOISE_N;
  let seed = 1234567;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  let a = new Float32Array(N * N * N).map(rnd);
  // two 3-tap blur passes per axis (wrapping) give soft blobs
  for (let pass = 0; pass < 2; pass++)
    for (const [dx, dy, dz] of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
      const b = new Float32Array(a.length);
      for (let z = 0; z < N; z++)
        for (let y = 0; y < N; y++)
          for (let x = 0; x < N; x++) {
            const at = (xx: number, yy: number, zz: number) => a[(((zz + N) % N) * N + ((yy + N) % N)) * N + ((xx + N) % N)];
            b[(z * N + y) * N + x] = 0.25 * at(x - dx, y - dy, z - dz) + 0.5 * at(x, y, z) + 0.25 * at(x + dx, y + dy, z + dz);
          }
      a = b;
    }
  let mn = Infinity;
  let mx = -Infinity;
  for (const v of a) {
    mn = Math.min(mn, v);
    mx = Math.max(mx, v);
  }
  return Uint8Array.from(a, (v) => Math.round(((v - mn) / (mx - mn)) * 255));
}

/** Echo top of a volume (km MSL). */
export function echoTop(vol: Volume): number {
  const m = vol.moments.REF;
  if (!m) return 12;
  return echoTopKm(m.data, m.width, vol.tilts, vol.antennaM / 1000);
}
