// The water itself: one simulation for every kind, in every basemap. Nothing is measured:
// what a stretch of water looks like follows from what it is, how wide it is and how far
// off the shore is (field.worker.ts).
//
//  - The sea: swell from far off with wind waves on it, breaking near open shores.
//  - Lakes: waves as long as the water's width lets the wind raise; a pond only ripples.
//  - Rivers: ripples and boils carried along by the current, the way the river runs.
//  - Pools: clear, blue and all but still.
//
// All of it is made of the same waves, fixed in length and direction and each moving at its
// own deep-water speed; the kind and the place only say how high each stands, so nothing
// tears where one kind meets another. Waves too short for a pixel become roughness, which
// widens the sun's glitter as they do.

import { FAR_SHORE } from './kinds.ts';

export const WAVES = 24;
const LONGEST = 74, SHORTEST = 0.42;
/** where the wind blows to: a little north of east */
const WIND = 0.42;

/** each wave: k east, k north, k (rad/m) and speed (rad/s) */
export const SET: [number, number, number, number][] = Array.from({ length: WAVES }, (_, i) => {
  const f = i / (WAVES - 1), L = LONGEST * (SHORTEST / LONGEST) ** f * (1 + 0.09 * Math.sin(i * 5.3));
  // (long ones run nearly together, short ones every way)
  const a = WIND + (0.3 + 0.95 * f) * Math.sin(i * 2.399 + 0.6), k = (2 * Math.PI) / L;
  return [Math.cos(a) * k, Math.sin(a) * k, k, Math.sqrt(9.81 * k)];
});

/** what it mirrors, and how much */
export const GLSL_WATER_MIRROR = `
struct Water {
  vec3 n;
  float a2;      // mean-square slope of what's too small to draw
  vec3 body;     // the colour of the water itself
  float foam;
  float shore;   // m
};
float waterF(Water w, vec3 v) {
  float F = 0.02 + 0.98 * pow(1.0 - max(dot(w.n, v), 0.0), 5.0);
  // (rough below a pixel, it mirrors less at a slant than a still surface)
  return F * mix(1.0, 0.55, smoothstep(0.004, 0.045, w.a2)) * (1.0 - w.foam);
}
vec3 waterR(vec3 n, float a2, vec3 v) {
  vec3 r = reflect(-v, n);
  r.z = abs(r.z) + sqrt(a2) * 0.6;
  return normalize(r);
}`;

/** needs GLSL_PBR */
export const GLSL_WATER = `${GLSL_WATER_MIRROR}
uniform highp sampler2D u_wField;
uniform sampler2D u_wMix;  // sea, lake, river there
uniform vec4 u_wBox;     // the field: its south-west corner (m), 1 ÷ its side, how much of it is there yet
uniform vec4 u_wWave[${WAVES}]; // k east, north; phase now; k
uniform vec4 u_wNow;     // time (s) · how tropical · waves drawn · 1: seen from so far that the photograph's colour counts

uint wPcg(uint v) {
  uint s = v * 747796405u + 2891336453u;
  uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
float wHash(ivec2 i) { return float(wPcg(uint(i.x) + wPcg(uint(i.y)))) * (1.0 / 4294967296.0); }
/** smooth noise 0…1, and its slope */
vec3 wNoise(vec2 p) {
  vec2 i = floor(p), f = p - i, u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0), du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  ivec2 c = ivec2(i);
  float a = wHash(c), b = wHash(c + ivec2(1, 0)), d = wHash(c + ivec2(0, 1)), e = wHash(c + ivec2(1, 1));
  float k = a - b - d + e;
  return vec3(a + (b - a) * u.x + (d - a) * u.y + k * u.x * u.y, du * vec2(b - a + k * u.y, d - a + k * u.x));
}
/** the same, gone to its mean where it would be finer than a pixel (fp ÷ its size) */
float wSoft(vec2 p, float px) { return px > 0.6 ? 0.5 : mix(wNoise(p).x, 0.5, smoothstep(0.2, 0.6, px)); }
vec2 wRipple(vec2 p, float fp) {
  vec2 g = vec2(0.0);
  float L = 6.5;
  for (int i = 0; i < 4; i++) {
    float keep = smoothstep(1.5, 4.0, L / fp);
    if (keep <= 0.0) break;
    g += keep * wNoise(p / L + float(i) * 13.7).yz;
    p = mat2(0.8, 0.6, -0.6, 0.8) * p;
    L *= 0.46;
  }
  return g;
}

/** the water at p (m east, north of the waves' origin); fp: metres a pixel spans */
Water waterAt(vec2 p, float kind, float fp) {
  float t = u_wNow.x;
  vec2 uv = (p - u_wBox.xy) * u_wBox.z, in2 = min(uv, 1.0 - uv);
  float have = u_wBox.w * smoothstep(0.0, 0.06, min(in2.x, in2.y));
  vec4 f = have > 0.0 ? texture(u_wField, vec2(uv.x, 1.0 - uv.y)) : vec4(0.0);
  float pool = step(2.5, kind);
  vec4 is = vec4(1.0 - step(0.5, kind), step(0.5, kind) * step(kind, 1.5), step(1.5, kind) * step(kind, 2.5), 1.0);
  if (have > 0.0 && pool < 0.5) { vec4 b = texture(u_wMix, vec2(uv.x, 1.0 - uv.y)); is = mix(is, b / max(b.x + b.y + b.z, 0.01), have * step(0.5, b.a)); }
  float sea = is.x * (1.0 - pool), lake = is.y * (1.0 - pool), river = is.z * (1.0 - pool);
  float d = mix(700.0, f.r * f.r * ${FAR_SHORE.toFixed(1)}, have), open = mix(sea + 0.7 * lake + 0.15 * river, f.a, have);
  vec2 flow = have * (f.gb * 255.0 - 127.0) / 126.0 * river;

  // patches where the wind touches down, drifting with it
  vec2 wind = vec2(${Math.cos(WIND).toFixed(4)}, ${Math.sin(WIND).toFixed(4)});
  vec2 q = mat2(0.82, 0.57, -0.57, 0.82) * p;
  float gust = 0.4 * wSoft(p / 900.0 - wind * t * 0.004, fp / 900.0) + 0.35 * wSoft(q / 210.0 - wind * t * 0.014 + 7.1, fp / 210.0) + 0.25 * wSoft(p / 58.0 - wind * t * 0.045 + 3.7, fp / 58.0);
  // (from far up they'd be all there is to see: fainter)
  gust = clamp((gust - 0.5) * mix(2.2, 0.7, smoothstep(4.0, 40.0, fp)) + 0.5, 0.0, 1.0);

  // how long the longest waves are here, and how steep they all get
  float longest = sea * mix(5.0, 70.0, open * smoothstep(0.0, 500.0, d + 120.0)) + lake * min(0.46 * sqrt(d) + 0.9, 22.0) + river * min(0.22 * sqrt(d) + 0.8, 4.0) + pool * 0.8;
  float steep = 0.056 * (sea * mix(0.75, 1.0, open) + lake * mix(0.4, 0.85, smoothstep(5.0, 500.0, d)) + river * 0.6 + pool * 0.3);

  vec2 g = vec2(0.0), at = p;
  float lost = 0.0, top = 0.0;
  for (int i = 0; i < ${WAVES}; i++) {
    vec4 w = u_wWave[i];
    float L = 6.2831853 / w.w, on = steep * exp(-0.9 * (L / longest) * (L / longest));
    if (on < 0.0004) continue;
    on *= mix(1.0, mix(0.45, 1.5, gust), smoothstep(16.0, 3.0, L));
    float keep = float(i) < u_wNow.z ? smoothstep(2.5, 6.5, L / fp) : 0.0;
    lost += (1.0 - keep) * on * on * 0.55;
    if (keep <= 0.0) continue;
    float x = dot(w.xy, at) - w.z, e = exp(sin(x) - 1.0), s = cos(x) * e * 1.65;
    vec2 dir = w.xy / w.w;
    g += dir * s * on * keep;
    top += (e - 0.37) * on * keep;
    // (each carries the next ones with it: they bunch on its crests, as real ones do)
    at -= dir * s * keep * min(on / 0.056, 1.0) * 0.22 / w.w;
  }

  float speed = length(flow);
  if (speed > 0.01) {
    // the current: ripples carried along for a while, faded over into others setting out
    const float T = 7.0;
    float a = fract(t / T), b = fract(t / T + 0.5), k = abs(1.0 - 2.0 * a);
    vec2 go = flow * 2.2 * T;
    vec2 r = mix(wRipple(p - go * (a - 0.5), fp), wRipple(p + 53.0 - go * (b - 0.5), fp), k) / sqrt(k * k + (1.0 - k) * (1.0 - k));
    // boils: smooth patches and wrinkled ones, going down with it
    const float T2 = 40.0;
    float a2 = fract(t / T2), b2 = fract(t / T2 + 0.5), k2 = abs(1.0 - 2.0 * a2);
    vec2 go2 = flow * 2.2 * T2;
    float boil = mix(wSoft((p - go2 * (a2 - 0.5)) / 19.0, fp / 19.0), wSoft((p - go2 * (b2 - 0.5)) / 19.0 + 9.0, fp / 19.0), k2);
    float much = smoothstep(0.0, 0.6, speed) * mix(0.4, 1.5, smoothstep(0.3, 0.7, boil));
    g += r * 0.1 * much;
    lost += 0.0035 * much * smoothstep(0.3, 6.0, fp);
    gust = mix(gust, boil, 0.5);
  }

  Water w;
  w.n = normalize(vec3(-g, 1.0));
  w.a2 = 0.0012 + lost;
  w.shore = d;

  // breakers rolling in on open shores, and the wash running up them
  w.foam = 0.0;
  float beach = (sea + lake * 0.25) * smoothstep(0.55, 0.97, open) * have;
  if (beach > 0.0 && d < 110.0) {
    float wob = wSoft(p / 55.0, fp / 55.0), fine = 0.6 * wSoft(p / 6.5 + vec2(t * 0.05), fp / 6.5) + 0.4 * wSoft(q / 1.9 - vec2(t * 0.09), fp / 1.9);
    float roll = pow(0.5 + 0.5 * sin(6.2831853 * (d / 24.0 + t * 0.085 + wob * 1.7)), 5.0);
    float lines = smoothstep(0.62, 0.95, roll * 0.75 + fine * 0.55) * smoothstep(0.3, 0.6, wSoft(q / 85.0 + 21.0 + t * 0.01, fp / 85.0)) * (1.0 - smoothstep(35.0, 95.0, d + 50.0 * wob));
    float wash = 1.0 - smoothstep(0.0, 9.0, d - 3.0 - 3.0 * sin(t * 0.45 + wob * 9.0) - 4.0 * fine);
    w.foam = beach * max(mix(lines, 0.14 * (1.0 - smoothstep(20.0, 80.0, d)), smoothstep(5.0, 14.0, fp)), wash * mix(0.3, 0.7, sea));
  }
  // white horses, few
  if (fp < 6.0) w.foam = max(w.foam, sea * open * smoothstep(0.115, 0.17, top * (0.6 + 0.8 * gust)) * wSoft(p / 1.3 + t * 0.2, fp / 1.3) * (1.0 - smoothstep(3.0, 6.0, fp)));

  // its colour: deep or shallow, clear or muddy
  float tr = u_wNow.y, murk = 0.4 * wSoft(q / 2600.0 + 5.0, fp / 2600.0) + 0.6 * wSoft(p / 420.0 + 2.0, fp / 420.0);
  vec3 cSea = mix(mix(vec3(0.035, 0.092, 0.085), vec3(0.045, 0.27, 0.27), tr), mix(vec3(0.008, 0.032, 0.052), vec3(0.004, 0.042, 0.085), tr), 1.0 - exp(-d / mix(130.0, 420.0, tr)));
  cSea = mix(mix(vec3(0.022, 0.04, 0.036), cSea, 0.35), cSea, open);
  vec3 cLake = mix(vec3(0.026, 0.04, 0.018), mix(vec3(0.03, 0.062, 0.05), vec3(0.008, 0.034, 0.05), 1.0 - exp(-d / 160.0)), smoothstep(0.02, 0.3, open));
  vec3 cRiver = mix(vec3(0.036, 0.05, 0.03), vec3(0.1, 0.092, 0.06), smoothstep(0.03, 0.25, open));
  w.body = (sea * cSea + lake * cLake + river * cRiver + pool * vec3(0.07, 0.36, 0.42)) * mix(1.0, mix(0.8, 1.25, murk), 1.0 - 0.8 * smoothstep(15.0, 120.0, fp));
  return w;
}

/** the sun on the waves, and in the water */
vec3 waterSun(Water w, vec3 v, vec3 s) {
  if (s.z <= -0.03) return vec3(0.0);
  vec3 h = normalize(s + v);
  float nh = max(dot(w.n, h), 1e-3), c2 = nh * nh, a2 = w.a2 + 0.0012;
  float D = exp(-(1.0 - c2) / (c2 * a2)) / (PBR_PI * a2 * c2 * c2), F = 0.02 + 0.98 * pow(1.0 - max(dot(h, v), 0.0), 5.0);
  float gl = F * D / (4.0 * max(dot(w.n, v), 0.08)) * (1.0 - w.foam);
  // (a sheen where the waves are too small to see, sparks where they aren't; softer still from far out)
  gl *= mix(1.0, 0.3, smoothstep(0.004, 0.035, w.a2)) * mix(1.0, 0.25, u_wNow.w);
  gl = 0.8 * gl / (1.0 + 2.0 * gl);
  return pbrSun(s) * (gl + max(s.z, 0.0) / PBR_PI * mix(w.body, vec3(0.75), w.foam));
}
vec3 waterAlb(Water w) { return mix(w.body, vec3(0.75), w.foam); }`;
