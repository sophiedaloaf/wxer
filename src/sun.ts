// Where the sun is, relative to the Earth, at a given moment.
//
// The subsolar point (where the sun is straight overhead) follows from the sun's
// declination (season) and the Earth's rotation (Greenwich sidereal time), the same
// low-precision almanac as sunPosition() in level2/prep.ts (about 0.01° over 1950–2050:
// far finer than a pixel of the terminator). Works for any time, so archive views get
// the Earth rotated as it was then.

const DEG = Math.PI / 180;

/** Subsolar latitude and longitude (degrees) at time (ms since epoch). */
export function subsolar(time: number): { lat: number; lon: number } {
  const d = time / 86400000 + 2440587.5 - 2451545.0;
  const g = (357.529 + 0.98560028 * d) * DEG;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG;
  const e = (23.439 - 0.00000036 * d) * DEG;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = (((18.697374558 + 24.06570982441908 * d) % 24) + 24) % 24;
  let lon = ra / DEG - gmst * 15;
  lon = ((((lon + 180) % 360) + 360) % 360) - 180;
  return { lat: dec / DEG, lon };
}

/** Unit vector toward the sun in Earth-centred coordinates: x → (0°, 0°), y → (0°, 90°E), z → north pole. */
export function sunEcef(time: number): [number, number, number] {
  const s = subsolar(time);
  const la = s.lat * DEG, lo = s.lon * DEG;
  return [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
}

/** Sun direction in the local east/north/up frame at lat/lon (degrees). */
export function sunLocal(sun: [number, number, number], lat: number, lon: number): [number, number, number] {
  const la = lat * DEG, lo = lon * DEG;
  const up = [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
  const east = [-Math.sin(lo), Math.cos(lo), 0];
  const north = [-Math.sin(la) * Math.cos(lo), -Math.sin(la) * Math.sin(lo), Math.cos(la)];
  const dot = (a: number[]) => a[0] * sun[0] + a[1] * sun[1] + a[2] * sun[2];
  return [dot(east), dot(north), dot(up)];
}

/** GLSL: the same local sun at a lat/lon (radians), given u_sunE (ECEF). */
export const GLSL_SUN = `
vec3 sunAt(vec3 sunE, float la, float lo) {
  vec3 up = vec3(cos(la) * cos(lo), cos(la) * sin(lo), sin(la));
  vec3 east = vec3(-sin(lo), cos(lo), 0.0);
  vec3 north = vec3(-sin(la) * cos(lo), -sin(la) * sin(lo), cos(la));
  return vec3(dot(sunE, east), dot(sunE, north), dot(sunE, up));
}`;
