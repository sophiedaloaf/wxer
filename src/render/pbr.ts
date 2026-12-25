// Physically based shading for the traffic models (aircraft and trains).
//
// Cook–Torrance: GGX distribution, Smith–Schlick visibility and Schlick's Fresnel for the
// sun; image-based light from the same analytic sky the cloud layer paints (GLSL_SKY),
// so a glass tower mirrors the sky that's on screen, blue at noon and orange at dusk.
// Rough surfaces see a blurred sky (its irradiance), smooth ones the sky itself. Below
// the horizon the environment is the ground. At night the sun goes and a dim moonlight
// and the city's sodium glow from below take over; emissive surfaces (lit windows) add
// on top. Everything is in linear light and tone mapped at the end, matched to the
// satellite map's brightness.
//
// Frame: x east, y north, z up. `s` points toward the sun, `v` toward the camera.

import { GLSL_SKY } from './CloudLayer.ts';

export const GLSL_PBR = `
${GLSL_SKY}
const float PBR_PI = 3.14159265;
/** share of the sun reaching the point being shaded (shadows); set before pbrShade */
float pbrSunVis = 1.0;

struct Material {
  vec3 albedo;
  float rough;   // perceptual roughness
  float metal;
  vec3 f0;       // dielectric reflectance at normal incidence (0.04 for most; coated glass more)
  vec3 emit;     // linear radiance added on top
  float ao;
};

vec3 toLinear(vec3 c) { return pow(max(c, 0.0), vec3(2.2)); }

/** the environment in direction r: the sky above the horizon, the ground below */
vec3 pbrEnv(vec3 r, vec3 s) {
  float day = smoothstep(-0.12, 0.08, s.z);
  vec3 sky = toLinear(skyColor(normalize(vec3(r.xy, max(r.z, 0.0)) + vec3(0.0, 0.0, 1e-4)), s, false));
  // the ground seen in a reflection: the city lit by the sun and sky (~15 % albedo)
  vec3 ground = mix(vec3(0.004, 0.0045, 0.006), vec3(0.13, 0.125, 0.11) * (0.35 + 0.65 * smoothstep(0.0, 0.5, s.z)), day);
  return mix(ground, sky, smoothstep(-0.06, 0.02, r.z));
}

/** sunlight arriving (linear): warm and weak low down, gone below the horizon */
vec3 pbrSun(vec3 s) {
  float up = smoothstep(-0.03, 0.08, s.z);
  vec3 c = mix(vec3(1.0, 0.42, 0.16), vec3(1.0, 0.95, 0.88), smoothstep(0.02, 0.4, s.z));
  return c * up * mix(1.4, 3.4, smoothstep(0.0, 0.5, s.z));
}

/** the sun's light off a surface, with nothing in its way */
vec3 pbrSunlit(Material m, vec3 n, vec3 v, vec3 s) {
  float day = smoothstep(-0.12, 0.06, s.z);
  vec3 F0 = mix(m.f0, m.albedo, m.metal);
  vec3 diffC = m.albedo * (1.0 - m.metal);
  float NoV = max(dot(n, v), 1e-3);
  float a = max(m.rough * m.rough, 0.003);
  float a2 = a * a;

  vec3 col = vec3(0.0);
  float NoL = dot(n, s);
  if (NoL > 0.0 && day > 0.0) {
    vec3 h = normalize(v + s);
    float NoH = max(dot(n, h), 0.0), VoH = max(dot(v, h), 0.0);
    float dd = NoH * NoH * (a2 - 1.0) + 1.0;
    float D = a2 / (PBR_PI * dd * dd);
    float k = (m.rough + 1.0) * (m.rough + 1.0) / 8.0;
    float G = (NoV / (NoV * (1.0 - k) + k)) * (NoL / (NoL * (1.0 - k) + k));
    vec3 F = F0 + (1.0 - F0) * pow(1.0 - VoH, 5.0);
    // (the sun is a disc, not a point: cap the peak so mirror glints don't turn to fireflies)
    vec3 spec = min(D * G / max(4.0 * NoV * NoL, 1e-4), 60.0) * F;
    col += ((1.0 - F) * diffC / PBR_PI + spec) * pbrSun(s) * NoL;
  }
  return col;
}

/** light arriving from all round an open spot, on a surface facing n */
vec3 pbrIrr(vec3 n, vec3 s) {
  float day = smoothstep(-0.12, 0.06, s.z);

  // sky light: a surface sees the share (1 + n.z) / 2 of the sky dome, the rest is ground.
  // The sky part is the dome's average radiance around the normal (sampled halfway between
  // the normal and the zenith), not the bright horizon itself: a clear sky gives a sunlit
  // wall several times the light of one in shade.
  vec3 skyAvg = pbrEnv(normalize(n + vec3(0.0, 0.0, 1.0) + vec3(0.0, 0.0, 1e-3)), s);
  // (the sky's light is much less blue than the zenith: haze, the sunlit air near the sun)
  skyAvg = mix(vec3(dot(skyAvg, vec3(0.2126, 0.7152, 0.0722))), skyAvg, 0.4) * 1.35;
  vec3 grd = pbrEnv(vec3(0.0, 0.0, -1.0), s);
  vec3 irr = mix(grd, skyAvg, 0.5 + 0.5 * n.z);
  // night: moonlight from above and the city's glow from below
  irr += (vec3(0.010, 0.012, 0.018) * (0.6 + 0.4 * n.z) + vec3(0.020, 0.013, 0.006) * (0.6 - 0.4 * n.z)) * (1.0 - day);
  return irr;
}

/** all the light but the sun's: irr arriving on the surface, env seen mirrored in it */
vec3 pbrAround(Material m, vec3 n, vec3 v, vec3 irr, vec3 env) {
  vec3 F0 = mix(m.f0, m.albedo, m.metal);
  vec3 diffC = m.albedo * (1.0 - m.metal);
  float NoV = max(dot(n, v), 1e-3);

  // reflection of the environment: sharp when smooth, toward the irradiance when rough
  vec3 envR = mix(env, irr, smoothstep(0.1, 0.75, m.rough));
  // (a blurred reflection takes in haze and the bright sky round the sun: paler than the
  // sky in any one direction)
  envR = mix(envR, vec3(dot(envR, vec3(0.2126, 0.7152, 0.0722))), smoothstep(0.1, 0.6, m.rough) * 0.6);
  // (the grazing-angle rise in reflection is a smooth surface's: on a rough one the
  // microfacets shadow and mask each other and it all but goes, else matt walls seen
  // edge-on, as in a tilted city view, wash out with a sky-coloured sheen)
  float rs = (1.0 - m.rough) * (1.0 - m.rough);
  vec3 Fe = F0 + (max(vec3(1.0 - m.rough), F0) - F0) * pow(1.0 - NoV, 5.0) * rs;
  return (diffC * (1.0 - Fe) * irr + Fe * envR) * m.ao;
}

vec3 pbrShade(Material m, vec3 n, vec3 v, vec3 s) {
  return pbrSunlit(m, n, v, s) * pbrSunVis + pbrAround(m, n, v, pbrIrr(n, s), pbrEnv(reflect(-v, n), s)) + m.emit;
}

/** linear → display, matched to the satellite map (its imagery tops out at ~72 %) */
vec3 pbrDisplay(vec3 c) {
  c = 1.0 - exp(-c * 1.35);
  return pow(c, vec3(1.0 / 2.2));
}
/** the light a surface must send for a sheet drawn over it (radar, warnings: colour, cover) to show as on a flat map: mixed with the picture, not added to it. scene: what it sends without one */
vec3 pbrSheet(vec4 sheet, vec3 scene) {
  if (sheet.a <= 0.0) return vec3(0.0);
  vec3 want = mix(pbrDisplay(scene), min(sheet.rgb, 1.0), sheet.a);
  return max(-log(1.0 - min(pow(want, vec3(2.2)), 0.97)) / 1.35 - scene * (1.0 - sheet.a), 0.0);
}
`;
