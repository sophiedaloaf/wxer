// The ray-traced clouds of an exported video (src/export): a volumetric path tracer.
//
// The live clouds (VolumeLayer.ts) shade each point from two baked numbers, how much sun
// and how much sky reach it. This follows light itself: rays enter the cloud, scatter from
// droplet to droplet (up to BOUNCES times) and leave toward the sun, the sky or the ground,
// so thick cloud glows, bases go dark, towers shade each other and low sun turns them gold.
// It runs for as many samples per pixel as asked, so a frame takes a second or more rather
// than a few milliseconds.
//
// Per frame:
//  1. bake    the two scans either side of it, carried along the storm motion and blended,
//             into one density grid (1024×1024×96, src/level2/prep.ts `fine`)
//  2. bound   the densest cell of each 4×4×4 block, so rays cross clear air in one stride
//             and thin cloud in long ones (delta tracking)
//  3. trace   sample by sample into a float target, in bands, waiting for the GPU between
//             (rays that meet water bounce off its waves, on up to the clouds it mirrors)
//  4. finish  average, clean up what noise is left, tone-map
//
// Edges are carved by four scales of billowed noise, from ~16 km down to a couple of
// hundred metres, instead of the live clouds' two.

import { sleep } from '../export/wait.ts';
import { sunPosition } from '../level2/prep.ts';
import type { MotionField } from '../level2/prep.ts';
import { GLSL_STORMS, setStorms, stormsNow } from './stormShape.ts';
import type { CartSource, Slot } from './VolumeLayer.ts';

const BOUNCES = 40;
export const NOISE = 128;
const BLOCK = [4, 4, 4] as const;
const DEG = Math.PI / 180;

const VS = `#version 300 es
in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;
const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;
`;

export const NOISE_FS = `${HEAD}
uniform float u_z;
out vec4 frag;
uvec3 pcg(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
vec3 rnd(ivec3 c, int n, uint salt) { return vec3(pcg(uvec3((c % n + n) % n) + salt)) / 4294967295.0; }
// 1 at the middle of a cell's bump, 0 far from any: tiles every n cells
float billow(vec3 p, int n, uint salt) {
  p *= float(n);
  ivec3 c = ivec3(floor(p));
  vec3 f = fract(p);
  float d = 1.0;
  for (int z = -1; z <= 1; z++) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec3 o = ivec3(x, y, z);
    vec3 v = vec3(o) + rnd(c + o, n, salt) - f;
    d = min(d, dot(v, v));
  }
  return 1.0 - sqrt(d);
}
float value(vec3 p, int n, uint salt) {
  p *= float(n);
  ivec3 c = ivec3(floor(p));
  vec3 f = fract(p);
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float s = 0.0;
  for (int k = 0; k < 8; k++) {
    ivec3 o = ivec3(k & 1, (k >> 1) & 1, k >> 2);
    vec3 w = mix(1.0 - f, f, vec3(o));
    s += rnd(c + o, n, salt).x * w.x * w.y * w.z;
  }
  return s;
}
void main() {
  vec3 p = vec3(gl_FragCoord.xy, u_z) / ${NOISE.toFixed(1)};
  float v = value(p, 4, 1u) * 0.5 + value(p, 8, 2u) * 0.3 + value(p, 16, 3u) * 0.2;
  float a = billow(p, 4, 4u) * 0.6 + billow(p, 8, 5u) * 0.27 + billow(p, 16, 6u) * 0.13;
  float b = billow(p, 6, 7u) * 0.6 + billow(p, 13, 8u) * 0.27 + billow(p, 26, 9u) * 0.13;
  // (stretched to use the 8 bits; both average about a half)
  frag = vec4(clamp((v - 0.2) / 0.6, 0.0, 1.0), clamp((a - 0.2) / 0.6, 0.0, 1.0), clamp((b - 0.2) / 0.6, 0.0, 1.0), 1.0);
}`;

// a scan's cells softened (1-2-1 along each axis: eight reads between cells come to that),
// what it's made of averaged over cloud only
const SOFTEN_FS = `${HEAD}
uniform int u_z;
uniform sampler3D u_vol;
out vec4 frag;
void main() {
  vec3 n = vec3(textureSize(u_vol, 0)), c = vec3(gl_FragCoord.xy, float(u_z) + 0.5);
  float e = 0.0, m = 0.0;
  for (int i = 0; i < 8; i++) {
    vec2 v = textureLod(u_vol, (c + vec3(i & 1, (i >> 1) & 1, i >> 2) - 0.5) / n, 0.0).rg;
    e += v.r;
    m += v.r * v.g;
  }
  frag = vec4(e / 8.0, m / max(e, 1e-4), 0.0, 1.0);
}`;

const BAKE_FS = `${HEAD}
uniform float u_z;        // km
uniform vec2 u_size;
uniform float u_R;
uniform float u_w;
uniform int u_two;
uniform sampler2D u_mot0;
uniform sampler2D u_mot1;
uniform vec2 u_adv0;      // motion field radius, minutes
uniform vec2 u_adv1;
uniform sampler3D u_cart0;
uniform sampler3D u_cart1;
uniform vec2 u_box0;      // radius, top
uniform vec2 u_box1;
out vec4 frag;
vec2 advect(sampler2D mot, vec2 a, vec2 xy) {
  if (a.y == 0.0) return xy;
  vec2 m1 = textureLod(mot, (xy + a.x) / (2.0 * a.x), 0.0).xy;
  vec2 mid = xy - m1 * a.y * 0.5;
  return xy - textureLod(mot, (mid + a.x) / (2.0 * a.x), 0.0).xy * a.y;
}
vec2 at(sampler3D t, vec2 box, vec2 xy) {
  vec3 c = vec3((xy + box.x) / (2.0 * box.x), u_z / box.y);
  if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return vec2(0.0);
  return textureLod(t, c, 0.0).rg;
}
void main() {
  vec2 xy = gl_FragCoord.xy / u_size * 2.0 * u_R - u_R;
  vec2 a = at(u_cart0, u_box0, advect(u_mot0, u_adv0, xy));
  if (u_two == 1) {
    vec2 b = at(u_cart1, u_box1, advect(u_mot1, u_adv1, xy));
    // (what it's made of is averaged over cloud only)
    float wa = a.r * (1.0 - u_w), wb = b.r * u_w;
    a = vec2(wa + wb, wa + wb > 0.0 ? (a.g * wa + b.g * wb) / (wa + wb) : 0.0);
  }
  frag = vec4(a, 0.0, 1.0);
}`;

const BOUND_FS = `${HEAD}
uniform int u_z;
uniform sampler3D u_vol;
out vec4 frag;
void main() {
  // one cell past each side: a linear read near the edge reaches into the next block
  ivec3 n = textureSize(u_vol, 0), o = ivec3(ivec2(gl_FragCoord.xy), u_z) * ivec3(${BLOCK.join(', ')});
  float m = 0.0;
  for (int z = -1; z <= ${BLOCK[2]}; z++) for (int y = -1; y <= ${BLOCK[1]}; y++) for (int x = -1; x <= ${BLOCK[0]}; x++)
    m = max(m, texelFetch(u_vol, clamp(o + ivec3(x, y, z), ivec3(0), n - 1), 0).r);
  frag = vec4(m, 0.0, 0.0, 1.0);
}`;

/** how the grid's 0…1 becomes extinction (per km): thin veils stay thin, solid cloud is solid */
const DENSITY = `
uniform float u_density;
uniform float u_base;
float sigmaOf(float e) { return e * (5.0 + 50.0 * smoothstep(0.15, 0.7, e)) * u_density; }
// e, eaten into by noise n; top: the thickest cloud around, so a thin veil and a solid
// tower are carved alike. Never more than 1.35 e (what the bounds count on).
float carve(float e, float n, float top) { return min(top * smoothstep(n * 0.8, n * 0.8 + 0.22, e / max(top, 0.04)), min(1.0, e * 1.35)); }
`;

const TRACE_FS = `${HEAD}${DENSITY}
uniform mat4 u_invP;
uniform vec2 u_viewport;
uniform vec2 u_box;       // radius, top (km)
uniform vec3 u_blocks;
uniform vec3 u_blockKm;
uniform float u_exag;
uniform vec2 u_drift;
uniform float u_time;
uniform float u_ground;
uniform float u_shadowK;
uniform vec3 u_sun;
uniform vec3 u_sunE;      // its light
uniform vec3 u_zenith;
uniform vec3 u_horizon;
uniform vec3 u_soil;      // light coming up off the ground
uniform uvec2 u_seed;
uniform sampler3D u_vol;
uniform sampler3D u_max;
uniform sampler3D u_noise;
uniform int u_hasWater;
uniform sampler2D u_water;  // the water in view (WaterLayer's surface)
uniform int u_hasSolid;
uniform sampler2D u_solid;  // buildings standing in front of it
out vec4 frag;
#define STORM_DARK
float rnd();
#define STORM_NOISE(p, l) textureLod(u_noise, p, l).rgb
#define STORM_TEXELS ${NOISE.toFixed(1)}
${GLSL_STORMS}

uvec4 S;
float rnd() {
  S = S * 1664525u + 1013904223u;
  S.x += S.y * S.w; S.y += S.z * S.x; S.z += S.x * S.y; S.w += S.y * S.z;
  S ^= S >> 16u;
  S.x += S.y * S.w; S.y += S.z * S.x; S.z += S.x * S.y; S.w += S.y * S.z;
  return float(S.x >> 8u) / 16777216.0;
}

float foot;   // what a pixel covers there, km
float mat;    // what the last cloud read is made of
bool soft = false;  // light that has scattered a few times: the finest detail makes no odds to it

const vec2 SMALL = vec2(0.5, 0.5);  // …so it gets their averages
const int SOFT = 4;
float heads(vec3 q, float l) {
  vec3 a = textureLod(u_noise, q / 17.0 - vec3(0.0, 0.0, u_time * 0.006), max(l - log2(17.0), 0.0)).rgb;
  vec2 small = vec2(SMALL);
  if (!soft) {
    small.x = textureLod(u_noise, q / 4.7 + a.r * 0.12 - vec3(0.0, 0.0, u_time * 0.014), max(l - log2(4.7), 0.0)).b;
    small.y = textureLod(u_noise, q.zxy / 1.7 + 0.37, max(l - log2(1.7), 0.0)).g;
  }
  // rounded heads outward, wisps where it's thin
  return 1.0 - (a.r * 0.16 + a.g * 0.48 + small.x * 0.25 + small.y * 0.11);
}
float cloudSigma(vec3 p) {
  vec2 v = textureLod(u_vol, vec3((p.xy + u_box.x) / (2.0 * u_box.x), p.z / u_box.y), 0.0).rg;
  mat = v.g;
  if (u_nStorm > 0) v.r *= cleared(p);
  if (v.r < 0.004) return 0.0;
  if (p.z < u_base - 0.25) return sigmaOf(v.r);
  // the noise is carried along with the storms, and stretched like the scene is
  float l = log2(max(foot, 1e-3) * ${NOISE.toFixed(1)});
  vec3 at;
  vec2 wh = u_nStorm > 0 ? whirl(p, at) : vec2(0.0);
  // (between turning and not: one or the other each time, which averages out)
  float n = heads(vec3(wh.x > 0.0 && rnd() < wh.x ? at.xy : p.xy - u_drift, p.z * u_exag), l);
  if (wh.y > 0.0) n += 0.13 * wh.y * bands(at, u_exag);
  n = clamp((n - 0.5) * 2.0 + 0.5, 0.0, 1.0);
  float top = max(v.r, textureLod(u_max, vec3((p.xy + u_box.x) / (2.0 * u_box.x), p.z / u_box.y), 0.0).r);
  return sigmaOf(mix(v.r, carve(v.r, n, top), smoothstep(u_base - 0.25, u_base + 0.25, p.z)));
}

float sigmaAt(vec3 p) {
  float s = cloudSigma(p);
  if (u_nStorm == 0 || p.z > u_base + 0.4) return s;
  vec3 hang = under(p, u_time, foot, soft ? 0 : 2, false);
  float h = hang.x * LOW_SIGMA * u_density;
  if (h <= s) return s;
  mat = hang.y > 0.5 ? 0.88 : 0.05;
  return h;
}

// the block p is in: the most extinction there can be in it, and how far out of it is
float boundAt(vec3 p, vec3 d, out float leave) {
  vec3 c = floor(vec3(p.xy + u_box.x, p.z) / u_blockKm);
  vec3 lo = c * u_blockKm - vec3(u_box.x, u_box.x, 0.0);
  // (running along a face, it never leaves through it: rounding would hold it there)
  bvec3 along = lessThan(abs(d), vec3(1e-4));
  vec3 t = mix((mix(lo, lo + u_blockKm, step(0.0, d)) - p) / mix(d, vec3(1.0), along), vec3(1e6), along);
  leave = max(min(min(t.x, t.y), t.z), 0.0) + 1e-3;
  if (any(lessThan(c, vec3(0.0))) || any(greaterThanEqual(c, u_blocks))) return -1.0;
  float e = texelFetch(u_max, ivec3(c), 0).r;
  float s = e < 0.004 ? 0.0 : sigmaOf(min(1.0, e * 1.35));
  // (what hangs under a storm isn't in the grid)
  if (lo.z < u_base + 0.4)
    for (int i = 0; i < u_nStorm; i++)
      if (length(clamp(u_storm[i].xy, lo.xy, lo.xy + u_blockKm.xy) - u_storm[i].xy) < LOW_R) s = max(s, LOW_SIGMA * u_density);
  return s;
}

// on to the next droplet it meets (false: out of the clouds)
bool fly(inout vec3 p, vec3 d, float k) {
  for (int i = 0; i < 900; i++) {
    float leave, m = boundAt(p, d, leave) * k;
    if (m < 0.0) return false;
    float s = m > 0.0 ? -log(1.0 - rnd()) / m : 1e9;
    if (s >= leave) { p += d * leave; continue; }
    p += d * s;
    if (rnd() * m < sigmaAt(p) * k) return true;
  }
  return true;  // (that long among dense cloud: it's inside)
}
// how much light gets through from p along d
float through(vec3 p, vec3 d, float k) {
  float T = 1.0;
  for (int i = 0; i < 700; i++) {
    float leave, m = boundAt(p, d, leave) * k;
    if (m < 0.0) break;
    float s = m > 0.0 ? -log(1.0 - rnd()) / m : 1e9;
    if (s >= leave) { p += d * leave; continue; }
    p += d * s;
    T *= 1.0 - sigmaAt(p) * k / m;
    if (T < 0.12) {
      if (rnd() > 0.4) return 0.0;
      T *= 2.5;
    }
  }
  return T;
}

const float PI = 3.14159265;
float hg(float c, float g) { float q = 1.0 + g * g - 2.0 * g * c; return (1.0 - g * g) / (4.0 * PI * q * sqrt(q)); }
// droplets throw most light forward, and a little straight back
float phase(float c) { return mix(hg(c, -0.25), hg(c, 0.8), 0.75); }
// one minus how far forward that throws it on average (0.75 × 0.8 − 0.25 × 0.25)
const float EVEN = 0.46;
vec3 around(vec3 w, float c) {
  float s = sqrt(max(0.0, 1.0 - c * c)), a = 2.0 * PI * rnd();
  vec3 u = normalize(cross(abs(w.z) < 0.9 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0), w));
  return normalize((u * cos(a) + cross(w, u) * sin(a)) * s + w * c);
}
vec3 sky(vec3 d) { return d.z > 0.0 ? mix(u_horizon, u_zenith, pow(d.z, 0.45)) : mix(u_horizon * 0.5, u_soil, min(1.0, -d.z * 5.0)); }
vec3 albedo(float m) {
  m *= 3.0;  // cloud, rain, hail, debris
  vec3 rain = vec3(0.962, 0.97, 0.978), hail = vec3(0.982, 0.993, 0.999), dust = vec3(0.8, 0.7, 0.58);
  return m < 1.0 ? mix(vec3(0.9996), rain, m) : m < 2.0 ? mix(rain, hail, m - 1.0) : mix(hail, dust, m - 2.0);
}

// where a ray is within the box of cloud
bool enter(vec3 o, vec3 d, out float t0, out float t1) {
  vec3 inv = 1.0 / mix(d, vec3(1e-7), lessThan(abs(d), vec3(1e-7)));
  vec3 ta = (vec3(-u_box.x, -u_box.x, 0.0) - o) * inv, tb = (vec3(u_box.x, u_box.x, u_box.y) - o) * inv;
  t0 = max(max(min(ta.x, tb.x), min(ta.y, tb.y)), max(min(ta.z, tb.z), 0.0));
  t1 = min(min(max(ta.x, tb.x), max(ta.y, tb.y)), max(ta.z, tb.z));
  return t1 > t0;
}

// Off the water: turns d into its reflection in one facet of the waves (those drawn, and by
// chance those too small to see, calmed so a storm's image doesn't smear away) and returns how much of the light goes that way. Worked
// out in the scene as it's drawn, heights stretched, so the image lines up with the storm.
float bounce(inout vec3 d, vec2 px) {
  ivec2 at = clamp(ivec2(px / u_viewport * vec2(textureSize(u_water, 0))), ivec2(0), textureSize(u_water, 0) - 1);
  vec4 w = texelFetch(u_water, at, 0);
  if (u_hasSolid == 1) w.a *= 1.0 - textureLod(u_solid, px / u_viewport, 0.0).a;
  if (w.a < 0.01) return 0.0;
  vec3 V = -normalize(vec3(d.xy, d.z * u_exag));
  float a = 2.0 * PI * rnd();
  vec2 slope = w.xy / sqrt(max(0.05, 1.0 - dot(w.xy, w.xy))) + sqrt(-w.z * 0.3 * log(1.0 - rnd())) * vec2(cos(a), sin(a));
  vec3 H = normalize(vec3(slope, 1.0));
  float vh = dot(V, H);
  if (vh <= 0.0) return 0.0;  // (it faces away)
  float F = 0.04 + 0.96 * pow(1.0 - vh, 5.0);
  F *= min(vh / max(V.z * H.z, 1e-3), 2.0);
  vec3 R = reflect(-V, H);
  d = normalize(vec3(R.xy, max(abs(R.z), 1e-3) / u_exag));
  return min(F, 1.0) * w.a;
}

void main() {
  S = uvec4(uvec2(gl_FragCoord.xy), u_seed);
  rnd();
  vec2 px = gl_FragCoord.xy + vec2(rnd(), rnd()) + vec2(rnd(), rnd()) - 1.0;  // (a tent filter a pixel wide)
  vec2 ndc = px / u_viewport * 2.0 - 1.0;
  vec4 n4 = u_invP * vec4(ndc, -1.0, 1.0), f4 = u_invP * vec4(ndc, 1.0, 1.0);
  vec4 g4 = u_invP * vec4(ndc + vec2(2.0 / u_viewport.x, 0.0), 1.0, 1.0);
  vec3 ro = n4.xyz / n4.w;
  vec3 d = normalize((f4.xyz * n4.w - n4.xyz * f4.w) * sign(n4.w));
  float pix = length(normalize((g4.xyz * n4.w - n4.xyz * g4.w) * sign(n4.w)) - d);

  // into the box of cloud
  float t0, t1, shade = 0.0, share = 1.0;
  frag = vec4(0.0);
  bool in_ = enter(ro, d, t0, t1);
  vec3 p = ro + d * (t0 + 1e-3);
  foot = pix * (t0 + (t1 - t0) * 0.3);

  if (in_ && fly(p, d, 1.0)) foot = pix * length(p - ro);
  else {
    // clear all the way to the ground
    float tg = (u_ground - ro.z) / d.z;
    if (d.z > -1e-4 || tg < 0.0) return;
    vec3 g = ro + d * tg + vec3(0.0, 0.0, 0.01);
    float r = length(g.xy) / u_box.x;
    if (u_shadowK > 0.0 && r < 1.0) {
      vec3 s = around(u_sun, 1.0 - rnd() * 4e-5);  // (the sun is a disc: soft edges)
      shade = (1.0 - through(g, s, 1.0)) * u_shadowK * (1.0 - smoothstep(0.85, 1.0, r));
    }
    frag.a = shade;
    // water: on to the clouds it mirrors (where it mirrors sky, the sea has drawn that)
    if (u_hasWater == 0) return;
    share = bounce(d, px);
    if (share <= 0.0 || !enter(g, d, t0, t1)) return;
    p = g + d * (t0 + 1e-3);
    foot = pix * (tg + t0 + (t1 - t0) * 0.3);
    if (!fly(p, d, 1.0)) return;
    foot = pix * (tg + length(p - g));
  }
  vec3 L = vec3(0.0), T = vec3(1.0);
  for (int b = 0; b < ${BOUNCES}; b++) {
    T *= albedo(mat);
    // After a couple of forward scatters light has lost its direction: the rest is
    // followed as fewer, even scatters through thinner cloud, which comes to the same.
    bool sharp = b < 2;
    soft = b >= SOFT;
    // (deep in, the sun is looked for at every other scatter, and counted twice)
    if (b < 5 || rnd() < 0.5) L += T * u_sunE * (sharp ? phase(dot(d, u_sun)) : (b < 5 ? 0.25 : 0.5) / PI) * through(p, u_sun, sharp ? 1.0 : EVEN);
    if (sharp) {
      float g = rnd() < 0.75 ? 0.8 : -0.25, q = (1.0 - g * g) / (1.0 - g + 2.0 * g * rnd());
      d = around(d, (1.0 + g * g - q * q) / (2.0 * g));
    } else d = around(d, 2.0 * rnd() - 1.0);
    if (!fly(p, d, sharp ? 1.0 : EVEN)) {
      L += T * sky(d);
      T = vec3(0.0);
      break;
    }
    if (b > 6) {
      float k = max(T.x, max(T.y, T.z));
      if (rnd() > k) { T = vec3(0.0); break; }
      T /= k;
    }
  }
  // (still inside after all that: about what light there is deep in)
  L += T * (u_zenith + u_horizon) * 0.1;
  // one lucky ray must not leave a bright dot
  float m = max(L.x, max(L.y, L.z));
  frag = vec4((m > 12.0 ? L * (12.0 / m) : L) * share, 1.0 - (1.0 - shade) * (1.0 - share));
}`;

// average, and even out the last of the grain: neighbours count by how alike they are,
// so edges stay
const FINISH_FS = `${HEAD}
uniform sampler2D u_acc;
uniform float u_n;
uniform float u_exposure;
uniform float u_clean;
out vec4 frag;
vec3 tone(vec3 c) {
  c *= u_exposure;
  c = c * (1.0 + c / 6.0) / (1.0 + c * 0.62);  // a soft shoulder
  return mix(c * 12.92, 1.055 * pow(max(c, 1e-5), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
vec4 at(ivec2 p) {
  vec4 v = texelFetch(u_acc, clamp(p, ivec2(0), textureSize(u_acc, 0) - 1), 0) / u_n;
  return vec4(sqrt(max(v.rgb, 0.0)), v.a);
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 c = at(p);
  if (u_clean > 0.0) {
    // (against a small average, not the pixel alone: a noisy pixel can't vouch for itself)
    vec4 m = c * 2.0;
    m = (m + at(p + ivec2(1, 0)) + at(p - ivec2(1, 0)) + at(p + ivec2(0, 1)) + at(p - ivec2(0, 1))) / 6.0;
    vec4 s = vec4(0.0);
    float w = 0.0;
    for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
      vec4 q = at(p + ivec2(x, y));
      vec4 e = (q - m) / vec4(vec3(u_clean), u_clean * 1.5);
      float k = exp(-dot(e, e) - float(x * x + y * y) * 0.3);
      s += q * k;
      w += k;
    }
    c = s / w;
  }
  if (c.a < 0.002) { frag = vec4(0.0); return; }
  frag = vec4(tone(c.rgb * c.rgb / c.a) * c.a, c.a);
}`;

export interface TraceView {
  /** screen → the clouds' own frame (VolumeLayer's) */
  inv: Float64Array;
  w: number;
  h: number;
}
export interface TraceScene {
  slots: Slot[];
  w: number;
  time: number;
  /** cloud base, km above ground */
  baseKm: number;
  density: number;
  exag: number;
  drift: [number, number];
  /** seconds into the video */
  clock: number;
  groundKm: number;
  shadows: boolean;
  /** the water in view and what stands in front of it, for the reflections */
  water?: WebGLTexture;
  solid?: WebGLTexture;
}

type Loc = Map<string, WebGLUniformLocation | null>;

/** What the tracer needs from the graphics card, beyond being fast. */
export function canTrace(g: WebGL2RenderingContext): boolean {
  return !!g.getExtension('EXT_color_buffer_float') && !!g.getExtension('EXT_float_blend') && g.getParameter(g.MAX_3D_TEXTURE_SIZE) >= 1024;
}

export class CloudTracer {
  private progs = new Map<string, { p: WebGLProgram; loc: Loc }>();
  private vao: WebGLVertexArrayObject;
  private quad: WebGLBuffer;
  private fb: WebGLFramebuffer;
  private noise?: WebGLTexture;
  private vol?: { tex: WebGLTexture; bound: WebGLTexture; n: number; nz: number };
  private acc?: { tex: WebGLTexture; out: WebGLTexture; w: number; h: number };
  private cached = new Map<object, WebGLTexture>();
  private frame = 0;

  constructor(private g: WebGL2RenderingContext) {
    canTrace(g); // (turns the extensions on)
    this.fb = g.createFramebuffer()!;
    this.vao = g.createVertexArray()!;
    this.quad = g.createBuffer()!;
    g.bindVertexArray(this.vao);
    g.bindBuffer(g.ARRAY_BUFFER, this.quad);
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
    g.bindVertexArray(null);
    g.bindBuffer(g.ARRAY_BUFFER, null);
  }

  dispose() {
    const g = this.g;
    for (const { p } of this.progs.values()) g.deleteProgram(p);
    for (const t of this.cached.values()) g.deleteTexture(t);
    for (const t of [this.noise, this.vol?.tex, this.vol?.bound, this.acc?.tex, this.acc?.out]) if (t) g.deleteTexture(t);
    g.deleteFramebuffer(this.fb);
    g.deleteVertexArray(this.vao);
    g.deleteBuffer(this.quad);
  }

  /** Trace one frame. The caller resets MapLibre's idea of the GL state afterwards. */
  async trace(scene: TraceScene, view: TraceView, samples: number, step: (done: number) => boolean): Promise<WebGLTexture | null> {
    const g = this.g;
    this.frame++;
    this.baseState();
    const src = scene.slots[0].src as CartSource;
    const box: [number, number] = [src.rKm, src.nz * src.dz];
    const light = lighting(scene.time, src.lat, src.lon);
    const base = src.antKm - 0.03 + scene.baseKm;
    this.prepare(scene, box);
    await this.done();

    if (this.acc?.w !== view.w || this.acc.h !== view.h) {
      if (this.acc) for (const t of [this.acc.tex, this.acc.out]) g.deleteTexture(t);
      this.acc = { tex: this.flat(g.RGBA32F, view.w, view.h), out: this.flat(g.RGBA8, view.w, view.h), w: view.w, h: view.h };
    }
    const acc = this.acc;
    const vol = this.vol!;
    const storms = stormsNow(scene.slots, scene.w);
    const bind = () => {
      // (other layers may have drawn between samples)
      this.baseState();
      this.target(acc.tex, view.w, view.h);
      const L = this.use('trace', TRACE_FS);
      this.tex(L('u_vol'), 0, g.TEXTURE_3D, vol.tex);
      this.tex(L('u_max'), 1, g.TEXTURE_3D, vol.bound);
      this.tex(L('u_noise'), 2, g.TEXTURE_3D, this.noise!);
      g.uniform1i(L('u_hasWater'), scene.water ? 1 : 0);
      g.uniform1i(L('u_hasSolid'), scene.solid ? 1 : 0);
      this.tex(L('u_water'), 3, g.TEXTURE_2D, scene.water ?? null);
      this.tex(L('u_solid'), 4, g.TEXTURE_2D, scene.solid ?? null);
      g.uniformMatrix4fv(L('u_invP'), false, new Float32Array(view.inv));
      g.uniform2f(L('u_viewport'), view.w, view.h);
      g.uniform2f(L('u_box'), ...box);
      const bx = Math.ceil(vol.n / BLOCK[0]), bz = Math.ceil(vol.nz / BLOCK[2]);
      g.uniform3f(L('u_blocks'), bx, bx, bz);
      g.uniform3f(L('u_blockKm'), (2 * box[0] * BLOCK[0]) / vol.n, (2 * box[0] * BLOCK[1]) / vol.n, (box[1] * BLOCK[2]) / vol.nz);
      g.uniform1f(L('u_exag'), scene.exag);
      g.uniform1f(L('u_density'), scene.density);
      g.uniform1f(L('u_base'), base);
      g.uniform2f(L('u_drift'), ...scene.drift);
      g.uniform1f(L('u_time'), scene.clock);
      setStorms(g, L, storms, scene.clock);
      g.uniform1f(L('u_ground'), scene.groundKm);
      g.uniform1f(L('u_shadowK'), scene.shadows ? 0.62 * light.day : 0);
      g.uniform3f(L('u_sun'), ...light.dir);
      g.uniform3f(L('u_sunE'), ...light.sun);
      g.uniform3f(L('u_zenith'), ...light.zenith);
      g.uniform3f(L('u_horizon'), ...light.horizon);
      g.uniform3f(L('u_soil'), ...light.soil);
      return L;
    };
    this.target(acc.tex, view.w, view.h);
    g.clearColor(0, 0, 0, 0);
    g.clear(g.COLOR_BUFFER_BIT);
    // in bands of about a megapixel: Windows resets a graphics card that's busy for 2 s
    const bands = Math.max(1, Math.ceil((view.w * view.h) / 1.1e6));
    // (a few samples queued at once, so the card never waits for the page)
    const queued: Promise<void>[] = [];
    let halt = false;
    for (let s = 0; s < samples && !halt; s++) {
      const L = bind();
      g.uniform2ui(L('u_seed'), s, this.frame);
      g.enable(g.BLEND);
      g.blendFunc(g.ONE, g.ONE);
      g.enable(g.SCISSOR_TEST);
      for (let b = 0; b < bands; b++) {
        const y0 = Math.floor((view.h * b) / bands), y1 = Math.floor((view.h * (b + 1)) / bands);
        g.scissor(0, y0, view.w, y1 - y0);
        g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
        g.flush();
      }
      g.disable(g.SCISSOR_TEST);
      g.disable(g.BLEND);
      queued.push(this.done());
      if (queued.length >= 3) await queued.shift();
      halt = !step(Math.max(0, s + 1 - queued.length));
    }
    await Promise.all(queued);
    if (halt) return null;

    this.baseState();
    this.target(acc.out, view.w, view.h);
    const L = this.use('finish', FINISH_FS);
    this.tex(L('u_acc'), 0, g.TEXTURE_2D, acc.tex);
    g.uniform1f(L('u_n'), samples);
    g.uniform1f(L('u_exposure'), light.exposure);
    g.uniform1f(L('u_clean'), 0.9 / Math.sqrt(samples));
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    this.release();
    return acc.out;
  }

  // ---------- the scene ----------

  private prepare(scene: TraceScene, box: [number, number]) {
    const g = this.g;
    const { slots } = scene;
    const a = slots[0].src as CartSource;
    if (!this.noise) {
      this.noise = this.grid(g.RGBA8, NOISE, NOISE, Math.log2(NOISE) + 1);
      for (const w of [g.TEXTURE_WRAP_S, g.TEXTURE_WRAP_T, g.TEXTURE_WRAP_R]) g.texParameteri(g.TEXTURE_3D, w, g.REPEAT);
      const L = this.use('noise', NOISE_FS);
      this.layers(this.noise, NOISE, NOISE, (z) => g.uniform1f(L('u_z'), z + 0.5));
      g.bindTexture(g.TEXTURE_3D, this.noise);
      g.generateMipmap(g.TEXTURE_3D);
      g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
    }
    if (this.vol?.n !== a.n || this.vol.nz !== a.nz) {
      if (this.vol) for (const t of [this.vol.tex, this.vol.bound]) g.deleteTexture(t);
      this.vol = {
        tex: this.grid(g.RG8, a.n, a.nz),
        bound: this.grid(g.R8, Math.ceil(a.n / BLOCK[0]), Math.ceil(a.nz / BLOCK[2])),
        n: a.n,
        nz: a.nz,
      };
    }
    const vol = this.vol;

    // only the scans in use stay on the card
    const inUse = new Set<object>(slots.flatMap((s) => [s.src, ...(s.motion ? [s.motion.field] : [])]));
    for (const [k, t] of this.cached)
      if (!inUse.has(k)) {
        g.deleteTexture(t);
        this.cached.delete(k);
      }
    const up = slots.map((s) => ({ src: s.src as CartSource, cart: this.scan(s.src as CartSource), mot: s.motion, motTex: s.motion ? this.motion(s.motion) : null, dt: s.dtMin }));
    const b = up[1] ?? up[0];
    let L = this.use('bake', BAKE_FS);
    up.concat(b).slice(0, 2).forEach((s, i) => {
      this.tex(L(`u_cart${i}`), i, g.TEXTURE_3D, s.cart);
      this.tex(L(`u_mot${i}`), i + 2, g.TEXTURE_2D, s.motTex);
      g.uniform2f(L(`u_adv${i}`), s.mot?.rKm ?? 1, s.mot ? s.dt : 0);
      g.uniform2f(L(`u_box${i}`), s.src.rKm, s.src.nz * s.src.dz);
    });
    g.uniform2f(L('u_size'), vol.n, vol.n);
    g.uniform1f(L('u_R'), box[0]);
    g.uniform1f(L('u_w'), scene.w);
    g.uniform1i(L('u_two'), up.length > 1 ? 1 : 0);
    this.layers(vol.tex, vol.n, vol.nz, (z) => g.uniform1f(L('u_z'), (z + 0.5) * a.dz));

    L = this.use('bound', BOUND_FS);
    this.tex(L('u_vol'), 0, g.TEXTURE_3D, vol.tex);
    this.layers(vol.bound, Math.ceil(vol.n / BLOCK[0]), Math.ceil(vol.nz / BLOCK[2]), (z) => g.uniform1i(L('u_z'), z));
  }

  private scan(src: CartSource) {
    let t = this.cached.get(src);
    if (!t) {
      const g = this.g;
      const raw = this.grid(g.RG8, src.n, src.nz);
      g.pixelStorei(g.UNPACK_ALIGNMENT, 1);
      const layer = src.n * src.n * 2;
      for (let z = 0; z < src.nz; z++) g.texSubImage3D(g.TEXTURE_3D, 0, 0, 0, z, src.n, src.n, 1, g.RG, g.UNSIGNED_BYTE, src.rgba, z * layer);
      t = this.grid(g.RG8, src.n, src.nz);
      const L = this.use('soften', SOFTEN_FS);
      this.tex(L('u_vol'), 0, g.TEXTURE_3D, raw);
      this.layers(t, src.n, src.nz, (z) => g.uniform1i(L('u_z'), z));
      g.deleteTexture(raw);
      this.cached.set(src, t);
      src.rgba = new Uint8Array(0); // (150 MB, and it's on the card now)
    }
    return t;
  }

  private motion(m: MotionField) {
    let t = this.cached.get(m.field);
    if (!t) {
      const g = this.g;
      t = this.flat(g.RG16F, m.m, m.m);
      g.texSubImage2D(g.TEXTURE_2D, 0, 0, 0, m.m, m.m, g.RG, g.FLOAT, m.field);
      this.cached.set(m.field, t);
    }
    return t;
  }

  // ---------- GL ----------

  /** what MapLibre or another layer may have left on */
  private baseState() {
    const g = this.g;
    for (const c of [g.DEPTH_TEST, g.STENCIL_TEST, g.CULL_FACE, g.SCISSOR_TEST, g.BLEND]) g.disable(c);
    g.depthMask(false);
    g.colorMask(true, true, true, true);
    g.blendEquation(g.FUNC_ADD);
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    g.bindVertexArray(this.vao);
  }

  private release() {
    const g = this.g;
    g.bindVertexArray(null);
    g.bindFramebuffer(g.FRAMEBUFFER, null);
    g.activeTexture(g.TEXTURE0);
  }

  private use(name: string, fs: string) {
    const g = this.g;
    let e = this.progs.get(name);
    if (!e) {
      const p = g.createProgram()!;
      for (const [type, text] of [[g.VERTEX_SHADER, VS], [g.FRAGMENT_SHADER, fs]] as const) {
        const s = g.createShader(type)!;
        g.shaderSource(s, text);
        g.compileShader(s);
        if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw new Error(`${name}: ${g.getShaderInfoLog(s)}`);
        g.attachShader(p, s);
      }
      g.bindAttribLocation(p, 0, 'a_pos');
      g.linkProgram(p);
      if (!g.getProgramParameter(p, g.LINK_STATUS)) throw new Error(`${name}: ${g.getProgramInfoLog(p)}`);
      this.progs.set(name, (e = { p, loc: new Map() }));
    }
    g.useProgram(e.p);
    const { p, loc } = e;
    return (n: string) => {
      if (!loc.has(n)) loc.set(n, g.getUniformLocation(p, n));
      return loc.get(n)!;
    };
  }

  private tex(loc: WebGLUniformLocation | null, unit: number, target: number, t: WebGLTexture | null) {
    const g = this.g;
    g.activeTexture(g.TEXTURE0 + unit);
    g.bindTexture(target, t);
    g.uniform1i(loc, unit);
  }

  private flat(format: number, w: number, h: number) {
    const g = this.g;
    const t = g.createTexture()!;
    g.activeTexture(g.TEXTURE0 + 7);
    g.bindTexture(g.TEXTURE_2D, t);
    g.texStorage2D(g.TEXTURE_2D, 1, format, w, h);
    const f = format === g.RGBA32F ? g.NEAREST : g.LINEAR;
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, f);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, f);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    return t;
  }

  private grid(format: number, n: number, nz: number, levels = 1) {
    const g = this.g;
    const t = g.createTexture()!;
    g.activeTexture(g.TEXTURE0 + 7);
    g.bindTexture(g.TEXTURE_3D, t);
    g.texStorage3D(g.TEXTURE_3D, levels, format, n, n, nz);
    g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MIN_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MAG_FILTER, g.LINEAR);
    for (const w of [g.TEXTURE_WRAP_S, g.TEXTURE_WRAP_T, g.TEXTURE_WRAP_R]) g.texParameteri(g.TEXTURE_3D, w, g.CLAMP_TO_EDGE);
    return t;
  }

  private target(t: WebGLTexture, w: number, h: number) {
    const g = this.g;
    g.bindFramebuffer(g.FRAMEBUFFER, this.fb);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, t, 0);
    g.drawBuffers([g.COLOR_ATTACHMENT0]);
    g.viewport(0, 0, w, h);
  }

  /** draw every layer of a grid */
  private layers(t: WebGLTexture, n: number, nz: number, set: (z: number) => void) {
    const g = this.g;
    g.bindFramebuffer(g.FRAMEBUFFER, this.fb);
    g.viewport(0, 0, n, n);
    for (let z = 0; z < nz; z++) {
      g.framebufferTextureLayer(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, t, 0, z);
      if (!z) g.drawBuffers([g.COLOR_ATTACHMENT0]);
      set(z);
      g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    }
  }

  /** wait for the GPU to catch up, leaving the page responsive */
  private async done(): Promise<void> {
    const g = this.g;
    const f = g.fenceSync(g.SYNC_GPU_COMMANDS_COMPLETE, 0);
    g.flush();
    do {
      await sleep(1);
      if (g.isContextLost()) throw new Error('The graphics card reset');
    } while (f && g.clientWaitSync(f, 0, 0) === g.TIMEOUT_EXPIRED);
    g.deleteSync(f);
  }
}

/**
 * The light of a moment: where the sun really is, reddened by the air it crosses, and the
 * sky around it. Once it's down, a dim moon from the southwest.
 */
function lighting(time: number, lat: number, lon: number) {
  const [az, el] = sunPosition(time, lat, lon);
  const ramp = (x: number, a: number, b: number) => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const up = el > -1;
  // (both fade out before one hands over to the other)
  const day = up ? ramp(el, -1, 7) : 0;
  const moon = up ? 0 : ramp(-el, 1, 7);
  const [a, e] = up ? [az, Math.max(el, 2.5)] : [225, 42];
  const dir: [number, number, number] = [Math.sin(a * DEG) * Math.cos(e * DEG), Math.cos(a * DEG) * Math.cos(e * DEG), Math.sin(e * DEG)];
  // how much air the light comes through; what's left of red, green and blue
  const h = Math.max(el, 0);
  const air = Math.min(14, 1 / (Math.sin(h * DEG) + 0.15 * Math.pow(h + 3.885, -1.253)));
  const S = 3.9;
  const sun = [0.035, 0.075, 0.165].map((k, i) => S * (day * Math.exp(-k * air) + moon * [0.05, 0.062, 0.085][i])) as [number, number, number];
  const lit = 0.06 + 0.94 * ramp(el, -6, 14);
  const dusk = ramp(el, -7, 0) * (1 - ramp(el, 4, 16));
  // (all of the sky together lights a cloud top about a fifth as much as a high sun)
  const zenith = [0.07, 0.125, 0.25].map((v) => v * lit) as [number, number, number];
  const horizon = [0.21 + 0.24 * dusk, 0.245 + 0.03 * dusk, 0.3 - 0.1 * dusk].map((v) => v * lit) as [number, number, number];
  const down = (dir[2] * (sun[0] + sun[1] + sun[2])) / 3 / Math.PI;
  const soil = [0.12, 0.13, 0.1].map((v, i) => v * (down + zenith[i] + 0.2 * horizon[i])) as [number, number, number];
  // a camera opens up as the light goes, though not all the way
  const level = (sun[0] * 0.3 + sun[1] * 0.6 + sun[2] * 0.1) / S + 0.25 * lit;
  return { dir, sun, zenith, horizon, soil, day, exposure: Math.pow(Math.max(level, 0.04), -0.5) };
}
