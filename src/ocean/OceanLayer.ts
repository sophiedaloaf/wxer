// Animated ocean, drawn in screen space.
//
// Where is the water? MapLibre answers that itself: a fill layer ("ocean-key") paints
// the basemap's water polygons in a key colour, and two custom layers capture the
// screen just before it (the base) and just after it. Per pixel, the share of key
// colour between the two captures is the water coverage: the exact coastline MapLibre
// rendered (right tile level, antialiased edges, hidden behind terrain in 3D), with no
// geometry of our own. Open sea and inland water get different keys.
//
// Shading runs in a reduced-resolution pass (the upscaler: its scale adapts to the
// frame rate) on the sea-level plane under each pixel. A full-resolution composite then
// replaces the key colour with the upsampled shading, blended by coverage, so coasts
// stay sharp however low the shading resolution goes.
//
// The sea: a sum of directional waves built from real sea state (Open-Meteo): swell
// (height, direction, period → wavelength gT²/2π), wind sea, and a short-wave tail sized
// to the Cox–Munk slope statistics for the wind. Waves the shading can't resolve are not
// drawn; their slopes become roughness that widens the sun's glint, and so does the
// curvature of the waves that are drawn (specular antialiasing), which keeps the glint
// from sparkling pixel by pixel. Plus Fresnel sky reflection, whitecaps from the wind
// (Monahan's coverage law), gust patches, and lightning reflected in the water.

import type { CustomLayerInterface, CustomRenderMethodInput, Map as MlMap } from 'maplibre-gl';
import * as maplibregl from 'maplibre-gl';
import { sunPosition } from '../level2/prep.ts';
import { GLSL_SUN, sunEcef } from '../sun.ts';
import { GLOBE_MODE_T, GLSL_SEA as SEA, globeView, setMorph } from '../render/globe.ts';
import { flatUnproject } from '../render/flatUnproject.ts';
import { BLOCK, MarineStore, spacingFor, type SeaGrid } from './marine.ts';

/** water kinds that are not open sea (no swell, a fetch-limited chop) */
export const INLAND = ['lake', 'river', 'reservoir', 'pond', 'basin', 'canal', 'stream', 'ditch', 'dock', 'swimming_pool', 'water'];

const QUAD_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

/**
 * Water coverage m and kind (0 sea, 1 inland) from the screen before (B) and after (C)
 * the key fill. The change C − B is solved as a mix of both keys at once (least squares,
 * both shares ≥ 0): an antialiased edge pixel where sea and inland water meet holds
 * some of each. Only the key fill draws between the two captures, so every change is
 * key: none is rejected (a rejected pixel would leave its key colour on screen).
 */
const MASK = `
const vec3 K_SEA = vec3(1.0, 0.0, 1.0);
const vec3 K_IN = vec3(1.0, 0.0, 0.0);
vec2 waterMask(vec3 C, vec3 B) {
  vec3 d = C - B;
  if (dot(d, d) < 1e-5) return vec2(0.0);
  vec3 a = K_SEA - B, b = K_IN - B;
  float aa = max(dot(a, a), 1e-4), bb = max(dot(b, b), 1e-4), ab = dot(a, b);
  float da = dot(d, a), db = dot(d, b);
  float det = aa * bb - ab * ab;
  float x = da / aa, y = 0.0;
  if (det > 1e-4 * aa * bb) {
    x = (da * bb - db * ab) / det;
    y = (db * aa - da * ab) / det;
  }
  if (x < 0.0) { x = 0.0; y = db / bb; }
  if (y < 0.0) { y = 0.0; x = da / aa; }
  x = clamp(x, 0.0, 1.0);
  y = clamp(y, 0.0, 1.0);
  return vec2(clamp(x + y, 0.0, 1.0), y > x ? 1.0 : 0.0);
}`;

/**
 * Value noise on an integer hash (PCG). The old float hash, fract(p·(123.34, 456.21)),
 * repeated every 50 cells and fell apart far from the origin (the product ran out of
 * float precision), so patterns tiled and changed character along hard lines.
 */
const NOISE = `
uint pcg(uint v) {
  uint s = v * 747796405u + 2891336453u;
  uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
float hash(vec2 p) {
  ivec2 i = ivec2(p);
  return float(pcg(uint(i.x) + pcg(uint(i.y)))) * (1.0 / 4294967296.0);
}
float hash3(vec3 p) {
  ivec3 i = ivec3(p);
  return float(pcg(uint(i.x) + pcg(uint(i.y) + pcg(uint(i.z))))) * (1.0 / 4294967296.0);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}
float vnoise3(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  vec3 u = f * f * (3.0 - 2.0 * f);
  float a = mix(mix(hash3(i), hash3(i + vec3(1, 0, 0)), u.x), mix(hash3(i + vec3(0, 1, 0)), hash3(i + vec3(1, 1, 0)), u.x), u.y);
  float b = mix(mix(hash3(i + vec3(0, 0, 1)), hash3(i + vec3(1, 0, 1)), u.x), mix(hash3(i + vec3(0, 1, 1)), hash3(i + vec3(1, 1, 1)), u.x), u.y);
  return mix(a, b, u.z);
}`;


const SHADE_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform float u_time;
uniform vec3 u_sunC;     // toward the sun at the view's centre (local frame)
uniform vec3 u_sunE;     // toward the sun, Earth-centred (the real sun, per pixel)
uniform int u_realSun;   // 1: the sun per pixel from u_sunE (day and night across the view)
vec3 sunL;               // toward the sun here
float dayL;              // 0 night … 1 day here
uniform float u_dayC;
uniform float u_useBase; // how much the colour under the water (satellite imagery) is the body colour
uniform float u_skyK;
uniform float u_sunK;   // glint strength for the basemap   // sky reflection level for the basemap
uniform vec3 u_grade;    // exposure, saturation, lift toward white: fits the sea to the basemap
uniform vec3 u_geo;      // origin mercator x, y; mercator units per km
uniform vec4 u_box;      // lon0, lat0, lon1, lat1 of the data grid's point centres
uniform vec2 u_gridN;
uniform float u_hasData;
uniform sampler2D u_wA;  // swell height, propagation (e, n), period
uniform sampler2D u_wB;  // wind-sea height, wind toward (e, n) m/s, wind-sea period
uniform sampler2D u_base;
uniform sampler2D u_screen;
uniform vec2 u_texel;    // one shading texel in screen uv
uniform vec2 u_px;       // one full-resolution pixel in screen uv
uniform int u_nFlash;
uniform vec4 u_flash[8]; // x, y km, brightness
out vec4 frag;

const float PI = 3.14159265;
const float G = 9.81;
${MASK}
${SEA}
${GLSL_SUN}
${NOISE}
uniform float u_lodK;    // shading texel → the still frame's texel (LOD of the global patterns)
uniform vec4 u_wgeo;     // the view's wave geometry: swell propagation (e, n), wind toward (e, n)
uniform vec3 u_wlen;     // longest wavelength (m), wind-sea wavelength (m), wind speed (m/s)

// fbm whose octaves fade to their mean before they get finer than ~4 shading texels
float fbmLod(vec2 p, float texelsPerUnit) {
  float s = 0.0, a = 0.5, wsum = 0.0, scale = 1.0;
  for (int i = 0; i < 5; i++) {
    float keep = 1.0 - smoothstep(0.12, 0.25, scale / max(texelsPerUnit, 1e-6));
    s += a * (keep * vnoise(p * scale + float(i) * 17.1) + (1.0 - keep) * 0.5);
    wsum += a;
    scale *= 2.03;
    a *= 0.5;
  }
  return s / wsum;
}
vec2 rot(vec2 d, float a) {
  return vec2(d.x * cos(a) - d.y * sin(a), d.x * sin(a) + d.y * cos(a));
}

// fbmLod over the planet (X: the point on the Earth in km, Earth-centred)
float fbm3Lod(vec3 p, float texelsPerUnit) {
  float s = 0.0, a = 0.5, wsum = 0.0, scale = 1.0;
  for (int i = 0; i < 5; i++) {
    float keep = 1.0 - smoothstep(0.12, 0.25, scale / max(texelsPerUnit, 1e-6));
    s += a * (keep * vnoise3(p * scale + float(i) * 17.1) + (1.0 - keep) * 0.5);
    wsum += a;
    scale *= 2.03;
    a *= 0.5;
  }
  return s / wsum;
}

// Wind roughness at every scale, from mesoscale gust fields 100+ km across down to
// sub-km cat's paws: the mottling that sun-glint satellite imagery shows, and the only
// texture a sea has once its waves are far below a pixel. Each octave fades in once it
// spans a few texels (finer would shimmer as the view moves); octaves are rotated
// against one another so value noise's lattice doesn't show. Fixed to the planet (X,
// Earth-centred km), not to the view: turning the globe moves it with the map.
// Returns ~0…1 around 0.5.
float farRough(vec3 X, float kmPerTexel) {
  const mat3 R = mat3(0.0, 0.8, 0.6, -0.8, 0.36, -0.48, -0.6, -0.48, 0.64);
  vec3 q = X;
  float s = 0.0, a = 1.0, wsum = 0.0, period = 160.0;
  for (int i = 0; i < 9; i++) {
    float keep = smoothstep(2.5, 5.0, period / kmPerTexel);
    if (keep > 0.0) s += a * mix(0.5, vnoise3(q / period + float(i) * 5.3), keep);
    else s += a * 0.5;
    wsum += a;
    q = R * q;
    period *= 0.5;
    a *= 0.62;  // a flatter spectrum than fbm's ½: the finer scales still read
  }
  return clamp((s / wsum - 0.5) * 2.4 + 0.5, 0.0, 1.0);
}

// The imagery's colour under the water, smoothed over ~8 pixels and from water pixels
// only (no land colour at the coast). Squared below for the body colour, the
// imagery's JPEG blocks (16 px chroma blocks) would otherwise show as a grid of squares.
vec3 waterBase(vec2 uv, vec3 B0) {
  vec3 acc = B0 * 2.0;
  float wsum = 2.0;
  for (int i = 0; i < 12; i++) {
    float ang = float(i) * 0.5236 + (i >= 6 ? 0.2618 : 0.0);
    vec2 q = uv + vec2(cos(ang), sin(ang)) * u_px * (i < 6 ? 4.0 : 8.0);
    vec3 b = texture(u_base, q).rgb;
    float w = waterMask(texture(u_screen, q).rgb, b).x * (i < 6 ? 1.0 : 0.6);
    acc += b * w;
    wsum += w;
  }
  return acc / wsum;
}

// ---- The sea surface, after afl_ext's "Very fast procedural ocean" (Shadertoy MdXyzX):
// waves shaped exp(sin x − 1) (sharp crests, broad troughs), each one dragging the
// sample point of the next, so they bunch and fold into one another. Here the first
// wave has the real dominant wavelength and direction, later ones get shorter (×1/1.18),
// weaker (×0.8) and turn toward the wind, and every wave moves at its deep-water speed.
float gK0;       // wavenumber of the first wave (rad/m)
int gN;          // waves the shading can resolve
float gRes;      // fractional count of resolvable waves: each fades in over 5 steps
vec2 gSwell, gWind;
float gSplit;    // wavenumber where the swell's direction hands over to the wind's
float gSpread;
const float DRAG = 0.38;

float seaH(vec2 p) {
  // bend the wavefronts a little over a few wavelengths: a set of straight sines
  // otherwise interferes into a lattice that visibly tiles
  vec2 wq = p * gK0 / 18.85;
  p += (vec2(vnoise(wq), vnoise(wq + 19.1)) - 0.5) * (6.0 / gK0);
  float k = gK0, w = 1.0, sum = 0.0, ws = 0.0, it = 0.0;
  for (int i = 0; i < 26; i++) {
    if (i >= gN) break;
    float keep = clamp((gRes - float(i)) / 5.0, 0.0, 1.0);
    vec2 base = k < gSplit ? gSwell : gWind;
    vec2 d = rot(base, gSpread * sin(it) * (k < gSplit ? 0.7 : 1.0));
    float x = dot(d, p) * k + sqrt(G * k) * u_time + it;
    float wv = exp(sin(x) - 1.0);
    p += d * (-wv * cos(x)) * w * keep * DRAG / gK0;
    sum += wv * w * keep;
    ws += w * keep;
    w *= 0.8;
    k *= 1.18;
    it += 1232.399963;
  }
  // normalised by the whole set: waves not drawn count as their mean, so a view that
  // resolves only the longest waves doesn't blow them up to the full height
  const float WT = 4.99;  // Σ 0.8^i, i < 26
  return (sum + (WT - ws) * 0.37) / WT;
}

// a natural sky: blue zenith, pale horizon, a halo and disc around the sun, warm at sunset
vec3 skyCol(vec3 r) {
  float up = clamp(r.z, 0.0, 1.0);
  vec3 s = mix(vec3(0.6, 0.71, 0.84), vec3(0.11, 0.28, 0.6), pow(up, 0.45));
  float low = 1.0 - smoothstep(0.0, 0.35, sunL.z);
  s *= mix(vec3(1.0), vec3(1.05, 0.72, 0.5), low * (1.0 - up));
  float sd = max(dot(r, sunL), 0.0);
  s += mix(vec3(1.0, 0.9, 0.75), vec3(1.0, 0.6, 0.3), low) * (pow(sd, 48.0) * 0.3 + pow(sd, 6.0) * 0.06);
  return s * mix(0.03, 1.0, dayL) * u_skyK;
}

// microfacet reflection of a light (Beckmann distribution, mean-square slope a2)
float glint(vec3 N, vec3 V, vec3 L, float a2) {
  float NdotL = dot(N, L);
  if (NdotL <= 0.0) return 0.0;
  vec3 H = normalize(L + V);
  float NdotH = max(dot(N, H), 1e-4);
  float c2 = NdotH * NdotH;
  float D = exp(-(1.0 - c2) / (c2 * a2)) / (PI * a2 * c2 * c2);
  float F = 0.04 + 0.96 * pow(1.0 - max(dot(H, V), 0.0), 5.0);
  return F * D / (4.0 * max(dot(N, V), 0.05));
}

vec3 aces(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec3 B = texture(u_base, v_uv).rgb;
  // the sea-level point under this pixel (before any early exit: derivatives below)
  vec2 ndc = v_uv * 2.0 - 1.0;
  vec3 P, V;
  bool hit = seaPoint(ndc, P, V);
  vec2 pm = P.xy * 1000.0;  // metres
  float fp = max(length(dFdx(pm)), length(dFdy(pm)));  // metres a shading texel spans

  // nothing to do where there's no water anywhere near this texel
  float near = 0.0;
  for (int j = -1; j <= 1; j++)
    for (int i = -1; i <= 1; i++) {
      vec2 q = v_uv + vec2(float(i), float(j)) * u_texel;
      near = max(near, waterMask(texture(u_screen, q).rgb, texture(u_base, q).rgb).x);
    }
  if (near <= 0.0 || !hit) {
    frag = vec4(B, 0.0);
    return;
  }
  float kind = waterMask(texture(u_screen, v_uv).rgb, B).y;

  // sea state here
  float mx = u_geo.x + P.x * u_geo.z;
  float my = u_geo.y - P.y * u_geo.z;
  float lon = mx * 360.0 - 180.0;
  float lat = degrees(atan(sinh(PI * (1.0 - 2.0 * my))));
  // the sun here: the real one per pixel (the terminator crosses the view where it
  // really does), or the one at the view's centre
  sunL = u_sunC;
  dayL = u_dayC;
  if (u_realSun == 1) {
    sunL = sunAt(u_sunE, radians(lat), radians(lon));
    dayL = clamp((degrees(asin(clamp(sunL.z, -1.0, 1.0))) + 4.0) / 10.0, 0.0, 1.0);
  }
  vec2 guv = (vec2((lon - u_box.x) / (u_box.z - u_box.x), (lat - u_box.y) / (u_box.w - u_box.y)) * (u_gridN - 1.0) + 0.5) / u_gridN;
  vec4 A = u_hasData > 0.5 ? texture(u_wA, guv) : vec4(0.8, -0.7, 0.7, 8.0);
  vec4 Bw = u_hasData > 0.5 ? texture(u_wB, guv) : vec4(0.4, -4.0, 4.0, 3.5);
  float swH = A.x;
  vec2 swD = length(A.yz) > 1e-3 ? normalize(A.yz) : vec2(0.0, 1.0);
  float swT = clamp(A.w, 4.0, 22.0);
  vec2 wind = Bw.yz;
  float U = length(wind);
  vec2 wD = U > 0.2 ? wind / U : swD;
  float wwH = Bw.x;
  float wwT = Bw.w > 0.5 ? Bw.w : clamp(0.75 * U, 1.5, 9.0);
  if (kind > 0.5) {
    // lakes and rivers: no swell, a fetch-limited chop from the local wind
    swH = 0.0;
    wwH = min(0.0214 * U * U, 0.15 + 0.035 * U);
    wwT = clamp(0.35 * U, 1.0, 4.0);
  }
  float Hs = sqrt(swH * swH + wwH * wwH);

  // The point on the planet (Earth-centred km) and east/north there: the patterns seen
  // from afar hang on this, so they stay put on the map however the view turns
  float la = radians(lat), lo = radians(lon);
  vec3 up3 = vec3(cos(la) * cos(lo), cos(la) * sin(lo), sin(la));
  vec3 X = up3 * 6371.0;
  vec3 east3 = vec3(-sin(lo), cos(lo), 0.0);
  vec3 north3 = cross(up3, east3);
  vec3 w3 = east3 * wD.x + north3 * wD.y;

  // Roughness: the patterns that give a real sea its texture from above, each scale
  // fading to its mean before it gets too fine for the shading to show (no shimmer)
  // the wave-scale patterns run along the view's wind (one direction for the view: a
  // per-pixel direction bends them, hardest far from the frame's origin)
  vec2 wV = u_wgeo.zw;
  vec2 along = vec2(dot(pm, wV), dot(pm, vec2(-wV.y, wV.x)));  // metres along / across the wind
  float fpc = max(fp, 1e-3);
  // the planet-fixed patterns take their level of detail from the still frame's
  // resolution, so they don't change as the shading resolution drops in motion
  float fpG = max(fp * u_lodK, 1e-3);
  float Ue = max(U, 1.0);
  // gusts: km-scale patches of rougher sea drifting with the wind. Two copies, each
  // drifting for a while and cross-faded: the drift stays bounded (a drift that grows
  // forever shears the pattern wherever the wind varies)
  const float GT = 1000.0;  // s, divides u_time's wrap
  float gp = u_time / GT;
  float g1 = fract(gp), g2 = fract(gp + 0.5);
  vec3 dr = w3 * (Ue * 0.001 * GT);
  float gA = fbm3Lod((X - dr * (g1 - 0.5)) / 5.0, 5000.0 / fpG);
  float gB = fbm3Lod((X - dr * (g2 - 0.5)) / 5.0 + 31.7, 5000.0 / fpG);
  float gw = 1.0 - abs(2.0 * g1 - 1.0);
  float gm = mix(gB, gA, gw);
  // the cross-fade flattens the mix midway; restore its spread
  gm = 0.5 + (gm - 0.5) / sqrt(gw * gw + (1.0 - gw) * (1.0 - gw));
  float gust = 0.55 + 0.9 * clamp(gm, 0.0, 1.0);
  // cat's paws: gust fronts a few hundred metres across, stretched along the wind
  vec2 al = along - vec2(u_time * max(u_wlen.z, 1.0) * 0.8, 0.0);  // the view's wind: no shear
  float paws = fbmLod(al / vec2(700.0, 260.0) + 11.0, 260.0 / fpc);
  // wind streaks (Langmuir windrows): rows along the wind, tens of metres apart
  float sp = 10.0 + 4.5 * u_wlen.z;  // the view's wind (a spacing per pixel kinks the rows)
  float rowsK = (1.0 - smoothstep(sp / 7.0, sp / 3.5, fp)) * smoothstep(2.0, 5.0, U);
  float rows = 0.5 + 0.5 * sin(6.2832 * along.y / sp + 4.0 * vnoise(al / vec2(sp * 9.0, sp * 1.5)));
  rows = mix(0.5, rows * (0.4 + 0.6 * vnoise(al / vec2(sp * 14.0, sp * 3.0) + 3.1)), rowsK);
  // slicks: meandering calm bands (surface films) that light winds leave smooth
  float sl = vnoise(al / vec2(2600.0, 300.0) + 7.3) * 0.7 + vnoise(al / vec2(900.0, 120.0) + 2.2) * 0.3;
  float slick = smoothstep(0.66, 0.74, sl) * (1.0 - smoothstep(4.0, 9.0, U));
  slick = mix(slick, 0.06 * (1.0 - smoothstep(4.0, 9.0, U)), smoothstep(25.0, 60.0, fp));
  float rough = gust * mix(0.55, 1.45, paws) * mix(0.75, 1.25, rows) * (1.0 - 0.7 * slick);
  // the large-scale mottling: full strength where the finer patterns above are gone,
  // a light touch close up where they carry the texture
  float far = farRough(X, fpG / 1000.0);
  float farK = mix(0.4, 1.0, smoothstep(100.0, 400.0, fpG));
  rough *= mix(1.0, mix(0.65, 1.45, far), farK);

  // The wave set: one geometry for the whole view (directions, longest wavelength,
  // sampled at the frame's origin). Phases run k·x from the origin: per pixel, a
  // wavelength or direction that changes across the view kinks the wavefronts (along
  // the data grid's cells) and a which-system-dominates switch tears them along a line.
  float L0 = u_wlen.x, Lw = u_wlen.y;
  if (kind > 0.5) {
    // lakes: a fetch-limited chop for the view's wind
    float tl = clamp(0.35 * u_wlen.z, 1.0, 4.0);
    Lw = G * tl * tl / (2.0 * PI);
    L0 = Lw;
  }
  gK0 = 2.0 * PI / L0;
  gSwell = kind > 0.5 ? u_wgeo.zw : u_wgeo.xy;
  gWind = u_wgeo.zw;
  gSplit = 2.0 * PI / (Lw * 1.3);
  gSpread = radians(55.0);
  // level of detail: waves down to ~6 shading texels a wavelength (fewer: they'd alias)
  float nRes = log(L0 / (6.0 * fp)) / log(1.18) + 1.0;
  gN = int(clamp(ceil(nRes), 0.0, 26.0));
  gRes = max(nRes, 0.0);
  if (nRes <= 0.0) gN = 0;
  // height scale: the set's crest-to-trough range ~ the significant height
  float amp = max(Hs, 0.05) * 2.4;

  float hc = seaH(pm);
  vec3 N = vec3(0.0, 0.0, 1.0);
  if (gN > 0) {
    float e = max(fp * 0.5, 0.05);
    float hx = seaH(pm + vec2(e, 0.0)), hy = seaH(pm + vec2(0.0, e));
    N = normalize(vec3(-(hx - hc) * amp / e, -(hy - hc) * amp / e, 1.0));
  }
  // Roughness: the Cox–Munk mean-square slope for the wind, the part the drawn waves
  // leave unresolved, plus how far the normal turns within a texel (specular
  // antialiasing: a glint narrower than a texel would sparkle as the waves move)
  float mss = (0.003 + 0.00512 * U) * rough;
  float unres = mix(0.3, 1.0, smoothstep(0.3, 25.0, fp));
  vec3 dNx = dFdx(N), dNy = dFdy(N);
  float a2 = clamp(mss * unres + 0.5 * (dot(dNx, dNx) + dot(dNy, dNy)), 3e-4, 0.6);

  float NdotV = max(dot(N, V), 0.0);
  float F = 0.04 + 0.96 * pow(1.0 - NdotV, 5.0);
  // a surface rough below the pixel reflects less at grazing angles than a mirror
  // (facets tilted away, and shadowing one another)
  F *= mix(1.0, 0.55, unres * smoothstep(0.02, 0.08, mss));
  // cat's paws and slicks show as darker and lighter patches in the sky's reflection
  F *= mix(1.25, 0.8, smoothstep(0.5, 1.7, rough));
  vec3 R = reflect(-V, N);
  R.z = abs(R.z);
  float sunUp = max(sunL.z, 0.0);
  float low = 1.0 - smoothstep(0.0, 0.35, sunL.z);
  vec3 sunCol = mix(vec3(1.0, 0.95, 0.88), vec3(1.0, 0.55, 0.28), low);
  // the water body: deep-blue scattering, brighter toward the crests and in sunlight;
  // on satellite imagery, the real colour under the water (shallows, sediment)
  vec3 scatter = vec3(0.0293, 0.0698, 0.1717) * (0.35 + 1.1 * sunUp * dayL + 0.05) * mix(0.08, 1.0, dayL) * (0.55 + 0.9 * hc);
  vec3 Bs = u_useBase > 0.0 ? waterBase(v_uv, B) : B;
  vec3 body = mix(scatter, Bs * Bs * 1.6 * (0.6 + 0.6 * hc), u_useBase);
  vec3 col = F * skyCol(R) + (1.0 - F) * body;
  // sun glint; seen from far off (waves below a pixel) it's a broad sheen, kept soft
  // so it reads as light on water rather than a flat white patch
  float gl = glint(N, V, sunL, a2) * u_sunK * mix(1.0, 0.35, unres) * dayL;
  col += sunCol * (gl / (1.0 + 0.1 * gl));
  // how much of this pixel is reflected light (sky, sun): where fine waves add texture
  float reflLum = dot(F * skyCol(R) + sunCol * (gl / (1.0 + 0.1 * gl)), vec3(0.3, 0.5, 0.2));

  // whitecaps: coverage ~ 3.8e-6·U^3.41 (Monahan & O'Muircheartaigh): on the crests and
  // in streaks along the wind where the shading can show them, a mean brightening where not
  float wc = clamp(3.84e-6 * pow(U, 3.41) * gust * gust * mix(0.6, 1.4, paws) * (1.0 - slick), 0.0, 0.4);
  if (kind > 0.5) wc *= 0.3;
  float fn = vnoise(along / vec2(90.0, 28.0) + vec2(-u_time * 0.3, 0.0)) * 0.5
           + vnoise(along / vec2(37.0, 12.0) + vec2(-u_time * 0.5, 3.0)) * 0.3 + hc * 0.35;
  float patchy = smoothstep(1.0 - wc * 1.6, 1.0 - wc * 1.6 + 0.08, fn);
  float foam = mix(patchy, wc, smoothstep(2.0, 5.0, fp));
  vec3 foamCol = vec3(0.85, 0.88, 0.9) * (mix(0.03, 0.85, dayL) + 0.3 * sunUp);
  col = mix(col, foamCol, clamp(foam, 0.0, 1.0));

  // lightning: a flash ~6 km up lights the sea below it and glints in the waves
  for (int f = 0; f < 8; f++) {
    if (f >= u_nFlash) break;
    vec3 Fp = vec3(u_flash[f].xy, 6.0);
    vec3 Lf = normalize(Fp - P);
    float d2 = dot(Fp.xy - P.xy, Fp.xy - P.xy);
    float E = u_flash[f].z * 36.0 / (d2 + 36.0);
    col += vec3(0.75, 0.82, 1.0) * E * (0.15 + 0.6 * F + 0.3 * min(glint(N, V, Lf, a2), 20.0));
  }

  // rough patches scatter the sky and sun differently from smooth ones: the mottling
  // shows as light and dark patches across the whole sea, not only in the glint
  col *= 1.0 + 0.36 * farK * (far - 0.5);

  // tone map, then grade to the basemap (a dark map gets a darker, quieter sea)
  col = aces(col * u_grade.x);
  float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(vec3(lum), col, u_grade.y);
  col = mix(col, vec3(0.96, 1.0, 1.02), u_grade.z * (1.0 - col));
  float refl = clamp(1.0 - exp(-6.0 * reflLum * u_grade.x), 0.0, 1.0) * (1.0 - clamp(foam, 0.0, 1.0));
  frag = vec4(col, refl);
#ifdef SURFACE
  // for the ray tracer: the waves' normal, their roughness, and how much of the pixel is
  // open water (foam doesn't mirror)
  frag = vec4(N.xy, a2, waterMask(texture(u_screen, v_uv).rgb, B).x * (1.0 - clamp(foam, 0.0, 1.0)));
#endif
}`;

// Full-resolution composite: the upsampled shading over the key colour, plus the short
// waves the reduced-resolution shading can't show, so the upscaler doesn't blur them.
// They modulate the reflected light the shading reports (alpha): tilted toward the sun
// and sky a facet brightens, away it darkens.
const COMP_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_shade;
uniform sampler2D u_base;
uniform sampler2D u_screen;
uniform float u_time;
uniform vec3 u_sun;
uniform vec2 u_wind;     // mean wind in view (toward, m/s)
uniform float u_scale;   // shading resolution / full resolution
uniform float u_detail;  // strength
out vec4 frag;
${MASK}
${SEA}
${NOISE}
vec2 rot(vec2 d, float a) {
  return vec2(d.x * cos(a) - d.y * sin(a), d.x * sin(a) + d.y * cos(a));
}
void main() {
  // the sea-level point (before the discard: derivatives)
  vec2 ndc = v_uv * 2.0 - 1.0;
  vec3 P, V;
  bool hit = seaPoint(ndc, P, V);
  vec2 pm = P.xy * 1000.0;
  float fp = max(length(dFdx(pm)), length(dFdy(pm)));  // metres a screen pixel spans

  vec3 B = texture(u_base, v_uv).rgb;
  float m = waterMask(texture(u_screen, v_uv).rgb, B).x;
  if (m <= 0.002) discard;
  vec4 S = texture(u_shade, v_uv);
  vec3 col = S.rgb;

  if (u_detail > 0.0 && S.a > 0.01 && hit) {
    float U = length(u_wind);
    vec2 wD = U > 0.2 ? u_wind / U : vec2(0.0, 1.0);
    float fpS = fp / max(u_scale, 0.05);  // metres a shading texel spans
    float sig = sqrt(0.003 + 0.00512 * U);
    float Ls = clamp(U / 7.0, 0.4, 2.0);
    vec2 g = vec2(0.0);
    float wsum = 0.0;
    for (int i = 0; i < 7; i++) {
      float fi = float(i);
      float L = 14.0 * pow(0.58, fi) * Ls;
      // drawn here only where the screen resolves it and the shading didn't
      float wFull = 1.0 - smoothstep(L / 10.0, L / 5.0, fp);
      float wShade = 1.0 - smoothstep(L / 10.0, L / 5.0, fpS);
      float w = wFull * (1.0 - wShade);
      if (w <= 0.0) continue;
      vec2 dir = rot(wD, radians(55.0) * sin(fi * 2.4 + 0.7));
      float k = 6.2832 / L;
      float ph = k * dot(dir, pm) - sqrt(9.81 * k) * u_time + fi * 1.9 + 2.4 * vnoise(pm / (L * 4.0) + fi * 7.0);
      g += w * cos(ph) * dir;
      wsum += w;
    }
    if (wsum > 0.0) {
      g *= sig * 0.5;
      // a facet tilted toward the half-vector between sun/sky and the eye catches more light
      vec3 H = normalize(normalize(u_sun + vec3(0.0, 0.0, 0.6)) + V);
      float d = dot(g, H.xy) / max(sig * 0.5, 0.02);
      col *= 1.0 + u_detail * S.a * clamp(d, -1.5, 1.5) * 0.55;
      col += u_detail * S.a * max(d - 1.2, 0.0) * 0.12;
    }
  }
  // replace the key colour: the base where the pixel isn't water, the sea where it is
  frag = vec4(mix(B, clamp(col, 0.0, 1.0), m), 1.0);
}`;

export type OceanBasemap = 'dark' | 'gray' | 'light' | 'satellite';

/** Below this (view) zoom no wave is drawn: the sea is colour and roughness patterns. */
const STILL_ZOOM = 9.5;

// One natural sea, graded to each basemap: exposure, saturation, lift toward white.
// Satellite shows it as is (over the imagery's own water colour); the dark map gets a
// darker, quieter sea that sits in its theme; the gray map an almost colourless one, the
// light map a pale one.
const PALETTES: Record<OceanBasemap, { grade: [number, number, number]; useBase: number; sky: number; sun: number }> = {
  dark: { grade: [0.6, 0.55, 0], useBase: 0, sky: 0.5, sun: 1.6 },
  gray: { grade: [0.95, 0.22, 0.2], useBase: 0, sky: 0.7, sun: 1.4 },
  light: { grade: [1.8, 0.5, 0.8], useBase: 0, sky: 1, sun: 1.2 },
  satellite: { grade: [1.1, 1, 0], useBase: 0.55, sky: 0.75, sun: 2.4 },
};

interface WaveGeo {
  swD: [number, number];
  wD: [number, number];
  /** longest wavelength drawn, wind-sea wavelength (m) */
  L0: number;
  Lw: number;
  /** wind speed (m/s) */
  U: number;
}

/**
 * The wave geometry for the view: the sea state at the grid point nearest (lon, lat)
 * that has data (the shader's defaults without any), reduced to what the wave set needs.
 * Mirrors the shader's per-pixel sea state.
 */
function waveGeometry(gr: SeaGrid | null, lon: number, lat: number): WaveGeo {
  let A = [0.8, -0.7, 0.7, 8], B = [0.4, -4, 4, 3.5];
  if (gr && gr.w > 0 && gr.h > 0) {
    const fx = gr.w > 1 ? ((lon - gr.lon0) / (gr.lon1 - gr.lon0)) * (gr.w - 1) : 0;
    const fy = gr.h > 1 ? ((lat - gr.lat0) / (gr.lat1 - gr.lat0)) * (gr.h - 1) : 0;
    let best = -1, bd = Infinity;
    for (let j = 0; j < gr.h; j++)
      for (let i = 0; i < gr.w; i++) {
        const n = j * gr.w + i;
        if (!Number.isFinite(gr.a[n * 4]) || !Number.isFinite(gr.b[n * 4 + 1])) continue;
        const d = (i - fx) ** 2 + (j - fy) ** 2;
        if (d < bd) (bd = d), (best = n);
      }
    if (best >= 0) {
      A = Array.from(gr.a.subarray(best * 4, best * 4 + 4));
      B = Array.from(gr.b.subarray(best * 4, best * 4 + 4));
      for (let q = 0; q < 4; q++) if (!Number.isFinite(A[q])) A[q] = 0;
      for (let q = 0; q < 4; q++) if (!Number.isFinite(B[q])) B[q] = 0;
    }
  }
  const G = 9.81;
  const swH = A[0], wwH = B[0];
  const sl = Math.hypot(A[1], A[2]);
  const swDir: [number, number] = sl > 1e-3 ? [A[1] / sl, A[2] / sl] : [0, 1];
  const swT = Math.min(22, Math.max(4, A[3]));
  const U = Math.hypot(B[1], B[2]);
  const wD: [number, number] = U > 0.2 ? [B[1] / U, B[2] / U] : swDir;
  const wwT = B[3] > 0.5 ? B[3] : Math.min(9, Math.max(1.5, 0.75 * U));
  const Ls = (G * swT * swT) / (2 * Math.PI), Lw = (G * wwT * wwT) / (2 * Math.PI);
  return {
    swD: swH > 0.02 ? swDir : wD,
    wD,
    L0: swH > wwH * 0.6 ? Math.max(Ls, Lw) : Lw,
    Lw,
    U,
  };
}

export interface OceanFlash {
  lat: number;
  lon: number;
  I: number;
}

/** Captures the screen just before the key fill: the colour under the water. */
class Capture implements CustomLayerInterface {
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  constructor(
    readonly id: string,
    private owner: OceanLayer,
  ) {}
  render(gl: WebGLRenderingContext | WebGL2RenderingContext) {
    this.owner.capture(gl as WebGL2RenderingContext, 'base');
  }
}

export class OceanLayer implements CustomLayerInterface {
  readonly id = 'ocean';
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  /** goes right before the key fill */
  readonly pre = new Capture('ocean-pre', this);
  readonly keyId = 'ocean-key';

  basemap: OceanBasemap = 'dark';
  /** displayed time (ms): sun position and sea state */
  time = Date.now();
  /** shading resolution as a fraction of device pixels (the upscaler) */
  scale = 0.5;
  minScale = 0.3;
  maxScale = 0.75;
  /** shading resolution zoomed out with the camera at rest (see STILL_ZOOM) */
  stillScale = 1;
  /** strength of the full-resolution short-wave detail (0 off) */
  detail = 1;
  /** light the sea by the real sun per pixel (day and night across the view) */
  realSun = false;
  /** adapt the scale to the frame rate */
  adaptive = true;
  /** export (src/export): the waves' own clock, seconds. null = real time */
  clock: number | null = null;
  /**
   * Export: also draw the water's surface (normal x, y · mean-square slope · coverage), for
   * the ray tracer (render/CloudTracer.ts) to bounce light off. Needs float render targets.
   */
  set mirror(v: boolean) {
    this.mirrored = v;
    this.shadeKey = '';
    if (!v && this.gl && this.texSurf) {
      this.gl.deleteTexture(this.texSurf);
      this.gl.deleteFramebuffer(this.surfFbo!);
      this.texSurf = this.surfFbo = undefined;
    }
  }
  get mirror(): boolean {
    return this.mirrored;
  }
  /** that surface, as last drawn (undefined: no sea on the map) */
  get surface(): WebGLTexture | undefined {
    return this.visible && this.mirrored ? this.texSurf : undefined;
  }
  private mirrored = false;
  private surfProg?: WebGLProgram;
  private texSurf?: WebGLTexture;
  private surfFbo?: WebGLFramebuffer;
  private surfSize = '';
  /** animation frame-rate cap while waves are visible */
  fps = 30;
  readonly marine = new MarineStore();
  /** sea-state summary for the UI */
  onSummary: (s: string) => void = () => {};

  private map?: MlMap;
  private gl?: WebGL2RenderingContext;
  private shadeProg?: WebGLProgram;
  private compProg?: WebGLProgram;
  private loc = new Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>();
  private vao?: WebGLVertexArrayObject;
  private vbo?: WebGLBuffer;
  private texBase?: WebGLTexture;
  private texScreen?: WebGLTexture;
  private texShade?: WebGLTexture;
  private fbo?: WebGLFramebuffer;
  private size = [0, 0];
  private shadeSize = [0, 0];
  private baseOk = false;
  private origin = { x: 0, y: 0, k: 1, set: false };
  /**
   * What the shading texture holds, when it was drawn still and zoomed out (no visible
   * motion): while that holds, the shading pass is skipped and only the composite runs.
   * Any tile arriving (imagery, night lights, the water's vector tiles: what the shading
   * reads through the captures) clears it.
   */
  private shadeKey = '';
  private onTile = (e: { tile?: unknown }) => {
    if (e.tile) this.shadeKey = '';
  };
  /** frames that shaded / reused the shading (diagnostics) */
  shades = 0;
  shadeReuses = 0;
  private waveGeo: WaveGeo | null = null;
  private waveGeoGrid: SeaGrid | null = null;
  private texA?: WebGLTexture;
  private texB?: WebGLTexture;
  private grid: SeaGrid | null = null;
  /** mean wind over the data grid (toward east, north m/s), for the full-res detail */
  private wind = [-3, 3];
  private gridKey = '';
  private flashes: OceanFlash[] = [];
  private flashAt = 0;
  private visible = true;
  private tick = 0;
  private blocksTimer = 0;
  private blocks: { s: number; bx0: number; by0: number; bx1: number; by1: number; cells: [number, number][] } | null = null;
  private frameTimes: number[] = [];
  private lastAdapt = 0;

  get on() {
    return this.visible;
  }
  set on(v: boolean) {
    this.visible = v;
    const m = this.map;
    if (m?.getLayer(this.keyId)) m.setLayoutProperty(this.keyId, 'visibility', v ? 'visible' : 'none');
    m?.triggerRepaint();
  }

  setFlashes(f: OceanFlash[]) {
    this.flashes = f;
    this.flashAt = performance.now();
  }

  /** The key fill for a water source; it goes between ocean-pre and ocean. */
  keyLayer(source: string): maplibregl.FillLayerSpecification {
    return {
      id: this.keyId,
      type: 'fill',
      source,
      'source-layer': 'water',
      filter: ['==', ['geometry-type'], 'Polygon'],
      layout: { visibility: this.visible ? 'visible' : 'none' },
      paint: {
        'fill-color': ['match', ['get', 'kind'], INLAND, '#ff0000', '#ff00ff'],
        'fill-antialias': true,
      },
    };
  }

  onAdd(map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    this.map = map;
    const g = (this.gl = gl as WebGL2RenderingContext);
    this.shadeProg = compile(g, QUAD_VS, SHADE_FS);
    this.compProg = compile(g, QUAD_VS, COMP_FS);
    this.vao = g.createVertexArray()!;
    this.vbo = g.createBuffer()!;
    g.bindVertexArray(this.vao);
    g.bindBuffer(g.ARRAY_BUFFER, this.vbo);
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
    g.bindVertexArray(null);
    this.texBase = g.createTexture()!;
    this.texScreen = g.createTexture()!;
    this.texShade = g.createTexture()!;
    this.fbo = g.createFramebuffer()!;
    this.texA = g.createTexture()!;
    this.texB = g.createTexture()!;
    this.size = [0, 0];
    this.shadeSize = [0, 0];
    map.on('moveend', this.scheduleBlocks);
    map.on('moveend', this.settle);
    map.on('idle', this.scheduleBlocks);
    map.on('sourcedata', this.onTile);
    this.shadeKey = '';
    this.marine.onData = () => {
      this.gridKey = '';
      this.map?.triggerRepaint();
    };
    this.scheduleBlocks();
    clearTimeout(this.tick);
    this.animate();
  }

  onRemove(_map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    const g = gl as WebGL2RenderingContext;
    this.map?.off('moveend', this.scheduleBlocks);
    this.map?.off('moveend', this.settle);
    this.map?.off('idle', this.scheduleBlocks);
    this.map?.off('sourcedata', this.onTile);
    clearTimeout(this.tick);
    clearTimeout(this.blocksTimer);
    for (const p of [this.shadeProg, this.compProg, this.surfProg]) if (p) g.deleteProgram(p);
    this.surfProg = undefined;
    if (this.texSurf) g.deleteTexture(this.texSurf);
    if (this.surfFbo) g.deleteFramebuffer(this.surfFbo);
    this.texSurf = this.surfFbo = undefined;
    if (this.vao) g.deleteVertexArray(this.vao);
    if (this.vbo) g.deleteBuffer(this.vbo);
    for (const t of [this.texBase, this.texScreen, this.texShade, this.texA, this.texB]) if (t) g.deleteTexture(t);
    if (this.fbo) g.deleteFramebuffer(this.fbo);
    this.loc.clear();
    this.map = undefined;
  }

  /**
   * Repaint pacing. The map only needs redrawing for the ocean while something visibly
   * moves: waves big enough to see (zoomed in), slowly drifting gusts and foam (a slow
   * tick), flashes. Zoomed far out the sea's motion is far below a pixel: no repaints.
   */
  private animate = () => {
    const map = this.map;
    let delay = 500;
    if (map && this.visible && this.blocks && !document.hidden) {
      const z = this.viewZoom();
      const flashing = performance.now() - this.flashAt < 300 && this.flashes.length > 0;
      if (flashing || z >= 12) {
        delay = 1000 / this.fps;
        map.triggerRepaint();
      } else if (z >= STILL_ZOOM) {
        delay = 250;
        map.triggerRepaint();
      }
    }
    this.tick = window.setTimeout(this.animate, delay);
  };

  /** The camera came to rest: one more frame, at the still resolution (frameScale). */
  private settle = () => {
    if (this.visible && this.stillScale > this.scale) this.map?.triggerRepaint();
  };

  private scheduleBlocks = () => {
    clearTimeout(this.blocksTimer);
    this.blocksTimer = window.setTimeout(() => this.findBlocks(), 300);
  };

  /** Which sea-state blocks the water in view needs (sampled through the key layer). */
  private findBlocks() {
    const map = this.map;
    if (!map || !map.getLayer(this.keyId) || !this.visible) return;
    if (map.isMoving()) return this.scheduleBlocks();
    const c = map.getCenter();
    const s = spacingFor(map.getZoom());
    const span = BLOCK * s;
    const cbx = Math.floor(c.lng / span), cby = Math.floor(c.lat / span);
    const wet = new Set<string>();
    const cv = map.getCanvas();
    const W = cv.clientWidth, H = cv.clientHeight;
    for (let j = 0; j <= 10; j++)
      for (let i = 0; i <= 16; i++) {
        const p: [number, number] = [(i / 16) * W, (j / 10) * H];
        let n = 0;
        try {
          n = map.queryRenderedFeatures(p, { layers: [this.keyId] }).length;
        } catch {
          continue;
        }
        if (!n) continue;
        // (on the flat ground: a coarse sea block doesn't need the terrain ray-cast)
        const ll = flatUnproject(map, p);
        const bx = Math.floor(ll.lng / span), by = Math.floor(ll.lat / span);
        // at most 3×3 blocks around the centre (a tilted view runs out to the horizon,
        // where waves are far below a pixel anyway)
        if (Math.abs(bx - cbx) <= 1 && Math.abs(by - cby) <= 1) wet.add(`${bx},${by}`);
      }
    const cells = [...wet].map((k) => k.split(',').map(Number) as [number, number]);
    if (!cells.length) {
      this.blocks = null;
      return;
    }
    const xs = cells.map((q) => q[0]), ys = cells.map((q) => q[1]);
    const next = { s, bx0: Math.min(...xs), by0: Math.min(...ys), bx1: Math.max(...xs), by1: Math.max(...ys), cells };
    const b = this.blocks;
    if (b && b.s === next.s && b.bx0 === next.bx0 && b.by0 === next.by0 && b.bx1 === next.bx1 && b.by1 === next.by1 && b.cells.length === cells.length) return;
    this.blocks = next;
    this.gridKey = '';
    map.triggerRepaint();
  }

  private updateGrid(g: WebGL2RenderingContext) {
    const bl = this.blocks;
    if (!bl) return;
    const step = Math.floor(this.time / 600000); // sea state moves on every 10 min
    const key = `${bl.s}|${bl.bx0}|${bl.by0}|${bl.bx1}|${bl.by1}|${step}`;
    if (key === this.gridKey) return;
    this.gridKey = key;
    this.marine.ensure(bl.s, bl.cells, this.time);
    const gr = this.marine.grid(bl.s, bl.bx0, bl.by0, bl.bx1, bl.by1, this.time);
    if (!gr) {
      this.onSummary('loading');
      return;
    }
    this.grid = gr;
    let we = 0, wn = 0, nw = 0;
    for (let i = 0; i < gr.w * gr.h; i++) {
      const e = gr.b[i * 4 + 1], n = gr.b[i * 4 + 2];
      if (Number.isFinite(e) && Number.isFinite(n)) (we += e), (wn += n), nw++;
    }
    if (nw) this.wind = [we / nw, wn / nw];
    for (const [tex, data] of [[this.texA!, gr.a], [this.texB!, gr.b]] as const) {
      g.bindTexture(g.TEXTURE_2D, tex);
      // half float: always filterable in WebGL2; bilinear, or grid cells would show
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA16F, gr.w, gr.h, 0, g.RGBA, g.FLOAT, data);
      this.params(g, g.LINEAR);
    }
    this.onSummary(Number.isFinite(gr.meanHs) ? `waves ${gr.meanHs.toFixed(1)} m` : 'calm');
  }

  private params(g: WebGL2RenderingContext, filter: number) {
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, filter);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, filter);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
  }

  private ensureTargets(g: WebGL2RenderingContext, w: number, h: number) {
    if (this.size[0] !== w || this.size[1] !== h) {
      this.size = [w, h];
      // RGB: copyTexSubImage2D needs a format the framebuffer covers (it may lack alpha)
      for (const t of [this.texBase!, this.texScreen!]) {
        g.bindTexture(g.TEXTURE_2D, t);
        g.texImage2D(g.TEXTURE_2D, 0, g.RGB8, w, h, 0, g.RGB, g.UNSIGNED_BYTE, null);
        this.params(g, g.NEAREST);
      }
    }
    const s = this.frameScale();
    const sw = Math.max(1, Math.round(w * s)), sh = Math.max(1, Math.round(h * s));
    if (this.shadeSize[0] !== sw || this.shadeSize[1] !== sh) {
      this.shadeSize = [sw, sh];
      g.bindTexture(g.TEXTURE_2D, this.texShade!);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, sw, sh, 0, g.RGBA, g.UNSIGNED_BYTE, null);
      this.params(g, g.LINEAR);
      const prev = g.getParameter(g.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      g.bindFramebuffer(g.FRAMEBUFFER, this.fbo!);
      g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, this.texShade!, 0);
      g.bindFramebuffer(g.FRAMEBUFFER, prev);
    }
  }

  private surfaceTarget(g: WebGL2RenderingContext) {
    const size = this.shadeSize.join('x');
    if (!this.texSurf || this.surfSize !== size) {
      this.surfSize = size;
      this.texSurf ??= g.createTexture()!;
      this.surfFbo ??= g.createFramebuffer()!;
      g.bindTexture(g.TEXTURE_2D, this.texSurf);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA16F, this.shadeSize[0], this.shadeSize[1], 0, g.RGBA, g.HALF_FLOAT, null);
      this.params(g, g.NEAREST);
      g.bindFramebuffer(g.FRAMEBUFFER, this.surfFbo);
      g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, this.texSurf, 0);
    }
    return this.surfFbo!;
  }

  /** Copy the current framebuffer's viewport into the base or screen texture. */
  capture(g: WebGL2RenderingContext, which: 'base' | 'screen') {
    if (!this.visible || !this.texBase) return;
    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    this.ensureTargets(g, vp[2], vp[3]);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, which === 'base' ? this.texBase : this.texScreen!);
    g.copyTexSubImage2D(g.TEXTURE_2D, 0, 0, 0, vp[0], vp[1], vp[2], vp[3]);
    if (which === 'base') this.baseOk = true;
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput) {
    const g = gl as WebGL2RenderingContext;
    const map = this.map;
    if (!this.visible || !map || !this.shadeProg || !this.compProg || !this.baseOk) return;
    this.baseOk = false;
    this.adapt();
    this.updateGrid(g);
    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    const prevFb = g.getParameter(g.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    this.capture(g, 'screen');

    // Local km frame: re-centred only when the view gets far from it (a re-centre shifts
    // the wave phases, so it happens where the waves are too small to see)
    const c = map.getCenter();
    const mc = maplibregl.MercatorCoordinate.fromLngLat(c);
    const k = mc.meterInMercatorCoordinateUnits() * 1000;
    const o = this.origin;
    const farKm = o.set ? Math.hypot(mc.x - o.x, mc.y - o.y) / k : Infinity;
    const zNow = map.getZoom();
    // close in, phases far from the origin run out of float precision: re-centre sooner
    if (farKm > 400 || (farKm > 50 && zNow < 10) || (farKm > 25 && zNow >= 10)) {
      this.origin = { x: mc.x, y: mc.y, k, set: true };
      this.waveGeo = null;
    }
    const O = this.origin;
    // the view's wave geometry, sampled at the origin: renewed with the origin, or when
    // the sea state updates while the waves are too small to see (a change shifts phases)
    if (!this.waveGeo || (this.grid !== this.waveGeoGrid && zNow < 10)) {
      this.waveGeo = waveGeometry(this.grid, c.lng, c.lat);
      this.waveGeoGrid = this.grid;
    }
    const model = [O.k, 0, 0, 0, 0, -O.k, 0, 0, 0, 0, O.k, 0, O.x, O.y, 0, 1];
    // on the globe, shade the sphere; otherwise the flat sea plane, following the map's
    // morph between them (see GLSL_UNMORPH)
    const gv = globeView(args);
    const gmode = gv.t > GLOBE_MODE_T ? 1 : 0;
    const inv = invert(mul(gv.flat, model));
    const invS = gmode ? invert(gv.sphere) : inv;
    if (!inv || !invS) return;
    const setView = (U: (n: string) => WebGLUniformLocation | null) => {
      g.uniformMatrix4fv(U('u_invP'), false, new Float32Array(inv));
      g.uniformMatrix4fv(U('u_invS'), false, new Float32Array(invS));
      g.uniform1i(U('u_gmode'), gmode);
      g.uniform3f(U('u_geoK'), O.x, O.y, O.k);
      setMorph(g, U, gv, !gmode);
    };

    const [az, el] = sunPosition(this.time, c.lat, c.lng);
    const D = Math.PI / 180;
    const sun = [Math.sin(az * D) * Math.cos(el * D), Math.cos(az * D) * Math.cos(el * D), Math.sin(el * D)];
    const se = sunEcef(this.time);
    const time = (this.clock ?? performance.now() / 1000) % 20000;
    // flashes not refreshed lately (lightning turned off, paused) are over
    if (performance.now() - this.flashAt > 250) this.flashes = [];

    // 1. shading at reduced resolution. Still and zoomed out (no visible motion: the map
    // isn't repainting for the sea, but the radar loop, lightning or traffic may be
    // repainting many times a second) the last shading is reused while it still holds.
    const still = !map.isMoving() && this.viewZoom() < STILL_ZOOM && this.flashes.length === 0;
    const r3 = (v: number) => (Math.round(v * 1e3) / 1e3).toString();
    const key = still
      ? [
          this.shadeSize.join('x'), gmode, this.basemap, this.realSun ? 1 : 0, this.detail,
          se.map(r3).join(','), sun.map(r3).join(','), O.x, O.y, O.k, this.gridKey, this.grid ? 1 : 0,
          Array.from(inv, (v) => v.toPrecision(7)).join(','), Array.from(invS, (v) => v.toPrecision(7)).join(','), gv.t.toFixed(4),
        ].join('|')
      : '';
    if (key && key === this.shadeKey) {
      this.shadeReuses++;
    } else {
    this.shadeKey = key;
    this.shades++;
    const passes: [WebGLProgram, WebGLFramebuffer][] = [[this.shadeProg, this.fbo!]];
    if (this.mirrored) passes.push([(this.surfProg ??= compile(g, QUAD_VS, SHADE_FS.replace('\n', '\n#define SURFACE\n'))), this.surfaceTarget(g)]);
    for (const [sp, target] of passes) {
    g.bindFramebuffer(g.FRAMEBUFFER, target);
    g.viewport(0, 0, this.shadeSize[0], this.shadeSize[1]);
    g.disable(g.BLEND);
    g.disable(g.DEPTH_TEST);
    g.disable(g.STENCIL_TEST);
    g.disable(g.CULL_FACE);
    g.disable(g.SCISSOR_TEST);
    g.depthMask(false);
    g.colorMask(true, true, true, true);
    const L = this.uniforms(g, sp);
    g.useProgram(sp);
    setView(L);
    g.uniform1f(L('u_time'), time);
    g.uniform3f(L('u_sunC'), sun[0], sun[1], sun[2]);
    g.uniform1f(L('u_dayC'), Math.max(0, Math.min(1, (el + 4) / 10)));
    g.uniform3f(L('u_sunE'), se[0], se[1], se[2]);
    g.uniform1i(L('u_realSun'), this.realSun ? 1 : 0);
    const pal = PALETTES[this.basemap];
    g.uniform3fv(L('u_grade'), pal.grade);
    g.uniform1f(L('u_useBase'), pal.useBase);
    g.uniform1f(L('u_skyK'), pal.sky);
    g.uniform1f(L('u_sunK'), pal.sun);
    g.uniform3f(L('u_geo'), O.x, O.y, O.k);
    const wg = this.waveGeo!;
    g.uniform4f(L('u_wgeo'), wg.swD[0], wg.swD[1], wg.wD[0], wg.wD[1]);
    g.uniform3f(L('u_wlen'), wg.L0, wg.Lw, wg.U);
    // planet-fixed patterns: level of detail from the still frame's resolution
    const sScale = this.shadeSize[0] / Math.max(1, vp[2]);
    g.uniform1f(L('u_lodK'), sScale / Math.max(sScale, this.stillScale));
    const gr = this.grid;
    g.uniform1f(L('u_hasData'), gr ? 1 : 0);
    if (gr) {
      g.uniform4f(L('u_box'), gr.lon0, gr.lat0, gr.lon1, gr.lat1);
      g.uniform2f(L('u_gridN'), gr.w, gr.h);
    }
    g.uniform2f(L('u_texel'), 1 / this.shadeSize[0], 1 / this.shadeSize[1]);
    g.uniform2f(L('u_px'), 1 / Math.max(1, vp[2]), 1 / Math.max(1, vp[3]));
    this.bindTex(g, 0, this.texA!, L('u_wA'));
    this.bindTex(g, 1, this.texB!, L('u_wB'));
    this.bindTex(g, 2, this.texBase!, L('u_base'));
    this.bindTex(g, 3, this.texScreen!, L('u_screen'));
    const fl = new Float32Array(32);
    let n = 0;
    for (const f of this.flashes) {
      if (n >= 8) break;
      const m = maplibregl.MercatorCoordinate.fromLngLat([f.lon, f.lat]);
      fl.set([(m.x - O.x) / O.k, (O.y - m.y) / O.k, f.I, 0], n * 4);
      n++;
    }
    g.uniform1i(L('u_nFlash'), n);
    if (n) g.uniform4fv(L('u_flash'), fl);
    g.bindVertexArray(this.vao!);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    }
    }

    // 2. full-resolution composite over the key colour
    g.bindFramebuffer(g.FRAMEBUFFER, prevFb);
    g.viewport(vp[0], vp[1], vp[2], vp[3]);
    const cp = this.compProg;
    const C = this.uniforms(g, cp);
    g.useProgram(cp);
    setView(C);
    g.uniform1f(C('u_time'), time);
    g.uniform3f(C('u_sun'), sun[0], sun[1], sun[2]);
    g.uniform2f(C('u_wind'), this.wind[0], this.wind[1]);
    g.uniform1f(C('u_scale'), this.shadeSize[0] / Math.max(1, vp[2]));
    g.uniform1f(C('u_detail'), this.detail);
    g.bindVertexArray(this.vao!);
    this.bindTex(g, 0, this.texShade!, C('u_shade'));
    this.bindTex(g, 1, this.texBase!, C('u_base'));
    this.bindTex(g, 2, this.texScreen!, C('u_screen'));
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    g.bindVertexArray(null);
    g.activeTexture(g.TEXTURE0);
    g.enable(g.BLEND);
    g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
  }

  /**
   * This frame's shading resolution. Zoomed out with the camera at rest, every wave is
   * far below a pixel: the shading only draws colour and roughness patterns, costs
   * little, and the map isn't repainting for the sea (see animate). Shade those frames
   * at (near) full resolution: upscaled, the patterns and the imagery under the water
   * went soft and blocky. The adaptive scale still governs moving and close-up views.
   */
  private frameScale(): number {
    const map = this.map;
    if (!map || map.isMoving() || this.viewZoom() >= STILL_ZOOM) return this.scale;
    return Math.max(this.scale, this.stillScale);
  }

  /** Zoom, counting tilt as extra zoom toward the bottom of the view (the near sea). */
  private viewZoom(): number {
    const map = this.map!;
    return map.getZoom() + Math.log2(1 + 1.5 * Math.sin((map.getPitch() * Math.PI) / 180));
  }

  /** Lower the shading resolution when frames come slowly, raise it when there's room. */
  private adapt() {
    const now = performance.now();
    const ft = this.frameTimes;
    ft.push(now);
    while (ft.length > 30) ft.shift();
    if (!this.adaptive || ft.length < 20 || now - this.lastAdapt < 1500) return;
    // only frames that came back to back count (an idle map isn't a slow one)
    const gaps: number[] = [];
    for (let i = 1; i < ft.length; i++) if (ft[i] - ft[i - 1] < 200) gaps.push(ft[i] - ft[i - 1]);
    if (gaps.length < 15) return;
    gaps.sort((a, b) => a - b);
    const med = gaps[gaps.length >> 1];
    this.lastAdapt = now;
    if (med > 40 && this.scale > this.minScale) this.scale = Math.max(this.minScale, this.scale * 0.85);
    else if (med < 24 && this.scale < this.maxScale) this.scale = Math.min(this.maxScale, this.scale * 1.08);
  }

  private uniforms(g: WebGL2RenderingContext, p: WebGLProgram) {
    let m = this.loc.get(p);
    if (!m) this.loc.set(p, (m = new Map()));
    const mm = m;
    return (n: string) => {
      if (!mm.has(n)) mm.set(n, g.getUniformLocation(p, n));
      return mm.get(n)!;
    };
  }

  private bindTex(g: WebGL2RenderingContext, unit: number, t: WebGLTexture, loc: WebGLUniformLocation | null) {
    g.activeTexture(g.TEXTURE0 + unit);
    g.bindTexture(g.TEXTURE_2D, t);
    g.uniform1i(loc, unit);
  }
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
