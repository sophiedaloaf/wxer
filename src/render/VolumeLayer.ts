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
import { globeView } from './globe.ts';
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MlMap } from 'maplibre-gl';
import { GATE0_KM, GATE_KM, LOOKUP_MIN, LOOKUP_N, LOOKUP_STEP, tiltLookup, type Volume } from '../level2/parse.ts';
import { echoTopKm, type MotionField } from '../level2/prep.ts';

const WARP_N = 768;
const NOISE_N = 32;

const QUAD_VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;

const COMPOSITE_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_opacity;
out vec4 frag;
void main() { frag = texture(u_tex, v_uv) * u_opacity; }`;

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

function marchSource(cart: boolean, two: boolean) {
  return `#version 300 es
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
uniform float u_base;     // cloud base, km MSL
uniform float u_time;     // seconds, drives the boiling of cloud edges
uniform vec3 u_sun;       // direction toward the sun
uniform float u_night;    // 0 day … 1 night: dim, cool moonlit clouds
uniform sampler2D u_shadow0;  // sunlight reaching the ground through each column
uniform sampler2D u_shadow1;
uniform float u_ground;   // height of the map's ground in this frame (km)
uniform float u_shadowK;  // shadow strength (0 = off)
uniform int u_nFlash;     // lightning flashes lighting the cloud from inside
uniform vec4 u_flash[8];  // xyz local km, w brightness
uniform float u_flashR[8];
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

out vec4 frag;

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
  return texture(tex, uvw);
}
#endif

void main() {
  vec2 ndc = gl_FragCoord.xy / u_viewport * 2.0 - 1.0;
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
  float jitter = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  vec4 acc = vec4(0.0);
  float t = tn + dt * jitter;
  float prevK = 0.0;
  vec3 prevP = ro + rd * t;
  bool prevClipped = true;
  for (int i = 0; i < 1400; i++) {
    if (t >= tf) break;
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
    float ext = s.r;
    if (ext < 0.004) continue;
    // cloud edges billow: erode thin extinction with noise that travels with the cloud
    float above = smoothstep(u_base - 0.3, u_base + 0.3, p.z);
    // Fine detail evolves in place: three offset copies of the noise fade in and out
    // in turn (renormalised so contrast stays constant), and drift upward like
    // rising turrets. Shapes churn without the cloud itself going anywhere.
    vec3 qa = q0 * vec3(0.07, 0.07, 0.16);
    vec3 qb = q0 * vec3(0.19, 0.19, 0.4) + vec3(0.0, 0.0, -u_time * 0.012);
    float ph = u_time * 0.21;
    vec3 wt = max(vec3(0.0), 0.5 + 0.5 * cos(ph + vec3(0.0, 2.094, 4.189)));
    vec3 nb = vec3(texture(u_noise, qb).r, texture(u_noise, qb + vec3(0.37, 0.71, 0.13)).r,
                   texture(u_noise, qb + vec3(0.83, 0.29, 0.57)).r) - 0.5;
    float fine = 0.5 + dot(wt, nb) / max(length(wt), 1e-3);
    float coarse = texture(u_noise, qa + vec3(0.0, 0.0, -u_time * 0.004)).r;
    // Far away (low over the horizon) a pixel or a step covers more than the noise
    // wavelength: unresolved detail would just sparkle as it animates, so it fades
    // to its mean (fine ~5 km, coarse ~14 km wavelengths).
    // seen at a grazing angle a pixel smears across the cloud tops, so its
    // footprint there grows as the ray flattens out
    float foot = max(t * pixAng / max(abs(rd.z), 0.08), dt);
    fine = mix(fine, 0.5, smoothstep(1.0, 3.0, foot));
    coarse = mix(coarse, 0.5, smoothstep(3.0, 8.0, foot));
    float nz = coarse * 0.62 + fine * 0.38;
    float er = clamp(ext * 1.35 - 0.75 * nz * (1.0 - ext) - 0.06, 0.0, 1.0);
    ext = mix(ext, er, above);
    if (ext <= 0.0) continue;
    float sigma = ext * 6.0 * u_density;
    float alpha = 1.0 - exp(-sigma * dt);
    float m = s.b * 3.0;  // 0 cloud, 1 rain, 2 hail, 3 debris
    vec3 rainC = vec3(0.52, 0.57, 0.64);
    vec3 hailC = vec3(0.82, 0.9, 1.0);
    vec3 debrisC = vec3(0.34, 0.27, 0.2);
    vec3 alb = m < 1.0 ? mix(vec3(1.0), rainC, m) : m < 2.0 ? mix(rainC, hailC, m - 1.0) : mix(hailC, debrisC, m - 2.0);
    float sunT = pow(s.g, 0.65);
    float skyT = s.a;
    // forward scattering brightens edges seen against the sun (silver lining)
    float fwd = pow(max(dot(rd, u_sun), 0.0), 6.0) * (1.0 - ext) * 0.8;
    vec3 col = alb * (vec3(1.0, 0.96, 0.88) * (0.06 + 1.05 * sunT + fwd) + vec3(0.5, 0.6, 0.76) * (0.18 + 0.42 * skyT));
    col *= mix(vec3(1.0), vec3(0.3, 0.34, 0.43), u_night);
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
      acc.a += (1.0 - acc.a) * sh;
    }
  }
#endif
  if (acc.a < 0.003) discard;
  frag = acc;
}`;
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
  motion: MotionField | null;
  /** advection time, minutes (display time − scan time; already scaled by any motion ramp) */
  dtMin: number;
}

interface GLTex {
  tex: WebGLTexture;
  bytes: number;
  used: number;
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
  private fboSize = [0, 0];
  private texCache = new Map<object, GLTex>();
  private fixed: Partial<Record<'lut' | 'maskLut' | 'warp' | 'noise' | 'zeroMot' | 'noShadow', WebGLTexture>> = {};
  private floatLinear = false;

  private slots: Slot[] = [];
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
  /** frames marched (for diagnostics) */
  marches = 0;

  onAdd(map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    map.on('moveend', this.refine);
    const g = gl as WebGL2RenderingContext;
    this.gl = g;
    this.floatLinear = !!g.getExtension('OES_texture_float_linear');
    this.comp = compile(g, QUAD_VS, COMPOSITE_FS);
    for (const n of ['u_tex', 'u_opacity']) this.cloc[n] = g.getUniformLocation(this.comp, n);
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
      if (this.fbo) g.deleteFramebuffer(this.fbo);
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
    this.fixed = {};
    this.fbo = this.fboTex = undefined;
    this.fboSize = [0, 0];
    this.gl = undefined;
  }

  /** Set the volumes to draw: one, or two blended with weight w toward the second (beyond 1 for cloud trends). */
  setSlots(slots: Slot[], w = 0) {
    this.slots = slots.slice(0, 2);
    // w > 1 extrapolates past the second volume (live cloud trend); only cloud volumes use it
    const hi = this.slots[0]?.src.kind === 'cart' ? 2 : 1;
    this.w = this.slots.length > 1 ? Math.max(0, Math.min(hi, w)) : 0;
    this.version++;
    this.map?.triggerRepaint();
  }

  /** The volume that dominates the picture (blend weight ≥ ½, or the latest in a trend). */
  get dominant(): Slot | null {
    if (!this.slots.length) return null;
    return this.slots.length > 1 && this.w >= 0.5 ? this.slots[1] : this.slots[0];
  }

  get hasData() {
    return this.slots.length > 0;
  }

  setStyle(style: VolumeStyle) {
    this.style = style;
    this.styleDirty = true;
    this.vis = visibleIntervals(style);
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

  /** Anything else that changes the picture (mode, exaggeration, quality…). */
  invalidate() {
    this.version++;
    this.map?.triggerRepaint();
  }

  /** Cut the volume along a vertical plane through a→b (lng/lat); the half nearer the camera is removed. */
  setClip(line: [[number, number], [number, number]] | null) {
    this.clipLine = line;
    this.version++;
    this.map?.triggerRepaint();
  }

  private kmToMerc(lat: number, lon: number) {
    return maplibregl.MercatorCoordinate.fromLngLat([lon, lat]).meterInMercatorCoordinateUnits() * 1000;
  }

  private program(cart: boolean, two: boolean) {
    const key = `${+cart}${+two}`;
    let p = this.progs.get(key);
    if (!p) {
      const prog = compile(this.gl!, QUAD_VS, marchSource(cart, two));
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
    if (total <= TEX_BUDGET) return;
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
      if (total <= TEX_BUDGET) break;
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
      return [t, src.rgba.length];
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
      g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MIN_FILTER, g.LINEAR);
      g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MAG_FILTER, g.LINEAR);
      for (const p of [g.TEXTURE_WRAP_S, g.TEXTURE_WRAP_T, g.TEXTURE_WRAP_R]) g.texParameteri(g.TEXTURE_3D, p, g.REPEAT);
    }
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
    this.fboSize = [w, h];
    this.lastKey = '';
  }

  // --- render ---------------------------------------------------------------

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    const g = gl as WebGL2RenderingContext;
    if (!this.visible || !this.slots.length || !this.style || !this.comp || !this.vao) return;
    const s0 = this.slots[0].src;
    const cart = s0.kind === 'cart';
    // both slots must be the same kind; otherwise draw only the first
    const slots = this.slots.length > 1 && this.slots[1].src.kind === s0.kind ? this.slots : [this.slots[0]];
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

    const prevFb = g.getParameter(g.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    // quality is relative to CSS pixels so retina screens don't pay 4× for it;
    // while the camera moves, drop resolution (the idle frame after moveend is full quality)
    const moving = this.map?.isMoving() ?? false;
    const q = moving ? Math.min(this.quality, 0.35) : this.quality;
    const scale = Math.min(1, q / (this.map?.getPixelRatio() || window.devicePixelRatio || 1));
    const w = Math.max(1, Math.round(vp[2] * scale));
    const h = Math.max(1, Math.round(vp[3] * scale));
    this.ensureTarget(w, h);

    // Re-march only when something that affects the picture changed.
    let key = `${this.version}|${w}x${h}|${this.exaggeration}|${this.map?.getTerrain()?.exaggeration ?? 0}|${this.shadows}|${this.mode}|${this.lighting}|${this.maxSteps}|${this.minStep}`;
    for (let i = 0; i < 16; i++) key += '|' + inv[i].toPrecision(9);
    if (key !== this.lastKey) {
      this.march(g, slots, cart, two, inv, w, h);
      this.lastKey = key;
      this.marches++;
    }

    // composite. Every piece of state it depends on is set here: inheriting MapLibre's
    // (depth test against the terrain, stencil, culling) on frames that skip the march
    // but not on frames that run it made the picture alternate, e.g. a flickering
    // horizon while clouds animate.
    g.bindFramebuffer(g.FRAMEBUFFER, prevFb);
    g.viewport(vp[0], vp[1], vp[2], vp[3]);
    g.disable(g.DEPTH_TEST);
    g.disable(g.STENCIL_TEST);
    g.disable(g.CULL_FACE);
    g.disable(g.SCISSOR_TEST);
    g.depthMask(false);
    g.colorMask(true, true, true, true);
    g.useProgram(this.comp);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, this.fboTex!);
    g.uniform1i(this.cloc.u_tex, 0);
    g.uniform1f(this.cloc.u_opacity, this.opacity);
    g.enable(g.BLEND);
    g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
    g.bindVertexArray(this.vao);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    if (cart && this.boltVerts && this.bolts) this.drawBolts(g, P, vp);
    g.bindVertexArray(null);
    g.activeTexture(g.TEXTURE0);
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
    g.bindTexture(g.TEXTURE_2D, this.fboTex!);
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

  private march(g: WebGL2RenderingContext, slots: Slot[], cart: boolean, two: boolean, inv: Float64Array, w: number, h: number) {
    const s0 = slots[0].src;
    const R = Math.max(...slots.map((s) => (s.src.kind === 'cart' ? s.src.rKm : s.src.R)));
    const top = Math.max(...slots.map((s) => (s.src.kind === 'cart' ? s.src.nz * s.src.dz : s.src.top)));
    this.uploadFixed(s0, R);

    g.bindFramebuffer(g.FRAMEBUFFER, this.fbo!);
    g.viewport(0, 0, w, h);
    g.clearColor(0, 0, 0, 0);
    g.clear(g.COLOR_BUFFER_BIT);
    g.disable(g.DEPTH_TEST);
    g.disable(g.STENCIL_TEST);
    g.disable(g.CULL_FACE);
    g.disable(g.BLEND);

    const { prog, loc } = this.program(cart, two);
    g.useProgram(prog);
    const L = (n: string) => {
      if (!loc.has(n)) loc.set(n, g.getUniformLocation(prog, n));
      return loc.get(n)!;
    };
    const style = this.style!;
    g.uniformMatrix4fv(L('u_invP'), false, new Float32Array(inv));
    g.uniform2f(L('u_viewport'), w, h);
    g.uniform1f(L('u_R'), R);
    g.uniform1f(L('u_top'), top);
    g.uniform1f(L('u_density'), style.density);
    g.uniform1f(L('u_exag'), this.exaggeration);
    g.uniform1f(L('u_light'), this.lighting ? 1 : 0);
    g.uniform1i(L('u_mode'), this.mode === 'surface' ? 1 : 0);
    g.uniform2f(L('u_iso'), style.iso[0], style.iso[1]);
    g.uniform1f(L('u_maxSteps'), this.maxSteps);
    g.uniform1f(L('u_minStep'), cart ? Math.max(this.minStep, 0.25) : this.minStep);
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

    g.bindVertexArray(this.vao!);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    g.bindVertexArray(null);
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
