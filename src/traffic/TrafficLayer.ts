// Live aircraft and Amtrak trains as 3D models at real scale, and Amtrak's network.
//
// One instanced draw per model: each aircraft or rail car is an instance (position,
// heading/pitch/roll, livery colours). Positions are relative to the view's centre
// (computed in double precision on the CPU) so close-ups stay steady; on the globe the
// same offsets are wrapped onto the sphere and blended as MapLibre does.
//
// Real scale means a 737 is ~3 px at zoom 12 and invisible further out, so far out the
// traffic shows as dots (MapLibre circle layers, fading out as the models take over).
// Only what's in view and big enough to see is drawn: the culling happens per instance
// on the CPU before upload. The 3D track (ballast, ties, rails) is built only close in
// (zoom ≥ 15), for the lines in view, and rebuilt as the view moves on.

import type { CustomLayerInterface, CustomRenderMethodInput, GeoJSONSource, Map as MlMap } from 'maplibre-gl';
import { GLSL_SPHERE, globeView, mul } from '../render/globe.ts';
import { GLSL_PBR } from '../render/pbr.ts';
import { GLSL_TRAFFIC_LIGHT, type Boxes, type SceneLight } from '../render/SceneLight.ts';
import { sunPosition } from '../level2/prep.ts';
import { M, MeshBuilder, type Mesh } from './mesh.ts';
import { aircraftMesh, gearHeight, livery, specOf } from './aircraft.ts';
import { carMesh, CARS } from './trains.ts';
import { SkinStore } from './skins.ts';
import { FlightFeed, poseAt, type AcPose, type Aircraft } from './flights.ts';
import { AmtrakFeed, carPoses, dist, pointAt, type CarPose, type Path } from './amtrak.ts';

const VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_nrm;
layout(location = 2) in float a_mat;
layout(location = 3) in vec3 a_off;    // mercator offset from the view origin (z: height)
layout(location = 4) in float a_mpm;   // mercator units per metre here
layout(location = 5) in vec3 a_rot;    // heading (cw from north), pitch, roll (rad)
layout(location = 6) in float a_scale;
layout(location = 7) in vec3 a_c0;
layout(location = 8) in vec3 a_c1;
layout(location = 9) in vec3 a_c2;
uniform mat4 u_flat;     // flat map: (mercator − origin) → clip
uniform mat4 u_sphere;   // globe: unit sphere → clip
uniform float u_globe;
uniform vec2 u_origin;   // the view origin, mercator
uniform vec3 u_eye;
uniform vec3 u_cam;      // the camera, in the flat frame (mercator − origin; z mercator)
uniform float u_pull;    // depth pull toward the camera (m)
uniform vec3 u_shift;    // added to every instance's offset (static sets stored in their own frame)
uniform vec3 u_tex;      // the track: xy the ground texture's offset (m) at the mesh origin, z 1 when it's on
uniform vec3 u_hubs[4];  // propeller hubs of this mesh (model frame)
uniform float u_spin;    // propeller angle (rad)
out vec3 v_n;
out vec3 v_col;
out vec3 v_pos;
flat out float v_mat;
out vec2 v_uv;           // ground texture coordinates (m east, north)
layout(location = 10) in vec2 a_st;  // where on its painted skin (below 0: not on it)
out vec2 v_st;
out vec3 v_w;            // metres from the model's middle
${GLSL_SPHERE}
vec3 orient(vec3 p, vec3 r) {
  float ch = cos(r.x), sh = sin(r.x), cp = cos(r.y), sp = sin(r.y), cr = cos(r.z), sr = sin(r.z);
  // roll about the forward axis, pitch about the right, then heading
  p = vec3(p.x * cr + p.z * sr, p.y, -p.x * sr + p.z * cr);
  p = vec3(p.x, p.y * cp - p.z * sp, p.y * sp + p.z * cp);
  return vec3(p.x * ch + p.y * sh, -p.x * sh + p.y * ch, p.z);
}
void main() {
  int m = int(a_mat + 0.5);
  vec3 pos = a_pos, nrm = a_nrm;
  if (m >= 12 && m < 16) {
    // a propeller: spin about its hub, around the model's forward axis (the hubs a
    // little out of step with each other)
    vec3 hub = u_hubs[m - 12];
    float a = u_spin + float(m - 12) * 0.9;
    float c = cos(a), s = sin(a);
    vec3 d = pos - hub;
    pos = hub + vec3(d.x * c - d.z * s, d.y, d.x * s + d.z * c);
    nrm = vec3(nrm.x * c - nrm.z * s, nrm.y, nrm.x * s + nrm.z * c);
  }
  vec3 w = orient(pos * a_scale, a_rot);      // metres east, north, up
  v_uv = pos.xy + u_tex.xy;
  v_st = a_st;
  v_w = w;
  v_n = orient(nrm, a_rot);
  v_mat = a_mat;
  v_col = m == 0 ? a_c0 : m == 1 ? a_c1 : m == 2 ? a_c2
        : m == 3 ? vec3(0.6, 0.62, 0.65) : m == 4 ? vec3(0.76, 0.78, 0.8) : m == 5 ? vec3(0.05, 0.06, 0.08)
        : m == 6 ? vec3(0.16, 0.17, 0.19) : m == 7 ? vec3(0.4, 0.38, 0.35) : m == 8 ? vec3(0.56, 0.55, 0.52)
        : m == 9 ? vec3(0.62, 0.6, 0.58) : m == 10 ? vec3(0.3, 0.22, 0.17) : m == 11 ? vec3(0.4, 0.35, 0.29)
        : m == 16 ? vec3(0.2, 0.21, 0.23) : m == 17 ? vec3(0.27, 0.26, 0.25) : m == 18 ? vec3(0.5, 0.47, 0.44)
        : m == 19 ? vec3(1.0, 0.96, 0.86) : m == 20 ? vec3(0.8, 0.06, 0.05) : vec3(0.11, 0.115, 0.12);
  vec3 off = a_off + u_shift + vec3(w.x, -w.y, w.z) * a_mpm;
  // Pulled toward the camera along its line of sight: the same place on screen, only
  // nearer in depth. MapLibre's terrain mesh is coarser than the elevation the track is
  // laid on, and would otherwise swallow it in places.
  if (u_pull > 0.0) {
    vec3 toCam = u_cam - off;
    float dc = length(toCam);
    off += toCam / max(dc, 1e-12) * min(u_pull * a_mpm, dc * 0.5);
  }
  v_pos = off;
  vec4 flatPos = u_flat * vec4(off, 1.0);
  if (u_globe <= 0.0) {
    gl_Position = flatPos;
    return;
  }
  vec3 S = mercToSphere(u_origin + off.xy, off.z / a_mpm);
  vec4 g = u_sphere * vec4(S, 1.0);
  if (dot(normalize(S), u_eye) < 1.0) g.z = 2.0 * g.w;
  gl_Position = mix(flatPos, g, u_globe);
}`;

// Physically based (src/render/pbr.ts): each material number has an albedo (the livery
// colours for paint), a roughness and a metalness. Paint is a smooth dielectric with a
// clear coat's reflectance, so liveries catch the sun and mirror the sky; nacelles and
// rail heads are bare metal; windows are glass; ballast, ties and earth are rough.
const FS = `#version 300 es
precision highp float;
in vec3 v_n;
in vec3 v_col;
in vec3 v_pos;
flat in float v_mat;
in vec2 v_uv;
uniform vec3 u_tex;
uniform sampler2D u_ballast;
in vec2 v_st;
in vec3 v_w;
uniform int u_skin;            // a train: its paint (src/traffic/trainPaint.ts)
uniform sampler2D u_skinC;     // colour · how solid (0: glass, the colour is the room behind it)
uniform sampler2D u_skinM;     // normal x, y · roughness · metalness
uniform vec3 u_sun;      // toward the sun (east, north, up)
uniform vec3 u_cam;      // the camera (flat frame)
uniform float u_globe;
out vec4 frag;
${GLSL_PBR}
#ifdef TRACED
uniform float u_mpm;
//TRACE
#endif
/** the ballast: a photographed crushed stone (CC0, ambientCG Rocks006), laid over 3.2 m
 *  (stones about twice their real size, so they still read at the closest zoom), with a
 *  larger pattern of lighter and darker patches so its repeats don't line up */
vec3 ballastAt(vec2 uv) {
  vec3 c = toLinear(texture(u_ballast, uv / 3.2).rgb);
  // (a little more contrast and a little less brown: ballast is grey crushed rock)
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = max(mix(vec3(0.075), mix(vec3(l), c, 0.7) * 1.15, 1.5), 0.005);
  float patches = dot(toLinear(texture(u_ballast, uv / 13.7 + 0.27).rgb), vec3(0.33));
  return c * mix(0.82, 1.2, smoothstep(0.03, 0.12, patches));
}
void main() {
  // (sampled first, in uniform control flow: inside a branch the mip level is undefined)
  vec3 bal = ballastAt(v_uv), balE = ballastAt(v_uv * 0.5 + 0.31);
  vec4 sc = texture(u_skinC, v_st), sm = texture(u_skinM, v_st);
  vec3 px = dFdx(v_w), py = dFdy(v_w);
  vec2 sx = dFdx(v_st), sy = dFdy(v_st);
  int m = int(v_mat + 0.5);
  // rotor and propeller discs: a screen-door blur you can see through
  if (m == 6 && mod(gl_FragCoord.x + gl_FragCoord.y, 3.0) < 1.5) discard;
  // a propeller's swept disc: fainter, the blades themselves are there too
  if (m == 16 && (mod(gl_FragCoord.x, 2.0) < 1.0 || mod(gl_FragCoord.y + floor(gl_FragCoord.x * 0.5), 4.0) >= 1.0)) discard;
  vec3 n = normalize(v_n);
  if (!gl_FrontFacing) n = -n;
  vec3 v = vec3(0.0, 0.0, 1.0);
  if (u_globe <= 0.0) {
    vec3 d = u_cam - v_pos;
    if (dot(d, d) > 0.0) v = normalize(vec3(d.x, -d.y, d.z));
  }
  Material mt;
  mt.albedo = toLinear(v_col);
  mt.f0 = vec3(0.04);
  mt.metal = 0.0;
  mt.rough = 0.5;
  mt.emit = vec3(0.0);
  mt.ao = 1.0;
  if (m <= 2) { mt.rough = 0.28; mt.f0 = vec3(0.05); }          // livery paint, clear coat
  else if (m == 3) { mt.metal = 1.0; mt.rough = 0.32; }           // nacelles: bare metal
  else if (m == 4) { mt.rough = 0.38; }                           // wings, roofs: grey paint
  else if (m == 5) { mt.albedo = vec3(0.012); mt.rough = 0.08; mt.f0 = vec3(0.05); } // glass, tyres
  else if (m == 6 || m == 16) { mt.rough = 0.7; }                 // blurred rotors
  else if (m == 7) {                                              // ballast
    mt.rough = 0.95;
    if (u_tex.z > 0.0) mt.albedo = bal;
  }
  else if (m == 8) { mt.rough = 0.88; }                           // concrete ties
  else if (m == 9) { mt.metal = 1.0; mt.rough = 0.2; }            // polished rail heads
  else if (m == 10) { mt.metal = 0.25; mt.rough = 0.85; }         // rusty web and foot
  else if (m == 11) {                                             // earth
    mt.rough = 1.0;
    // the ballast's fines washed down into the soil: the same stones, browner and darker
    if (u_tex.z > 0.0) mt.albedo = mix(balE, mt.albedo, 0.55) * vec3(0.95, 0.9, 0.8);
  }
  else if (m >= 12 && m < 16) { mt.metal = 0.7; mt.rough = 0.4; } // propellers
  else if (m == 17) { mt.metal = 0.15; mt.rough = 0.72; }         // bogies: paint and brake dust
  else if (m == 18) { mt.metal = 0.85; mt.rough = 0.42; }         // wheels
  else if (m == 19 || m == 20) { mt.rough = 0.1; }                // lamps
  // (a little self light at night, so the models still read against a dark map)
  float night = 1.0 - smoothstep(-0.1, 0.06, u_sun.z);
  mt.emit = mt.albedo * 0.025 * night;
  if (m == 19 || m == 20) mt.emit = mt.albedo * mix(0.5, 2.5, night);
  if (u_skin == 1 && v_st.x >= 0.0) {
    // the skin's bumps, in the frame its texture lies in on the surface
    vec2 size = vec2(textureSize(u_skinC, 0));
    vec3 a = cross(py, n), b = cross(n, px);
    vec3 T = a * sx.x * size.x + b * sy.x * size.x, B = a * sx.y * size.y + b * sy.y * size.y;
    float k = inversesqrt(max(max(dot(T, T), dot(B, B)), 1e-20));
    vec2 d = sm.xy * (255.0 / 127.0) - (128.0 / 127.0);
    n = normalize(n * sqrt(max(1.0 - dot(d, d), 0.05)) + (T * d.x + B * d.y) * k);
    float glass = 1.0 - sc.a;
    vec3 c = toLinear(sc.rgb);
    mt.albedo = c * mix(1.0 + 0.25 * sm.w, 0.06, glass);
    mt.rough = sm.z;
    mt.metal = sm.w * (1.0 - glass);
    mt.f0 = vec3(mix(0.045, 0.09, glass)); // (coach glass is tinted and coated)
    mt.emit = c * (0.025 * night * (1.0 - glass) + glass * mix(0.05, 1.6, night));
  }
#ifdef TRACED
  vec3 lit = pbrDisplay(tracedShade(mt, n, v, u_sun, vec3(v_pos.x, -v_pos.y, v_pos.z) / u_mpm));
#else
  vec3 lit = pbrDisplay(pbrShade(mt, n, v, u_sun));
#endif
  // (trains: graded as the buildings round them are, a little less colourful than life)
  if (u_skin == 1) lit = mix(vec3(dot(lit, vec3(0.2126, 0.7152, 0.0722))), lit, 0.8);
  frag = vec4(lit, 1.0);
}`;

// …and with its light traced through the scene around it (src/render/SceneLight.ts), whose
// own sun it takes
const FS_TRACED = FS.replace('\n', '\n#define TRACED\n').replace('uniform vec3 u_sun;', '').replace('//TRACE', () => GLSL_TRAFFIC_LIGHT);

const INST = 17; // floats per instance
const RAIL_ZOOM = 15;
const TIE_ZOOM = 16.3;
const TIE_GAP = 0.61; // m, concrete ties at 24 in
const RAIL_TOP = 0.7; // m above the ground: ballast, tie, rail
/** on Google's surface, whose photographs have the bed and ties: rails alone, this far down */
const SUNK = 0.45;
// the track's grade: the ground along the line averaged over ±SETTLE_N samples
// SETTLE_STEP apart (so a dip in the elevation data becomes an embankment)
const SETTLE_STEP = 8;
/** heights with roofs and trees in them: a line climbs no steeper than ROOF_RISE a sample, looked for over ROOF_N; a jump of ROOF_JUMP (m) is up onto something else */
const ROOF_RISE = 0.24, ROOF_N = 90, ROOF_JUMP = 2.5;
/** the 3D track's reach from the view (m): ballast out to RAIL_FAR, rails within RAIL_NEAR, ties within TIE_REACH */
const RAIL_FAR = 3000;
const RAIL_NEAR = 900;
const TIE_REACH = 500;
/** the track index's cell (deg), and segment ids: line × SEG_SPAN + segment */
const CELL = 0.02;
const SEG_SPAN = 1 << 20;
const SETTLE_N = 6;

interface Draw {
  mesh: Mesh;
  vao: WebGLVertexArrayObject;
  vbo: WebGLBuffer;
  ibo: WebGLBuffer;
  sbo?: WebGLBuffer;
  inst: Float32Array;
  n: number;
  /** instances uploaded once (and shifted with u_shift), not every frame */
  fixed?: boolean;
  /** how many instances the buffer holds (fixed sets: -1 when they need uploading) */
  up?: number;
  shift?: [number, number, number];
}

const merc = (lon: number, lat: number): [number, number] => {
  const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
  return [(lon + 180) / 360, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)];
};
/** mercator → lon, lat */
const unmerc = (x: number, y: number): [number, number] => [x * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI];
/** the earth's circumference as MapLibre takes it (mean radius): heights have to match its terrain */
const EARTH = 2 * Math.PI * 6371008.8;
/** mercator units per metre at a latitude */
const mpmAt = (lat: number) => 1 / (EARTH * Math.cos((lat * Math.PI) / 180));

export class TrafficLayer implements CustomLayerInterface {
  readonly id = 'traffic';
  /** off while a video is made (src/export) */
  hidden = false;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;
  readonly flights = new FlightFeed();
  readonly amtrak = new AmtrakFeed();
  onStatus: (() => void) | null = null;

  private map?: MlMap;
  private gl?: WebGL2RenderingContext;
  private prog?: WebGLProgram;
  private traced?: WebGLProgram | null;
  private loc = new Map<string, WebGLUniformLocation | null>();
  private tracedLoc = new Map<string, WebGLUniformLocation | null>();
  /** the light traced through the map, when it's on */
  light: SceneLight | null = null;
  /** heights from elsewhere than MapLibre's terrain (Google's cities), roofs, trees and all */
  ground: ((lon: number, lat: number) => number | null) | null = null;
  /** …counted from the ellipsoid; the map's own zero is this high there now (it moves with the view) */
  zero: () => number = () => 0;
  private get datum(): number {
    return this.ground ? this.zero() : 0;
  }
  private get railTop(): number {
    return this.ground ? RAIL_TOP - SUNK : RAIL_TOP;
  }
  private draws = new Map<string, Draw>();
  private flightsOn = false;
  private trainsOn = false;
  private markerAt = 0;
  private railKey = '';
  /** the 3D track: its mesh, tie instances, frame, and points of ground it was laid on (lon, lat, z) */
  private rail: { mesh: Mesh; ties: Float32Array; ox: number; oy: number; mpm: number; checks: Float64Array; tex: [number, number] } | null = null;
  /** the track's grade along each route path, by SETTLE_STEP index (see gradeAt) */
  private grades = new WeakMap<Path, { gen: string; raw: Map<number, number>; z: Map<number, number> }>();
  /** the track's segments by 0.02° cell, so a build only looks at the lines near it */
  /** the ballast texture (null until loaded) */
  private ballast: WebGLTexture | null = null;
  /** the trains' paint */
  private skins: SkinStore | null = null;
  /** its detail: a full size texture, or a half (for skins made from then on) */
  set skinScale(v: number) {
    this.scale = v;
    if (this.skins) this.skins.scale = v;
  }
  private scale = 1;
  private railIndex: { lines: [number, number][][]; cells: Map<string, number[]> } | null = null;
  private checkAt = 0;
  private railBuilt = 0;
  private netOn3D = false;
  private demGen = 0;
  /** where each train was when last worked out */
  private farOff = new Map<string, { x: number; y: number; at: number }>();

  constructor() {
    this.flights.onChange = () => this.onStatus?.();
    this.amtrak.onChange = () => {
      this.onStatus?.();
      this.updateNetwork();
      this.map?.triggerRepaint();
    };
  }

  setFlights(on: boolean) {
    this.flightsOn = on;
    if (!on && this.followed?.k === 'a') this.unfollow();
    // where to look first, before the first poll
    if (on) this.updateCentre();
    this.flights.setOn(on);
    this.changed();
  }
  setTrains(on: boolean) {
    this.trainsOn = on;
    if (!on && this.followed?.k === 't') this.unfollow();
    this.amtrak.setOn(on);
    this.updateNetwork();
    this.changed();
  }
  private markerTimer = 0;
  private changed() {
    this.updateMarkers(true);
    // the dots move on even while nothing else repaints the map
    clearInterval(this.markerTimer);
    if (this.flightsOn || this.trainsOn) this.markerTimer = window.setInterval(() => this.updateMarkers(), 1000);
    this.map?.triggerRepaint();
  }

  onAdd(map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    this.map = map;
    this.gl = gl as WebGL2RenderingContext;
    this.prog = program(this.gl, VS, FS);
    this.traced = undefined;
    this.loc.clear();
    this.tracedLoc.clear();
    this.placedAt = null;
    this.skins = new SkinStore(this.gl, () => map.triggerRepaint());
    this.skins.scale = this.scale;
    this.loadBallast();
    this.draws.clear();
    this.rail = null;
    this.railKey = '';
    map.on('moveend', this.updateCentre);
    map.on('sourcedata', this.onSource);
    this.ensureMapLayers();
  }

  private loadBallast() {
    const g = this.gl!;
    this.ballast = null;
    const img = new Image();
    img.onload = () => {
      if (this.gl !== g) return;
      const t = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D, t);
      g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
      g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGB, g.RGB, g.UNSIGNED_BYTE, img);
      g.generateMipmap(g.TEXTURE_2D);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.REPEAT);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.REPEAT);
      const an = g.getExtension('EXT_texture_filter_anisotropic');
      if (an) g.texParameterf(g.TEXTURE_2D, an.TEXTURE_MAX_ANISOTROPY_EXT, 8);
      g.bindTexture(g.TEXTURE_2D, null);
      this.ballast = t;
      this.map?.triggerRepaint();
    };
    img.src = `${import.meta.env.BASE_URL}textures/ballast.jpg`;
  }

  onRemove() {
    this.map?.off('moveend', this.updateCentre);
    if (this.gl && this.ballast) this.gl.deleteTexture(this.ballast);
    this.ballast = null;
    this.map?.off('sourcedata', this.onSource);
    const g = this.gl;
    if (g) for (const d of this.draws.values()) {
      g.deleteVertexArray(d.vao);
      g.deleteBuffer(d.vbo);
      g.deleteBuffer(d.ibo);
    }
    this.draws.clear();
  }

  /** the dots and the network line, MapLibre layers under this one (re-added after a style switch) */
  ensureMapLayers() {
    const map = this.map;
    if (!map) return;
    const empty = { type: 'FeatureCollection' as const, features: [] };
    if (!map.getSource('amtrak-net')) map.addSource('amtrak-net', { type: 'geojson', data: empty, tolerance: 0.3 });
    if (!map.getSource('traffic-pts')) map.addSource('traffic-pts', { type: 'geojson', data: empty });
    const before = map.getLayer(this.id) ? this.id : undefined;
    if (!map.getLayer('amtrak-net'))
      map.addLayer(
        {
          id: 'amtrak-net',
          type: 'line',
          source: 'amtrak-net',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: {
            'line-color': '#8fb4ff',
            'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 4, 0.8, 10, 1.6, 15, 3, 17, 5],
            // the 3D track takes over close in (it ends a few km out: faintly beyond)
            'line-opacity': this.netOpacity(),
          },
        },
        before,
      );
    if (!map.getLayer('traffic-pts'))
      map.addLayer(
        {
          id: 'traffic-pts',
          type: 'circle',
          source: 'traffic-pts',
          paint: {
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, ['case', ['==', ['get', 'k'], 't'], 3.2, 2], 10, ['case', ['==', ['get', 'k'], 't'], 5, 3.5]],
            'circle-color': ['case', ['==', ['get', 'k'], 't'], '#8fb4ff', '#ffffff'],
            'circle-stroke-color': '#0b0d12',
            'circle-stroke-width': 1,
            // the models take over as they get big enough to see. Aircraft come from a
            // 250 nm circle around the view: shown once the view is about that small,
            // not as a lone disc of dots in a national view.
            'circle-opacity': ['interpolate', ['linear'], ['zoom'], 5, ['case', ['==', ['get', 'k'], 't'], 1, 0], 6.2, 1, 11, 1, 13.5, 0],
            'circle-stroke-opacity': ['interpolate', ['linear'], ['zoom'], 5, ['case', ['==', ['get', 'k'], 't'], 1, 0], 6.2, 1, 11, 1, 13.5, 0],
          },
        },
        before,
      );
    this.updateNetwork();
    this.updateMarkers(true);
  }

  /** (over Google's hills and cuts a flat line would run in and out of the ground: the 3D rails take over there) */
  private netOpacity(): ['interpolate', ['linear'], ['zoom'], ...number[]] {
    return this.ground ? ['interpolate', ['linear'], ['zoom'], 4, 0.55, 13, 0.6, 14.6, 0] : ['interpolate', ['linear'], ['zoom'], 4, 0.55, 14.5, 0.7, 16, 0.3];
  }
  private demTimer = 0;
  /** how much hills are exaggerated; 0: the map is flat */
  private hills(): number {
    return this.ground ? 1 : (this.map?.getTerrain()?.exaggeration ?? (this.map?.getTerrain() ? 1 : 0));
  }
  /** the ground's height (m); null: not known yet */
  private groundAt(lon: number, lat: number): number | null {
    const z = this.rawAt(lon, lat);
    return z === null ? null : z - this.datum;
  }
  private rawAt(lon: number, lat: number): number | null {
    return this.ground ? this.ground(lon, lat) : (this.map!.queryTerrainElevation([lon, lat]) ?? null);
  }
  /** the lowest there is close by either side of a line from a to b (m); NaN: not known */
  private beside(aLon: number, aLat: number, bLon: number, bLat: number): number {
    const k = Math.cos((aLat * Math.PI) / 180), dx = (bLon - aLon) * k, dy = bLat - aLat, l = Math.hypot(dx, dy) || 1;
    let low = NaN;
    for (const m of [-14, -7, 7, 14]) {
      const q = m / 111320 / l, z = this.rawAt(aLon - (dy * q) / k, aLat + dx * q);
      if (z !== null && !(low <= z)) low = z;
    }
    return low;
  }
  /** it may have changed: the track goes down afresh (once it settles) */
  groundMoved() {
    if (this.map?.getLayer('amtrak-net') && this.netOn3D !== !!this.ground) {
      this.netOn3D = !!this.ground;
      this.map.setPaintProperty('amtrak-net', 'line-opacity', this.netOpacity());
    }
    if (!this.trainsOn) return;
    // (one's due already. Not put off by every tile: following a train they never stop coming,
    // and it would ride at the height of the first, coarse ones)
    if (this.demTimer) return;
    this.demTimer = window.setTimeout(() => {
      this.demTimer = 0;
      this.demGen++;
      this.map?.triggerRepaint();
    }, 400);
  }
  private onSource = (e: { sourceId?: string; tile?: unknown }) => {
    // terrain tiles arrived under the 3D track: rebuild it on them (once they settle)
    if (e.sourceId === 'dem' && e.tile) this.groundMoved();
  };

  private updateCentre = () => {
    const map = this.map;
    if (!map) return;
    const c = map.getCenter();
    const b = map.getBounds();
    const corner = Math.max(dist(c.lng, c.lat, b.getWest(), b.getNorth()), dist(c.lng, c.lat, b.getEast(), b.getSouth()));
    this.flights.centre = { lon: c.lng, lat: c.lat, nm: (corner / 1852) * 1.1 };
  };

  private updateNetwork() {
    const src = this.map?.getSource('amtrak-net') as GeoJSONSource | undefined;
    if (!src) return;
    const lines = this.trainsOn ? this.amtrak.trackLines : null;
    src.setData({
      type: 'FeatureCollection',
      features: lines ? [{ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: lines } }] : [],
    });
  }

  private updateMarkers(force = false) {
    const map = this.map;
    const now = Date.now();
    if (!map || (!force && now - this.markerAt < 1000)) return;
    this.markerAt = now;
    const src = map.getSource('traffic-pts') as GeoJSONSource | undefined;
    if (!src) return;
    const f: GeoJSON.Feature[] = [];
    if (this.flightsOn)
      for (const a of this.flights.aircraft.values()) {
        const p = poseAt(a, now);
        f.push({ type: 'Feature', properties: { k: 'a', id: a.hex }, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } });
      }
    if (this.trainsOn)
      for (const t of this.amtrak.trains.values()) {
        const c = carPoses(t, now)[0];
        if (c) f.push({ type: 'Feature', properties: { k: 't', id: t.id }, geometry: { type: 'Point', coordinates: [c.lon, c.lat] } });
      }
    src.setData({ type: 'FeatureCollection', features: f });
  }

  /** what's under a click: a description for a popup (HTML; the feeds' text escaped) */
  describe(kind: string, id: string): string | null {
    if (kind === 'a') {
      const a = this.flights.aircraft.get(id);
      if (!a) return null;
      const alt = a.ground ? 'on the ground' : `${Math.round(a.alt / 0.3048 / 100) * 100} ft`;
      const drawn = a.model !== a.type ? ` (drawn as ${esc(a.model)})` : '';
      return `<b>${esc(a.callsign || a.hex.toUpperCase())}</b> · ${esc(a.type || 'unknown type')}${drawn}${a.reg ? ` · ${esc(a.reg)}` : ''}<br>${alt} · ${Math.round(a.gs / 0.514444)} kt`;
    }
    const t = this.amtrak.trains.get(id);
    if (!t) return null;
    return `<b>Amtrak ${esc(t.num)}</b> · ${esc(t.route)}${t.dest ? ` to ${esc(t.dest)}` : ''}<br>${Math.round(t.v / 0.44704)} mph · drawn with the route's usual consist (${t.consist.cars.length} cars)`;
  }

  /** the nearest live train to a point: its id, a label, and where it is now */
  nearestTrain(lon: number, lat: number): { id: string; label: string; lon: number; lat: number; m: number } | null {
    const now = Date.now();
    let best: { id: string; label: string; lon: number; lat: number; m: number } | null = null;
    for (const t of this.amtrak.trains.values()) {
      // trains off the route data aren't drawn, so can't be followed
      const c = carPoses(t, now)[0];
      if (!c) continue;
      const m = dist(lon, lat, c.lon, c.lat);
      if (!best || m < best.m) best = { id: t.id, label: `Amtrak ${t.num}`, lon: c.lon, lat: c.lat, m };
    }
    return best;
  }

  /** the nearest of these aircraft to a point (airborne ones first: they're what's tracked) */
  static nearestAircraft(list: Iterable<Aircraft>, lon: number, lat: number): { a: Aircraft; m: number; label: string } | null {
    const now = Date.now();
    let best: { a: Aircraft; m: number; label: string } | null = null;
    for (const a of list) {
      const p = poseAt(a, now);
      // a parked aircraft is only chosen when there's nothing in the air within 5 km more
      const m = dist(lon, lat, p.lon, p.lat) + (a.ground ? 5000 : 0);
      if (!best || m < best.m)
        best = { a, m, label: a.callsign || a.hex.toUpperCase() };
    }
    if (best?.a.ground) best.m -= 5000;
    return best;
  }

  /** an aircraft's drawn height (m): with exaggerated terrain, its height above the ground is kept */
  private heightOf(a: Aircraft, p: AcPose): number {
    const exag = this.hills();
    const gnd = exag ? (this.groundAt(p.lon, p.lat) ?? 0) : 0;
    return a.ground ? gnd + gearHeight(a.model) : exag ? p.alt + gnd - gnd / exag : p.alt;
  }

  // ---- following an aircraft or train with the camera
  //
  // The camera itself is placed a chase distance behind the target, along the view's
  // bearing and pitch (which the user can still turn), and MapLibre works out the map
  // centre where that line of sight meets the ground. The centre must stay on the
  // ground: an earlier version lifted it to the aircraft (center elevation), and
  // MapLibre's tile level of detail then breaks (acos of a ratio over 1 → NaN) and
  // requests full-detail tiles to the horizon, thousands per source, until the page
  // runs out of memory.
  private followed: { k: string; id: string } | null = null;
  private frameT = 0;
  private raf = 0;
  /** camera distance from the target (m); the wheel changes it while following */
  private chase = 200;

  /** keep the camera on an aircraft ('a', hex) or train ('t', id); dragging the map lets go */
  follow(k: string, id: string) {
    const map = this.map;
    if (!map) return;
    this.unfollow();
    this.followed = { k, id };
    const a = k === 'a' ? this.flights.aircraft.get(id) : undefined;
    const size = a ? Math.max(specOf(a.model).L, specOf(a.model).S) : 60;
    this.chase = k === 'a' ? size * 3 + 40 : 140;
    if (map.getPitch() < 45) map.jumpTo({ pitch: 62 });
    // the wheel moves the camera in and out instead of zooming the map
    map.scrollZoom.disable();
    map.getCanvasContainer().addEventListener('wheel', this.onWheel, { passive: false });
    map.once('dragstart', this.unfollow);
    window.addEventListener('keydown', this.onKey);
    cancelAnimationFrame(this.raf);
    const D = Math.PI / 180, R = 6371008.8;
    const tick = () => {
      if (!this.followed) return;
      const t = Date.now();
      const at = this.targetAt(t);
      if (!at) return this.unfollow();
      this.frameT = t;
      const bearing = map.getBearing(), pitch = Math.max(5, map.getPitch());
      // MapLibre's near clip plane sits at about 1/75 of the camera's distance to the
      // ground centre; high up, that distance is long, so the camera has to hang back
      // further or the target is clipped away
      const agl = at.h - (this.hills() ? (this.groundAt(at.lon, at.lat) ?? 0) : 0);
      const toGround = Math.max(100, agl) / Math.max(0.15, Math.cos(pitch * D));
      const chase = Math.max(this.chase, toGround / 55);
      const horiz = chase * Math.sin(pitch * D), up = chase * Math.cos(pitch * D);
      const lon = at.lon - (Math.sin(bearing * D) * horiz) / (R * D * Math.cos(at.lat * D));
      const lat = at.lat - (Math.cos(bearing * D) * horiz) / (R * D);
      map.jumpTo(map.calculateCameraOptionsFromCameraLngLatAltRotation([lon, lat], at.h + up, bearing, pitch));
      this.raf = requestAnimationFrame(tick);
    };
    tick();
  }

  unfollow = () => {
    if (!this.followed) return;
    this.followed = null;
    this.frameT = 0;
    cancelAnimationFrame(this.raf);
    const map = this.map;
    if (!map) return;
    map.off('dragstart', this.unfollow);
    map.getCanvasContainer().removeEventListener('wheel', this.onWheel);
    window.removeEventListener('keydown', this.onKey);
    map.scrollZoom.enable();
  };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const k = Math.exp(Math.max(-1, Math.min(1, e.deltaY / 300)));
    this.chase = Math.max(15, Math.min(20000, this.chase * k));
  };

  private onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') this.unfollow();
  };

  private targetAt(t: number): { lon: number; lat: number; h: number } | null {
    const f = this.followed!;
    if (f.k === 'a') {
      const a = this.flights.aircraft.get(f.id);
      if (!a || !this.flightsOn) return null;
      const p = poseAt(a, t);
      return { lon: p.lon, lat: p.lat, h: this.heightOf(a, p) };
    }
    const tr = this.amtrak.trains.get(f.id);
    if (!tr || !this.trainsOn) return null;
    const cars = carPoses(tr, t);
    const c = cars[Math.min(1, cars.length - 1)];
    if (!c) return null;
    const [zF, zB] = this.bogieZ(c);
    return { lon: c.lon, lat: c.lat, h: (zF + zB) / 2 + this.railTop + 2.5 };
  }

  /**
   * The track's height (m) under a car's front and rear bogies, worked out the way the
   * 3D track's is (see settle): the ground along the line, smoothed into a grade, and
   * never below the ground itself.
   */
  private bogieZ(car: CarPose): [number, number] {
    const exag = this.hills();
    if (!exag) return [0, 0];
    const path = car.path;
    if (!path) return [this.groundAt(car.f.lon, car.f.lat) ?? 0, this.groundAt(car.b.lon, car.b.lat) ?? 0];
    const d = this.datum;
    return [this.gradeAt(path, car.sF, exag) - d, this.gradeAt(path, car.sB, exag) - d];
  }

  /**
   * The track's height (m) at distance s along a path: the grade (see settle) worked out
   * at points SETTLE_STEP apart along it and kept, between them interpolated. Worked out
   * afresh every frame it took 25 terrain lookups per bogie: hundreds a frame with a
   * few trains in view, more than everything else the layer does.
   */
  private gradeAt(path: Path, s: number, exag: number): number {
    const gen = `${this.demGen},${exag}`;
    let c = this.grades.get(path);
    if (!c || c.gen !== gen) this.grades.set(path, (c = { gen, raw: new Map(), z: new Map() }));
    const cache = c, solid = !!this.ground, W = 2 * SETTLE_N + (solid ? ROOF_N : 0);
    const raw = (k: number) => {
      let v = cache.raw.get(k);
      if (v === undefined) {
        const p = pointAt(path, k * SETTLE_STEP);
        const z = this.rawAt(p.lon, p.lat);
        // (not loaded yet: not kept, asked again next time)
        // (Google's say when more has come: see groundMoved)
        if (z === null) {
          if (solid) cache.raw.set(k, NaN);
          return solid ? NaN : this.datum;
        }
        cache.raw.set(k, (v = z));
      }
      return v;
    };
    const graded = (k: number) => {
      let v = cache.z.get(k);
      if (v === undefined) {
        const seq = new Array<number>(2 * W + 1);
        let all = true;
        for (let d = -W; d <= W; d++) {
          seq[d + W] = raw(k + d);
          if (!cache.raw.has(k + d)) all = false;
        }
        v = settleSeq(seq, solid, (i) => {
          const a = pointAt(path, (k + i - W) * SETTLE_STEP), b = pointAt(path, (k + i - W + 1) * SETTLE_STEP);
          return this.beside(a.lon, a.lat, b.lon, b.lat);
        })[W];
        if (Number.isNaN(v)) return this.datum;
        if (all) cache.z.set(k, v);
      }
      return v;
    };
    const f = s / SETTLE_STEP, k0 = Math.floor(f);
    const a = graded(k0), b = graded(k0 + 1);
    return a + (b - a) * (f - k0);
  }


  /**
   * What's in view, placed for this frame. Asked for by the light under everything
   * (boxes) before this layer's own turn comes, so both show the same moment.
   */
  private placedAt: { args: CustomRenderMethodInput; drawn: number; now: number; cam: [number, number, number] | null; flat: Float64Array; ox: number; oy: number } | null = null;
  private place(g: WebGL2RenderingContext, args: CustomRenderMethodInput) {
    const map = this.map!;
    // following: the time the camera was placed for, so the target sits still on screen
    const now = this.followed && this.frameT ? this.frameT : Date.now();
    const gv = globeView(args);
    const c = map.getCenter();
    const [ox, oy] = merc(c.lng, c.lat);
    // (mercator − origin) → clip, in double precision
    const T = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ox, oy, 0, 1];
    const flat = mul(gv.flat, T);
    // the camera in the flat frame: where the matrix's x, y and w rows are all zero
    const cam = gv.t > 0 ? null : eyeOf(flat);
    const zoom = map.getZoom();
    const terr = !!this.hills();
    const ground = (lon: number, lat: number) => (terr ? (this.groundAt(lon, lat) ?? 0) : 0);
    // metres per screen pixel at the centre (the culling's size test)
    const mppC = (EARTH * Math.cos((c.lat * Math.PI) / 180)) / (512 * 2 ** zoom);
    const w0 = flat[15] || 1; // w at the origin (the view centre)

    // CPU culling: inside the view (with a margin) and at least ~0.5 px long. On the
    // globe (zoomed far out) only the size test: nothing real-scale shows there anyway.
    const visible = (mx: number, my: number, z: number, len: number) => {
      if (gv.t > 0) return len / mppC > 0.5;
      const x = mx - ox, y = my - oy;
      const cx = flat[0] * x + flat[4] * y + flat[8] * z + flat[12];
      const cy = flat[1] * x + flat[5] * y + flat[9] * z + flat[13];
      const cwv = flat[3] * x + flat[7] * y + flat[11] * z + flat[15];
      if (cwv <= 0) return false;
      // its size on screen: perspective shrinks it with depth (w)
      const lenPx = len / (mppC * (cwv / w0));
      const m = 1.1 + (lenPx / Math.max(map.getCanvas().clientWidth, 1)) * 2;
      return lenPx > 0.5 && Math.abs(cx / cwv) < m && Math.abs(cy / cwv) < m;
    };

    for (const d of this.draws.values()) d.n = 0;
    const push = (key: string, mesh: () => Mesh, mx: number, my: number, h: number, lat: number, rot: [number, number, number], cols: number[][]) => {
      let d = this.draws.get(key);
      if (!d) this.draws.set(key, (d = this.makeDraw(g, mesh())));
      if ((d.n + 1) * INST > d.inst.length) {
        const n = new Float32Array(d.inst.length * 2);
        n.set(d.inst);
        d.inst = n;
      }
      const mpm = mpmAt(lat);
      const o = d.n * INST;
      const I = d.inst;
      I[o] = mx - ox;
      I[o + 1] = my - oy;
      I[o + 2] = h * mpm;
      I[o + 3] = mpm;
      I[o + 4] = rot[0];
      I[o + 5] = rot[1];
      I[o + 6] = rot[2];
      I[o + 7] = 1;
      for (let k = 0; k < 3; k++) for (let q = 0; q < 3; q++) I[o + 8 + k * 3 + q] = cols[k][q];
      d.n++;
    };

    // nothing real-scale shows farther off than this (30 km, and as far again as the camera is high)
    const reach = (30000 + (cam ? Math.hypot(cam[0], cam[1], cam[2]) * 8 : 1e6 * mpmAt(c.lat)) / mpmAt(c.lat)) * mpmAt(c.lat);
    let drawn = 0;
    const D = Math.PI / 180;
    if (this.flightsOn) {
      for (const a of this.flights.aircraft.values()) {
        const p = poseAt(a, now);
        const [mx, my] = merc(p.lon, p.lat);
        const sp = specOf(a.model);
        const len = Math.max(sp.L, sp.S);
        // a first cut at sea level, before asking the terrain
        if (gv.t === 0 && !visible(mx, my, p.alt * mpmAt(p.lat), len) && !visible(mx, my, 0, len)) continue;
        const h = this.heightOf(a, p);
        if (!visible(mx, my, h * mpmAt(p.lat), len)) continue;
        push('a:' + a.model, () => aircraftMesh(a.model), mx, my, h, p.lat, [p.heading * D, p.pitch, p.roll], livery(a.callsign));
        drawn++;
      }
    }
    if (this.trainsOn) {
      for (const t of this.amtrak.trains.values()) {
        // (most are nowhere near: those are only looked for now and then)
        const far = this.farOff.get(t.id);
        if (far && gv.t === 0 && now - far.at < 4000 && now >= far.at && Math.hypot(far.x - ox, far.y - oy) > reach) continue;
        const cars = carPoses(t, now);
        if (!cars.length) continue;
        // the whole train culled at once, by its middle and length
        const mid = cars[cars.length >> 1];
        const [mmx, mmy] = merc(mid.lon, mid.lat);
        this.farOff.set(t.id, { x: mmx, y: mmy, at: now });
        if (gv.t === 0 && Math.hypot(mmx - ox, mmy - oy) > reach) continue;
        const z = ground(mid.lon, mid.lat) * mpmAt(mid.lat);
        if (!visible(mmx, mmy, z, t.length)) continue;
        for (const car of cars) {
          const [mx, my] = merc(car.lon, car.lat);
          const spec = CARS[car.kind];
          const cols = [spec.tone, spec.tone, spec.tone];
          // on its bogies: the height between them, tilted up or down the grade
          const [zF, zB] = this.bogieZ(car);
          const pitch = Math.atan2(zF - zB, 2 * car.bo);
          push('c:' + car.kind, () => carMesh(car.kind), mx, my, (zF + zB) / 2 + this.railTop, car.lat, [car.heading * D, pitch, 0], cols);
          drawn++;
        }
      }
      // the 3D track close in
      if (zoom >= RAIL_ZOOM && gv.t === 0) {
        if (terr) this.checkRailGround();
        // where the camera stands, on the ground (lon, lat)
        const camLL = cam ? unmerc(cam[0] + ox, cam[1] + oy) : ([c.lng, c.lat] as [number, number]);
        this.ensureRail(g, zoom, terr, camLL, [c.lng, c.lat]);
        const r = this.rail;
        if (r) {
          let d = this.draws.get('rail');
          if (!d || d.mesh !== r.mesh) {
            if (d) this.dropDraw(g, d);
            this.draws.set('rail', (d = this.makeDraw(g, r.mesh)));
          }
          d.inst.fill(0, 0, INST);
          d.inst[0] = r.ox - ox;
          d.inst[1] = r.oy - oy;
          d.inst[2] = -this.datum * r.mpm;
          d.inst[3] = r.mpm;
          d.inst[7] = 1;
          d.n = 1;
          // the ties: built with the track (near the camera), uploaded once and shifted
          // to this frame's origin
          let td = this.draws.get('ties');
          if (zoom >= TIE_ZOOM && r.ties.length) {
            if (!td) this.draws.set('ties', (td = this.makeDraw(g, tieMesh())));
            td.fixed = true;
            if (td.inst !== r.ties) {
              td.inst = r.ties;
              td.up = -1;
            }
            // (counts are reset every frame; the buffer only when the set changes)
            td.n = r.ties.length / INST;
            td.shift = [r.ox - ox, r.oy - oy, 0];
          }
        }
      }
    }

    return (this.placedAt = { args, drawn, now, cam, flat, ox, oy });
  }

  /**
   * The vehicles near the view as boxes, for the light to trace: a car is one, an aircraft
   * a body, two wings, a tailplane and a fin. Metres from `origin` (x east, y north).
   */
  boxes(g: WebGL2RenderingContext, args: CustomRenderMethodInput, origin: [number, number], mpm: number): Boxes | null {
    if (!this.map || !this.prog || this.hidden || (!this.flightsOn && !this.trainsOn)) return null;
    const at = this.place(g, args);
    const dx = (at.ox - origin[0]) / mpm, dy = (origin[1] - at.oy) / mpm;
    const list: { d: number; key: string; I: Float32Array; o: number }[] = [];
    for (const [key, dr] of this.draws) {
      if (key[1] !== ':') continue;
      for (let i = 0; i < dr.n; i++) {
        const o = i * INST;
        list.push({ d: Math.hypot(dr.inst[o], dr.inst[o + 1], dr.inst[o + 2]) / mpm, key, I: dr.inst, o });
      }
    }
    if (!list.length) return null;
    // (the nearest; far or high up they'd cast nothing that shows)
    list.sort((a, b) => a.d - b.d);
    const out: number[] = [];
    for (const { d, key, I, o } of list) {
      if (d > 4000 || out.length >= 44 * 16) break;
      const pos = [I[o] / mpm + dx, -I[o + 1] / mpm + dy, I[o + 2] / I[o + 3]];
      // the model's axes in the world: what the shader's orient() does to each
      const ch = Math.cos(I[o + 4]), sh = Math.sin(I[o + 4]), cp = Math.cos(I[o + 5]), sp = Math.sin(I[o + 5]), cr = Math.cos(I[o + 6]), sr = Math.sin(I[o + 6]);
      const turn = (x: number, y: number, z: number): [number, number, number] => {
        const x1 = x * cr + z * sr, z1 = -x * sr + z * cr;
        const y2 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
        return [x1 * ch + y2 * sh, -x1 * sh + y2 * ch, z2];
      };
      const body = [I[o + 8], I[o + 9], I[o + 10]].map((v) => v ** 2.2);
      const grey = [0.5, 0.53, 0.56];
      // a box: its middle and its three half edges (model frame; they needn't be square to each other)
      const box = (m: number[], a: number[], b: number[], c: number[], col: number[]) => {
        const M = turn(m[0], m[1], m[2]).map((v, i) => v + pos[i]);
        const [A, B, C] = [a, b, c].map((v) => turn(v[0], v[1], v[2]));
        const cx = (p: number[], q: number[]) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
        const bc = cx(B, C), det = A[0] * bc[0] + A[1] * bc[1] + A[2] * bc[2];
        if (Math.abs(det) < 1e-6) return;
        for (const r of [bc, cx(C, A), cx(A, B)]) {
          const k = r.map((v) => v / det);
          out.push(k[0], k[1], k[2], -(k[0] * M[0] + k[1] * M[1] + k[2] * M[2]));
        }
        out.push(col[0], col[1], col[2], 0);
      };
      if (key[0] === 'c') {
        const s = CARS[key.slice(2) as keyof typeof CARS];
        box([0, 0, (s.z0 + s.z1) / 2], [s.W / 2, 0, 0], [0, s.L / 2, 0], [0, 0, (s.z1 - s.z0) / 2], body);
      } else for (const b of aircraftBoxes(key.slice(2))) box(b[0], b[1], b[2], b[3], b[4] ? body : grey);
    }
    return { data: new Float32Array(out), n: out.length / 16 };
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput) {
    const g = gl as WebGL2RenderingContext;
    const map = this.map;
    if (!map || !this.prog || this.hidden || (!this.flightsOn && !this.trainsOn)) return;
    this.updateMarkers();
    const at = this.placedAt?.args === args ? this.placedAt : this.place(g, args);
    this.placedAt = null;
    const { drawn, now, cam, flat, ox, oy } = at;
    const gv = globeView(args);
    const c = map.getCenter();
    const D = Math.PI / 180;

    // ---- draw
    let prog = this.prog, loc = this.loc;
    if (this.light && this.light.lights) {
      if (this.traced === undefined)
        try {
          this.traced = program(g, VS, FS_TRACED);
        } catch (e) {
          console.error('traced traffic', e);
          this.traced = null;
        }
      if (this.traced) (prog = this.traced), (loc = this.tracedLoc);
    }
    g.useProgram(prog);
    const U = (n: string) => {
      if (!loc.has(n)) loc.set(n, g.getUniformLocation(prog, n));
      return loc.get(n)!;
    };
    if (prog === this.traced) {
      this.light!.bindFor(g, U, 1, true);
      g.uniform1f(U('u_mpm'), mpmAt(c.lat));
    }
    g.uniformMatrix4fv(U('u_flat'), false, new Float32Array(flat));
    g.uniformMatrix4fv(U('u_sphere'), false, new Float32Array(gv.sphere));
    g.uniform1f(U('u_globe'), gv.t);
    g.uniform2f(U('u_origin'), ox, oy);
    g.uniform3f(U('u_eye'), gv.eye[0], gv.eye[1], gv.eye[2]);
    if (prog !== this.traced) {
      const [az, el] = sunPosition(now, c.lat, c.lng);
      const ce = Math.cos(el * D);
      g.uniform3f(U('u_sun'), Math.sin(az * D) * ce, Math.cos(az * D) * ce, Math.sin(el * D));
    }
    g.enable(g.DEPTH_TEST);
    g.depthFunc(g.LEQUAL);
    g.depthMask(true);
    g.disable(g.BLEND);
    g.disable(g.CULL_FACE);
    g.uniform3f(U('u_cam'), cam?.[0] ?? 0, cam?.[1] ?? 0, cam?.[2] ?? 0);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, this.ballast);
    g.uniform1i(U('u_ballast'), 0);
    g.uniform1i(U('u_skinC'), 6);
    g.uniform1i(U('u_skinM'), 7);
    for (const [key, d] of this.draws) {
      if (!d.n) continue;
      // (a vehicle's own box would shade it: only the track looks at them)
      if (prog === this.traced) g.uniform1i(U('u_boxes'), key === 'rail' || key === 'ties' ? this.light!.boxCount : 0);
      const skin = key[0] === 'c' ? this.skins!.get(key.slice(2)) : null;
      g.uniform1i(U('u_skin'), skin ? 1 : 0);
      if (skin) {
        g.activeTexture(g.TEXTURE6);
        g.bindTexture(g.TEXTURE_2D, skin.colour);
        g.activeTexture(g.TEXTURE7);
        g.bindTexture(g.TEXTURE_2D, skin.matter);
        g.activeTexture(g.TEXTURE0);
      }
      g.uniform1f(U('u_pull'), !cam ? 0 : key === 'rail' || key === 'ties' ? 1 : key[0] === 'c' ? 0.3 : 0);
      if (d.mesh.hubs) {
        const hv = new Float32Array(12);
        d.mesh.hubs.slice(0, 4).forEach((h, k) => hv.set(h, k * 3));
        g.uniform3fv(U('u_hubs[0]'), hv);
        // ~4 turns a second: fast enough to read as spinning, slow enough not to strobe
        g.uniform1f(U('u_spin'), ((performance.now() / 1000) * 25) % (Math.PI * 200));
      }
      g.bindVertexArray(d.vao);
      if (!d.fixed || d.up !== d.n) {
        g.bindBuffer(g.ARRAY_BUFFER, d.ibo);
        g.bufferData(g.ARRAY_BUFFER, d.inst.subarray(0, d.n * INST), d.fixed ? g.STATIC_DRAW : g.DYNAMIC_DRAW);
        d.up = d.n;
      }
      const sh = d.shift ?? [0, 0, 0];
      g.uniform3f(U('u_shift'), sh[0], sh[1], sh[2]);
      const tx = key === 'rail' && this.rail && this.ballast ? this.rail.tex : null;
      g.uniform3f(U('u_tex'), tx?.[0] ?? 0, tx?.[1] ?? 0, tx ? 1 : 0);
      g.drawArraysInstanced(g.TRIANGLES, 0, d.mesh.count, d.n);
    }
    g.bindVertexArray(null);
    for (const u of [g.TEXTURE7, g.TEXTURE6, g.TEXTURE0]) {
      g.activeTexture(u);
      g.bindTexture(g.TEXTURE_2D, null);
    }
    this.skins!.tidy();
    if (prog === this.traced) this.light!.unbind(g, 1);
    g.enable(g.BLEND);
    g.depthMask(false);
    // keep them moving
    if (drawn) map.triggerRepaint();
  }

  private makeDraw(g: WebGL2RenderingContext, mesh: Mesh): Draw {
    const vao = g.createVertexArray()!;
    const vbo = g.createBuffer()!;
    const ibo = g.createBuffer()!;
    g.bindVertexArray(vao);
    let sbo: WebGLBuffer | undefined;
    if (mesh.uv) {
      sbo = g.createBuffer()!;
      g.bindBuffer(g.ARRAY_BUFFER, sbo);
      g.bufferData(g.ARRAY_BUFFER, mesh.uv, g.STATIC_DRAW);
      g.enableVertexAttribArray(10);
      g.vertexAttribPointer(10, 2, g.FLOAT, false, 0, 0);
    } else g.vertexAttrib2f(10, -1, -1);
    g.bindBuffer(g.ARRAY_BUFFER, vbo);
    g.bufferData(g.ARRAY_BUFFER, mesh.data, g.STATIC_DRAW);
    const s = 7 * 4;
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 3, g.FLOAT, false, s, 0);
    g.enableVertexAttribArray(1);
    g.vertexAttribPointer(1, 3, g.FLOAT, false, s, 12);
    g.enableVertexAttribArray(2);
    g.vertexAttribPointer(2, 1, g.FLOAT, false, s, 24);
    g.bindBuffer(g.ARRAY_BUFFER, ibo);
    const is = INST * 4;
    const attrs: [number, number, number][] = [[3, 3, 0], [4, 1, 3], [5, 3, 4], [6, 1, 7], [7, 3, 8], [8, 3, 11], [9, 3, 14]];
    for (const [loc, size, off] of attrs) {
      g.enableVertexAttribArray(loc);
      g.vertexAttribPointer(loc, size, g.FLOAT, false, is, off * 4);
      g.vertexAttribDivisor(loc, 1);
    }
    g.bindVertexArray(null);
    return { mesh, vao, vbo, ibo, sbo, inst: new Float32Array(INST * 16), n: 0 };
  }

  private dropDraw(g: WebGL2RenderingContext, d: Draw) {
    g.deleteVertexArray(d.vao);
    g.deleteBuffer(d.vbo);
    g.deleteBuffer(d.ibo);
  }

  /**
   * MapLibre draws the terrain from different tiles as the camera moves (finer ones
   * close in), and the track has to lie on the ground as drawn: a few of the points it
   * was laid on are checked each frame, and a change rebuilds it (not too often).
   */
  private checkRailGround() {
    const r = this.rail;
    if (!r || !r.checks.length || performance.now() - this.railBuilt < 1500) return;
    const n = r.checks.length / 3;
    for (let k = 0; k < 24; k++) {
      const i = (this.checkAt = (this.checkAt + 1) % n) * 3;
      const z = this.rawAt(r.checks[i], r.checks[i + 1]);
      if (z !== null && Math.abs(z - r.checks[i + 2]) > 0.4) {
        this.demGen++;
        return;
      }
    }
  }

  /** the track lines' segments by cell (built once per network) */
  private segIndex(): { lines: [number, number][][]; cells: Map<string, number[]> } | null {
    const lines = this.amtrak.trackLines;
    if (!lines) return null;
    if (this.railIndex?.lines === lines) return this.railIndex;
    const cells = new Map<string, number[]>();
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      for (let i = 0; i < line.length - 1; i++) {
        const a = line[i], b = line[i + 1];
        const cx0 = Math.floor(Math.min(a[0], b[0]) / CELL), cx1 = Math.floor(Math.max(a[0], b[0]) / CELL);
        const cy0 = Math.floor(Math.min(a[1], b[1]) / CELL), cy1 = Math.floor(Math.max(a[1], b[1]) / CELL);
        // (a long straight spans many cells: listed in each)
        for (let cx = cx0; cx <= cx1; cx++)
          for (let cy = cy0; cy <= cy1; cy++) {
            const k = `${cx},${cy}`;
            let l = cells.get(k);
            if (!l) cells.set(k, (l = []));
            l.push(li * SEG_SPAN + i);
          }
      }
    }
    return (this.railIndex = { lines, cells });
  }

  /**
   * The 3D track around the view: ballast and embankment within a radius that follows
   * the camera (wider when it's high or tilted far), and the rails and ties only near
   * it, where they're more than a pixel across. Rebuilt when the view moves a good part
   * of that radius, zooms past a step, or the terrain under it changes. Building for
   * the map's bounds instead reached to the horizon in a tilted view: hundreds of km of
   * track, millions of triangles, rebuilt on the main thread.
   */
  private ensureRail(g: WebGL2RenderingContext, zoom: number, terrain: boolean, camLL: [number, number], centre: [number, number]) {
    const map = this.map!;
    const idx = this.segIndex();
    if (!idx) return;
    // the area: from the camera's foot to past the map centre
    const look = dist(camLL[0], camLL[1], centre[0], centre[1]);
    // (in steps: a radius that followed the camera smoothly moved the build's grid, and
    // rebuilt it, on every frame of a zoom)
    const stepUp = (v: number, steps: number[]) => steps.find((x) => x >= v) ?? steps[steps.length - 1];
    const R = stepUp(look * 1.6 + 600, [1200, 1800, 2400, RAIL_FAR]);
    // detail (rails, ties) near the camera's foot and the centre
    const near = stepUp(look * 0.8 + 350, [500, 700, RAIL_NEAR]);
    // centred between the camera's foot and the map centre, snapped to a grid a fifth
    // of the radius across so small moves reuse the build
    const f = look > R * 0.5 ? 0.55 : 0.5;
    const pLon = camLL[0] + (centre[0] - camLL[0]) * f, pLat = camLL[1] + (centre[1] - camLL[1]) * f;
    const gridM = R / 5;
    const gLat = gridM / 111320, gLon = gLat / Math.max(0.2, Math.cos((pLat * Math.PI) / 180));
    const sx = Math.round(pLon / gLon), sy = Math.round(pLat / gLat);
    const ties = zoom >= TIE_ZOOM && !this.ground;
    const key = `${sx},${sy},${R},${near},${ties},${terrain ? this.demGen : -1}`;
    if (key === this.railKey) return;
    this.railKey = key;
    const cLon = sx * gLon, cLat = sy * gLat;
    const [ox, oy] = merc(cLon, cLat);
    const mpm = mpmAt(cLat);
    const dLat = (R + gridM) / 111320, dLon = dLat / Math.max(0.2, Math.cos((cLat * Math.PI) / 180));
    const x0 = cLon - dLon, x1 = cLon + dLon, y0 = cLat - dLat, y1 = cLat + dLat;
    let missing = 0;
    const elev = (lon: number, lat: number) => {
      if (!terrain) return 0;
      const z = this.rawAt(lon, lat);
      if (z === null) missing++;
      return z ?? (this.ground ? NaN : this.datum);
    };
    // the segments in the area, in line order, joined into runs and clipped to it (a
    // straight can run kilometres between points, so by segment, not by point), then
    // densified (on terrain: the grade is worked out every SETTLE_STEP, as the trains'
    // height is, so they stay on the rails)
    const ids = new Set<number>();
    for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx++)
      for (let cy = Math.floor(y0 / CELL); cy <= Math.floor(y1 / CELL); cy++) for (const id of idx.cells.get(`${cx},${cy}`) ?? []) ids.add(id);
    const sorted = [...ids].sort((a, b) => a - b);
    const step = terrain ? SETTLE_STEP : 40;
    const runs: [number, number][][] = [];
    let run: [number, number][] | null = null;
    let prev = -2, prevEnd = 0;
    for (const id of sorted) {
      const line = idx.lines[Math.floor(id / SEG_SPAN)], i = id % SEG_SPAN;
      const a = line[i], b = line[i + 1];
      const t = clipSeg(a, b, x0, y0, x1, y1);
      if (!t) continue;
      const at = (q: number): [number, number] => [a[0] + (b[0] - a[0]) * q, a[1] + (b[1] - a[1]) * q];
      if (!run || id !== prev + 1 || prevEnd < 1 || t[0] > 0) {
        if (run && run.length > 1) runs.push(run);
        run = [at(t[0])];
      }
      const pa = at(t[0]), pb = at(t[1]);
      const n = Math.max(1, Math.ceil(dist(pa[0], pa[1], pb[0], pb[1]) / step));
      for (let k = 1; k <= n; k++) run.push(at(t[0] + ((t[1] - t[0]) * k) / n));
      prev = id;
      prevEnd = t[1];
    }
    if (run && run.length > 1) runs.push(run);

    const mb = new MeshBuilder();
    const tieList: number[] = [];
    const checks: number[] = [];
    // near the camera: local metres of the detail centre
    const [nx, ny] = merc(pLon, pLat);
    const ncx = (nx - ox) / mpm, ncy = -(ny - oy) / mpm;
    const tieR = Math.min(near, TIE_REACH);
    for (const rn of runs) {
      const pts = rn.map(([lon, lat]): [number, number, number] => {
        const [mx, my] = merc(lon, lat);
        return [(mx - ox) / mpm, -(my - oy) / mpm, elev(lon, lat)];
      });
      if (terrain) {
        for (let i = 0; i < pts.length; i += 12) checks.push(rn[i][0], rn[i][1], pts[i][2]);
        settle(pts, !!this.ground, (i) => {
          const j = Math.min(i, rn.length - 2);
          return this.beside(rn[j][0], rn[j][1], rn[j + 1][0], rn[j + 1][1]);
        });
        for (const p of pts) if (Number.isNaN(p[2])) p[2] = this.datum;
      }
      // the ballast everywhere; the rails only along the stretches near the camera (by
      // point, with a point of overlap so the rails reach across the edge)
      trackMesh(mb, pts, (i) => Math.hypot(pts[i][0] - ncx, pts[i][1] - ncy) < near, !!this.ground);
      if (!ties) continue;
      let carry = 0;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], c = pts[i];
        const L = Math.hypot(c[0] - a[0], c[1] - a[1]);
        if (L < 1e-6) continue;
        const inReach = Math.hypot(a[0] - ncx, a[1] - ncy) < tieR + L;
        const hd = Math.atan2(c[0] - a[0], c[1] - a[1]);
        let s = TIE_GAP - carry;
        while (s <= L) {
          const q = s / L;
          const x = a[0] + (c[0] - a[0]) * q, y = a[1] + (c[1] - a[1]) * q, z = a[2] + (c[2] - a[2]) * q;
          if (inReach && Math.hypot(x - ncx, y - ncy) < tieR) tieList.push(x * mpm, -y * mpm, z * mpm, mpm, hd, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0);
          s += TIE_GAP;
        }
        carry = L - (s - TIE_GAP);
      }
    }
    const old = this.draws.get('rail');
    if (old) {
      this.dropDraw(g, old);
      this.draws.delete('rail');
    }
    // the ground texture's offset at the mesh origin: metres from a reference point
    // snapped to 0.05°, worked out in double precision (so the stones stay put from one
    // build to the next, to well under a stone near the camera)
    const T = 3.2 * 13.7 * 20; // (a whole number of both patterns, at both scales)
    const latR = Math.round(cLat / 0.05) * 0.05, lonR = Math.round(cLon / 0.05) * 0.05;
    const tm = (v: number) => ((v % T) + T) % T;
    const tex: [number, number] = [tm((cLon - lonR) * 111320 * Math.cos((latR * Math.PI) / 180)), tm((cLat - latR) * 110574)];
    this.rail = { mesh: mb.build(), ties: new Float32Array(tieList), ox, oy, mpm, checks: new Float64Array(checks), tex };
    this.railBuilt = performance.now();
    // built ahead of some of the terrain: try again shortly
    if (missing && !this.ground) {
      clearTimeout(this.demTimer);
      this.demTimer = window.setTimeout(() => {
        this.demTimer = 0;
        this.demGen++;
        map.triggerRepaint();
      }, 1000);
    }
  }
}

/** an aircraft's parts as boxes (middle, three half edges, painted), laid out as aircraftMesh does */
function aircraftBoxes(model: string): [number[], number[], number[], number[], boolean][] {
  const s = specOf(model), L = s.L, S = s.S, D = s.D ?? Math.max(1.1, L * 0.1), r = D / 2;
  const heli = s.lay === 'heli', fighter = s.lay === 'fighter', small = s.lay === 'prop1' || s.lay === 'prop2';
  const out: [number[], number[], number[], number[], boolean][] = [];
  const e = r * 0.85;
  out.push([[0, heli ? L * 0.2 : 0, 0], [e, 0, 0], [0, L * (heli ? 0.22 : 0.44), 0], [0, 0, e], true]);
  if (heli) {
    out.push([[0, -L * 0.25, r * 0.3], [r * 0.2, 0, 0], [0, L * 0.25, 0], [0, 0, r * 0.2], true]);
    return out;
  }
  const sw = Math.tan(((s.sweep ?? (fighter ? 40 : 25)) * Math.PI) / 180);
  const root = fighter ? L * 0.42 : small ? S * 0.15 : Math.max(D * 1.4, S * 0.18), tip = root * (fighter ? 0.15 : small ? 0.75 : 0.28);
  const wy = fighter ? -L * 0.08 : small ? L * 0.12 : L * 0.04 + (s.lay === 'tail2' || s.lay === 'tail3' ? -L * 0.06 : 0);
  const wz = s.high ? r * 0.82 : -r * 0.55, span = S / 2 - r * 0.9, chord = (root + tip) / 2, rise = s.high ? -0.01 : fighter ? -0.03 : 0.08;
  for (const side of [1, -1])
    out.push([[side * (r * 0.9 + span / 2), wy - (span / 2) * sw - chord * 0.25, wz + (span / 2) * rise], [(side * span) / 2, (-span / 2) * sw, (span / 2) * rise], [0, chord / 2, 0], [0, 0, Math.max(0.15, root * 0.05)], false]);
  const fin = Math.max(D * 0.6, s.H - D - (small ? 0.6 : D * 0.45)), fr = fighter ? L * 0.18 : Math.max(D * 1.1, L * 0.15), fy = -L / 2 + fr * (fighter ? 0.9 : 0.75), up = small ? r * 0.35 : fighter ? 0 : r * 0.65;
  const hs = fighter ? S * 0.6 : small ? S * 0.33 : S * 0.36;
  out.push([[0, fy - fr * 0.25 - fin * 0.35, up + r * 0.5 + fin / 2], [0.15, 0, 0], [0, fr * 0.38, 0], [0, -fin * 0.37, fin / 2], true]);
  out.push([[0, fy - fr * 0.4 - (s.tee ? fin * 0.7 : hs * sw * 0.15), s.tee ? up + r * 0.6 + fin : up + r * 0.4], [hs / 2, 0, 0], [0, fr * 0.28, 0], [0, 0, 0.12], true]);
  return out;
}

/** the eye of a perspective matrix: the point where its clip x, y and w are all zero */
function eyeOf(m: ArrayLike<number>): [number, number, number] | null {
  // [m0 m4 m8; m1 m5 m9; m3 m7 m11] e = −[m12; m13; m15]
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

/** the part [t0, t1] of segment a→c inside a box (Liang–Barsky), or null */
function clipSeg(a: [number, number], c: [number, number], x0: number, y0: number, x1: number, y1: number): [number, number] | null {
  let t0 = 0, t1 = 1;
  const dx = c[0] - a[0], dy = c[1] - a[1];
  for (const [p, q] of [[-dx, a[0] - x0], [dx, x1 - a[0]], [-dy, a[1] - y0], [dy, y1 - a[1]]]) {
    if (p === 0) {
      if (q < 0) return null;
      continue;
    }
    const r = q / p;
    if (p < 0) t0 = Math.max(t0, r);
    else t1 = Math.min(t1, r);
    if (t0 > t1) return null;
  }
  return [t0, t1];
}

/**
 * The track's grade from the ground under it (in place, z of local points about
 * SETTLE_STEP apart): each point's height is the mean over ±SETTLE_N points, or the
 * ground itself where that's higher. Railways climb in long even grades; the elevation
 * data under a line has bumps and dips (and the line itself is a little off the real
 * track), which this irons out without burying the track in a cutting.
 */
function settle(pts: [number, number, number][], solid: boolean, beside: (i: number) => number) {
  const z = settleSeq(pts.map((p) => p[2]), solid, beside);
  for (let i = 0; i < pts.length; i++) pts[i][2] = z[i];
}

/** heights SETTLE_STEP apart → the grade (see settle): lifted over dips, then smoothed again. `beside`: the ground next to a point, on Google's surface */
function settleSeq(raw: number[], solid: boolean, beside: (i: number) => number): number[] {
  const n = raw.length;
  if (solid) {
    // (under what no train could climb: bridges over it, trees, station roofs)
    raw = raw.slice();
    // (not known yet: as the nearest that is)
    for (let i = 1; i < n; i++) if (Number.isNaN(raw[i])) raw[i] = raw[i - 1];
    for (let i = n - 2; i >= 0; i--) if (Number.isNaN(raw[i])) raw[i] = raw[i + 1];
    if (Number.isNaN(raw[0])) return raw;
    // (gaps in a bridge, a car's length or a few: the line runs a little off the real track)
    const most = raw.map((_, i) => Math.max(...raw.slice(Math.max(0, i - 5), i + 6)));
    raw = raw.map((z, i) => Math.max(z, Math.min(...most.slice(Math.max(0, i - 5), i + 6))));
    // From either end: up as fast as a train climbs. Where it jumps, that's a road over or
    // along the line: on along the ground beside it, till what's on top comes down again.
    // (The way onto a bridge of its own is even, and it stays up there. Where it isn't: what
    // goes on for 400 m, level and no higher than bridges are, is the line's own.)
    const own = (i: number, by: number, was: number) => {
      let rough = 0, k = 0;
      for (; k < 50; k++) {
        const j = i + k * by;
        if (j < 0 || j >= n || raw[j] <= was + ROOF_JUMP || raw[j] > was + 28) return false;
        if (k && Math.abs(raw[j] - raw[j - by]) > 1) rough++;
      }
      return rough < 6;
    };
    const side = new Map<number, number>();
    const pass = (from: number, by: number) => {
      const z = raw.slice();
      let under = false;
      for (let i = from + by; i >= 0 && i < n; i += by) {
        const was = z[i - by];
        if (under ? raw[i] <= was + ROOF_RISE * 2 : raw[i] <= was + ROOF_JUMP) under = false;
        else if (!under) {
          if (own(i, by, was)) continue;
          under = true;
        }
        if (!under) z[i] = Math.min(raw[i], was + ROOF_RISE);
        else {
          let b = side.get(i);
          if (b === undefined) side.set(i, (b = beside(i)));
          // (never down: what's beside a bridge is the river)
          z[i] = Number.isNaN(b) ? was : Math.max(was, Math.min(was + ROOF_RISE, b));
        }
      }
      return z;
    };
    const there = pass(0, 1), back = pass(n - 1, -1);
    raw = there.map((z, i) => Math.min(z, back[i]));
  }
  const mean = (v: number[]) => {
    const pre = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + v[i];
    return v.map((_, i) => {
      const lo = Math.max(0, i - SETTLE_N), hi = Math.min(n - 1, i + SETTLE_N);
      return (pre[hi + 1] - pre[lo]) / (hi - lo + 1);
    });
  };
  const lifted = mean(raw).map((m, i) => Math.max(m, raw[i]));
  // the second pass rounds off the corners the lift leaves; the track may then sit a
  // little into a crest, hidden by the ballast
  return mean(lifted).map((m, i) => Math.max(m, raw[i] - 0.3));
}

/** ballast, its embankment and two rails along a line of local points (x east, y north, z ground, m) */
function trackMesh(b: MeshBuilder, pts: [number, number, number][], near: (i: number) => boolean, bare: boolean) {
  const n = pts.length, down = bare ? SUNK : 0;
  // left normals (averaged at the joints)
  const nrm: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)], c = pts[Math.min(n - 1, i + 1)];
    const dx = c[0] - a[0], dy = c[1] - a[1], l = Math.hypot(dx, dy) || 1;
    nrm.push([-dy / l, dx / l]);
  }
  const at = (i: number, off: number, z: number): [number, number, number] => [pts[i][0] + nrm[i][0] * off, pts[i][1] + nrm[i][1] * off, pts[i][2] + z - down];
  // a strip along the line between two points of the cross-section (offset, height);
  // (io, iz) is a point inside the solid it bounds, for the facing
  const strip = (o0: number, z0: number, o1: number, z1: number, m: number, io: number, iz: number, only?: boolean[]) => {
    for (let i = 0; i < n - 1; i++) if (!only || only[i]) b.quad(at(i, o0, z0), at(i, o1, z1), at(i + 1, o1, z1), at(i + 1, o0, z0), m, at(i, io, iz));
  };
  // the segments that get rails: those with an end near the camera
  const nr = pts.map((_, i) => near(i));
  const railed = nr.map((v, i) => v || (i + 1 < n && nr[i + 1]));

  // ballast: 3.4 m across the top, sloping shoulders, then an embankment down into
  // the ground (it shows where the line crosses a dip)
  if (!bare) strip(-1.7, 0.35, 1.7, 0.35, M.BALLAST, 0, -1);
  for (const s of bare ? [] : [1, -1]) {
    strip(s * 1.7, 0.35, s * 2.8, -0.05, M.BALLAST, 0, -1);
    strip(s * 2.8, -0.05, s * 4.4, -1.1, M.EMBANK, 0, -3);
  }
  // rails: standard gauge (1435 mm between the heads); a flat-bottom profile (head,
  // web, foot) standing on the tie plates (0.53 m)
  if (!railed.some(Boolean)) return;
  for (const c of [-0.7535, 0.7535]) {
    const zF = 0.53, zW = 0.548, zH = 0.65, zT = RAIL_TOP;
    strip(c - 0.036, zT, c + 0.036, zT, M.RAIL, c, zH, railed);
    for (const s of [1, -1]) {
      strip(c + s * 0.036, zH, c + s * 0.036, zT, M.RAIL, c, (zH + zT) / 2, railed);
      strip(c + s * 0.009, zH, c + s * 0.036, zH, M.RUST, c + s * 0.02, zH + 0.02, railed);
      strip(c + s * 0.009, zW, c + s * 0.009, zH, M.RUST, c, (zW + zH) / 2, railed);
      strip(c + s * 0.075, zF + 0.01, c + s * 0.009, zW, M.RUST, c, zF, railed);
    }
  }
}

let tie: Mesh | null = null;
/** a concrete tie with the rails' tie plates */
function tieMesh(): Mesh {
  if (!tie) {
    const b = new MeshBuilder();
    b.box(0, 0, 0.35 + 0.09, 2.6, 0.26, 0.18, M.TIE);
    for (const c of [-0.7535, 0.7535]) b.box(c, 0, 0.535, 0.36, 0.2, 0.02, M.DARK);
    tie = b.build();
  }
  return tie;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function program(g: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = g.createProgram()!;
  for (const [type, src] of [[g.VERTEX_SHADER, vs], [g.FRAGMENT_SHADER, fs]] as const) {
    const s = g.createShader(type)!;
    g.shaderSource(s, src);
    g.compileShader(s);
    if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(s) ?? 'traffic shader');
    g.attachShader(p, s);
  }
  g.linkProgram(p);
  if (!g.getProgramParameter(p, g.LINK_STATUS)) throw new Error(g.getProgramInfoLog(p) ?? 'traffic link');
  return p;
}
