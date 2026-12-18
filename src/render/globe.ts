// Globe support for the custom layers.
//
// The map is a globe when zoomed out and blends into the flat (Web Mercator) map as you
// zoom in (see GLOBE_PROJECTION). During the globe phase MapLibre hands custom layers
// two matrices: mainMatrix projects a unit-sphere planet to the screen, fallbackMatrix
// projects the flat map, and projectionTransition (the "globeness", 0…1) says how far
// the rendered map has blended from flat to globe. A layer places a point at
// mix(flat position, sphere position, globeness), as MapLibre's own layers do.

import type { CustomRenderMethodInput } from 'maplibre-gl';

/** Globe at national zooms, flat by zoom 6.5: the close-up 3D work stays on the flat map. */
export const GLOBE_PROJECTION = {
  type: ['interpolate', ['linear'], ['zoom'], 5, 'vertical-perspective', 6.5, 'mercator'],
} as const;

export interface GlobeView {
  /** flat map: mercator (0…1, z in mercator units) → clip */
  flat: ArrayLike<number>;
  /** unit sphere → clip (only meaningful when t > 0) */
  sphere: ArrayLike<number>;
  /** globeness: 0 flat … 1 globe */
  t: number;
  /** camera position in unit-sphere space (only when t > 0) */
  eye: [number, number, number];
}

export function globeView(args: CustomRenderMethodInput): GlobeView {
  const d = args.defaultProjectionData;
  const isGlobe = /globe/i.test(args.shaderData?.variantName ?? '') && d.fallbackMatrix !== d.mainMatrix;
  const t = isGlobe ? Math.max(0, Math.min(1, d.projectionTransition ?? 0)) : 0;
  // (in globe mode mainMatrix is the sphere's even when the globeness is 0: the flat
  // map's matrix is then the fallback)
  const flat = (isGlobe ? d.fallbackMatrix : d.mainMatrix) as ArrayLike<number>;
  let eye: [number, number, number] = [0, 0, 0];
  if (t > 0) {
    const inv = invert(d.mainMatrix as ArrayLike<number>);
    if (inv && Math.abs(inv[11]) > 1e-12) eye = [inv[8] / inv[11], inv[9] / inv[11], inv[10] / inv[11]];
  }
  return { flat, sphere: d.mainMatrix as ArrayLike<number>, t, eye };
}

/**
 * GLSL: mercator (0…1) + height (m) → point on the unit sphere scaled by height, in
 * MapLibre's planet frame (the same formula its own globe shaders use).
 */
export const GLSL_SPHERE = `
vec3 mercToSphere(vec2 m, float hMeters) {
  float sx = m.x * 6.283185307 + 3.141592654;
  float t = exp(3.141592654 - m.y * 6.283185307);
  float d = t * t + 1.0;
  float sy = (t * t - 1.0) / d, cy = 2.0 * t / d;
  return vec3(sin(sx) * cy, sy, cos(sx) * cy) * (1.0 + hMeters / 6371008.8);
}`;

/**
 * GLSL: the sea-level point under a pixel and the direction toward the eye there.
 * Needs uniforms u_invP (flat: clip → local km), u_invS (globe: clip → unit sphere),
 * u_gmode (1 on the globe), u_geoK (local frame origin mercator x, y; mercator per km).
 */
export const GLSL_SEA = `
// The sea-level point under a pixel, in the local km frame (x east, y north, z up),
// and the direction toward the eye there. Flat map: the ray meets the plane z = 0.
// Globe: the ray meets the unit-sphere planet; the hit is turned into the local frame
// through its lon/lat, and the eye direction into east/north/up at the hit.
uniform mat4 u_invP;     // flat: clip → local km
uniform mat4 u_invS;     // globe: clip → unit-sphere planet
uniform int u_gmode;     // 1 on the globe
uniform vec3 u_geoK;     // origin mercator x, y; mercator units per km
bool seaPoint(vec2 ndc, out vec3 P, out vec3 V) {
  if (u_gmode == 0) {
    vec4 n4 = u_invP * vec4(ndc, -1.0, 1.0);
    vec4 f4 = u_invP * vec4(ndc, 1.0, 1.0);
    vec3 ro = n4.xyz / n4.w;
    vec3 rd = normalize((f4.xyz * n4.w - n4.xyz * f4.w) * sign(n4.w));
    bool hit = rd.z < -1e-5;
    P = ro + rd * (hit ? -ro.z / rd.z : 1e7);
    V = -rd;
    return hit;
  }
  vec4 n4 = u_invS * vec4(ndc, -1.0, 1.0);
  vec4 f4 = u_invS * vec4(ndc, 1.0, 1.0);
  vec3 ro = n4.xyz / n4.w;
  vec3 rd = normalize(f4.xyz / f4.w - ro);
  float b = dot(ro, rd), c = dot(ro, ro) - 1.0, h = b * b - c;
  bool hit = h >= 0.0 && -b - sqrt(max(h, 0.0)) > 0.0;
  vec3 S = normalize(ro + rd * (-b - sqrt(max(h, 0.0))));
  float lon = atan(S.x, S.z);                // radians, as MapLibre's sphere: x = sin(lon)·cos(lat)
  float lat = asin(clamp(S.y, -0.9999, 0.9999));
  float mx = lon / 6.283185307 + 0.5;
  float my = 0.5 - log(tan(0.785398163 + lat * 0.5)) / 6.283185307;
  float dx = mx - u_geoK.x;
  dx -= floor(dx + 0.5);                      // across the antimeridian
  P = vec3(dx / u_geoK.z, (u_geoK.y - my) / u_geoK.z, 0.0);
  vec3 east = normalize(vec3(S.z, 0.0, -S.x) + vec3(1e-6, 0.0, 0.0));
  vec3 north = cross(S, east);
  V = vec3(dot(-rd, east), dot(-rd, north), dot(-rd, S));
  return hit;
}`;


export function mul(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const o = new Float64Array(16);
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 4; j++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + j] * b[i * 4 + k];
      o[i * 4 + j] = s;
    }
  return o;
}

export function invert(m: ArrayLike<number>): Float64Array | null {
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
