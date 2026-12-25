// MapLibre custom layer that draws radar data at native resolution on the GPU.
// Polar products are sampled per pixel: each fragment computes its great-circle
// azimuth and range from the radar, converts ground range to slant range along
// the beam (4/3 earth-radius model), and looks up the exact range bin. Gridded
// products (raster composites, nowcasts) are sampled in a radar-centered
// azimuthal-equidistant grid.

import * as maplibregl from 'maplibre-gl';
import { GLSL_SPHERE, globeView } from './globe.ts';
import { meet } from './pick.ts';
import { type CustomLayerInterface, type CustomRenderMethodInput, type Map as MlMap } from 'maplibre-gl';

export interface PolarFrame {
  kind: 'radial';
  lat: number;
  lon: number;
  nRadials: number;
  nBins: number;
  firstBin: number;
  gateKm: number;
  elevAngle: number;
  /** antenna elevation above sea level, feet */
  heightFt?: number;
  data: Uint8Array;
}

export interface GridFrame {
  kind: 'grid';
  lat: number;
  lon: number;
  nRows: number;
  nCols: number;
  cellKm: number;
  /** km east of radar of the grid's west edge */
  x0Km: number;
  /** km north of radar of the grid's north edge */
  yTopKm: number;
  heightFt?: number;
  data: Uint8Array;
}

export type RenderFrame = PolarFrame | GridFrame;

interface GLFrame {
  frame: RenderFrame;
  tex: WebGLTexture;
  lut: WebGLTexture;
  center: [number, number];
  /** mercator units per meter at the radar */
  zscale: number;
  mesh: Mesh;
}

/** Tessellated grid over a frame's coverage (positions relative to the radar, mercator units). */
interface Mesh {
  key: string;
  pos: Float32Array;
  vbo: WebGLBuffer;
  ibo: WebGLBuffer;
  count: number;
  ground: WebGLBuffer;
  /** generation of terrain data last sampled into `ground` (-1 = never) */
  groundGen: number;
  refs: number;
}

const MESH_N = 160;

const VERT = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform vec2 u_center;
uniform vec2 u_site;      // radar lon/lat (radians)
uniform int u_zmode;      // 0 flat, 1 at beam height, 2 on terrain
uniform float u_elev;     // radians
uniform float u_zscale;   // mercator units per meter
uniform float u_exag;     // terrain exaggeration
uniform float u_siteAlt;  // antenna height above sea level, meters
uniform mat4 u_sphere;    // globe: unit sphere → clip
uniform float u_globe;    // globeness 0…1
uniform vec3 u_eye;       // globe: camera in unit-sphere space
in vec2 a_pos;
in float a_ground;        // terrain elevation (meters, already exaggerated)
out vec2 v_rel;

const float PI = 3.141592653589793;
const float R = 6371.0;
const float RE = 6371.0 * 4.0 / 3.0;
${GLSL_SPHERE}

void main() {
  v_rel = a_pos;
  float z = 0.0;
  if (u_zmode == 1) {
    vec2 m = u_center + a_pos;
    float lon = m.x * 2.0 * PI - PI;
    float lat = atan(sinh(PI * (1.0 - 2.0 * m.y)));
    float dlon = lon - u_site.x;
    float dlat = lat - u_site.y;
    float a = sin(dlat * 0.5) * sin(dlat * 0.5) + cos(u_site.y) * cos(lat) * sin(dlon * 0.5) * sin(dlon * 0.5);
    float sq = min(1.0, sqrt(a));
    float s = 2.0 * R * sq * (1.0 + sq * sq / 6.0);                    // (small: see the fragment shader)
    float phi = s / RE;
    float r = RE * sin(phi) / cos(u_elev + phi);                       // slant range, km
    float h = sqrt(r * r + RE * RE + 2.0 * r * RE * sin(u_elev)) - RE;  // beam height above antenna, km
    z = (u_siteAlt + h * 1000.0) * u_exag * u_zscale;
  } else if (u_zmode == 2) {
    z = (a_ground + 30.0 * u_exag) * u_zscale;
  }
  vec4 flatPos = u_matrix * vec4(u_center + a_pos, z, 1.0);
  if (u_globe <= 0.0) {
    gl_Position = flatPos;
    return;
  }
  vec3 S = mercToSphere(u_center + a_pos, z / u_zscale);
  vec4 g = u_sphere * vec4(S, 1.0);
  // the far side of the planet: push past the far plane (clipped)
  if (dot(normalize(S), u_eye) < 1.0) g.z = 2.0 * g.w;
  gl_Position = mix(flatPos, g, u_globe);
}`;

const FRAG = `#version 300 es
precision highp float;
uniform vec2 u_center;       // radar in mercator units
uniform vec2 u_site;         // radar lon/lat (radians)
uniform sampler2D u_data;    // R8 data levels
uniform sampler2D u_lut;     // 256x1 RGBA
uniform sampler2D u_prev;    // previous scan (for the live sweep reveal)
uniform sampler2D u_prevLut;
uniform int u_mode;          // 0 polar, 1 grid
uniform vec4 u_geom;         // polar: gate, firstBin, nBins, nRadials | grid: cell, x0, yTop, unused
uniform vec4 u_prevGeom;     // polar geometry of the previous scan
uniform vec2 u_size;         // texture size (w, h)
uniform float u_elev;        // radians
uniform float u_prevElev;
uniform float u_opacity;
uniform int u_sweep;         // 1 = draw the rotating beam
uniform float u_beam;        // beam azimuth (radians, clockwise from north)
uniform int u_hasPrev;       // 1 = reveal in progress
uniform float u_revealStart; // azimuth where the reveal began
uniform float u_revealed;    // radians revealed so far
in vec2 v_rel;
out vec4 fragColor;

const float PI = 3.141592653589793;
const float TAU = 6.283185307179586;
const float R = 6371.0;
const float RE = 6371.0 * 4.0 / 3.0;

// Graphics cards only approximate asin, atan and sin: over a radar's range that put the
// scan up to 700 m from where it belongs. These are small angles, where a few terms of the
// series are exact to the last bit.
float asinS(float x) { float q = x * x; return x * (1.0 + q * (1.0 / 6.0 + q * (3.0 / 40.0 + q * 5.0 / 112.0))); }
float atanS(float x) { float q = x * x; return x * (1.0 - q * (1.0 / 3.0 - q * (0.2 - q / 7.0))); }
float sinS(float x) { float q = x * x; return x * (1.0 - q * (1.0 / 6.0 - q / 120.0)); }
float sinhS(float x) { float q = x * x; return x * (1.0 + q * (1.0 / 6.0 + q / 120.0)); }

vec4 polarSample(sampler2D tex, sampler2D lut, vec4 geom, float elev, float s, float az, out bool inRange) {
  float phi = s / RE;
  float r = RE * sinS(phi) / cos(elev + phi);   // slant range along the beam, km
  float bin = r / geom.x - geom.y;
  inRange = bin >= 0.0 && bin < geom.z;
  if (!inRange) return vec4(0.0);
  float row = az / TAU * geom.w;
  float level = texelFetch(tex, ivec2(int(bin), int(row) % int(geom.w)), 0).r * 255.0;
  return texelFetch(lut, ivec2(int(level + 0.5), 0), 0);
}

void main() {
  // worked from the offset to the radar, not the place itself, which has too few digits
  float lat0 = u_site.y;
  float dlon = v_rel.x * TAU;
  float dy = -v_rel.y * PI;                        // half the difference in Mercator northing
  float north = PI * (1.0 - 2.0 * u_center.y);
  float dlat = 2.0 * atanS(sinhS(dy) / cosh(north + dy));
  float lat = lat0 + dlat;
  float sla = sinS(dlat * 0.5);
  float slo = sinS(dlon * 0.5);
  float a = sla * sla + cos(lat0) * cos(lat) * slo * slo;
  float s = 2.0 * R * asinS(min(1.0, sqrt(a)));    // ground distance km
  float az = atan(sinS(dlon) * cos(lat), sinS(dlat) + sin(lat0) * cos(lat) * 2.0 * slo * slo);
  if (az < 0.0) az += TAU;

  vec4 c;
  bool inRange;
  if (u_mode == 0) {
    bool useNew = true;
    if (u_hasPrev == 1) useNew = mod(az - u_revealStart + TAU, TAU) <= u_revealed;
    if (useNew) c = polarSample(u_data, u_lut, u_geom, u_elev, s, az, inRange);
    else c = polarSample(u_prev, u_prevLut, u_prevGeom, u_prevElev, s, az, inRange);
    if (!useNew) {
      bool r2;
      polarSample(u_data, u_lut, u_geom, u_elev, s, az, r2);
      inRange = inRange || r2;
    }
  } else {
    float x = s * sin(az);
    float y = s * cos(az);
    float col = (x - u_geom.y) / u_geom.x;
    float row = (u_geom.z - y) / u_geom.x;
    inRange = !(col < 0.0 || row < 0.0 || col >= u_size.x || row >= u_size.y);
    c = inRange ? texelFetch(u_lut, ivec2(int(texelFetch(u_data, ivec2(int(col), int(row)), 0).r * 255.0 + 0.5), 0), 0) : vec4(0.0);
  }
  if (!inRange) discard;

  vec4 outc = vec4(c.rgb, 1.0) * c.a * u_opacity;
  if (u_sweep == 1) {
    float behind = mod(u_beam - az + TAU, TAU);       // radians behind the beam
    float trail = exp(-behind * 2.6);
    float edge = smoothstep(0.022, 0.0, behind) + smoothstep(0.022, 0.0, TAU - behind) * 0.6;
    float fade = 1.0 - smoothstep(0.0, 1.0, s / 460.0) * 0.4;
    // afterglow: freshly swept echoes glow brighter
    outc.rgb *= 1.0 + 0.45 * trail;
    vec3 beamColor = vec3(0.62, 1.0, 0.84);
    float g = (trail * 0.13 + edge * 0.55) * fade;
    outc = outc + vec4(beamColor * g, g) * (1.0 - outc.a);
  }
  if (outc.a < 0.004) discard;
  fragColor = outc;
}`;

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) ?? 'shader error');
  return sh;
}

export function frameRangeKm(f: RenderFrame): number {
  if (f.kind === 'radial') return (f.firstBin + f.nBins) * f.gateKm * 1.02;
  const xs = [f.x0Km, f.x0Km + f.nCols * f.cellKm];
  const ys = [f.yTopKm, f.yTopKm - f.nRows * f.cellKm];
  return Math.max(...xs.map(Math.abs), ...ys.map(Math.abs)) * 1.42;
}

export class RadarLayer implements CustomLayerInterface {
  id: string;
  type = 'custom' as const;
  renderingMode = '3d' as const;
  private map?: MlMap;
  private gl?: WebGL2RenderingContext;
  private program?: WebGLProgram;
  private frames = new Map<string, GLFrame>();
  private pending = new Map<string, { frame: RenderFrame; lut: Uint8Array }>();
  private luts = new Map<string, Uint8Array>();
  private meshes = new Map<string, Mesh>();
  /** 0 = flat (2D), 1 = draw polar scans at their beam height, 2 = drape on terrain */
  zmode: 0 | 1 | 2 = 0;
  exaggeration = 1;
  /** bumped whenever terrain data changes so draped meshes resample it */
  private terrainGen = 0;
  private groundTimer = 0;
  private loc: Record<string, WebGLUniformLocation | null> = {};
  private aPos = -1;
  private aGround = -1;
  /** reused uniform upload buffers (render runs every frame while anything animates) */
  private matFlat = new Float32Array(16);
  private matSphere = new Float32Array(16);
  private current: string | null = null;
  opacity = 0.9;
  // Live sweep state
  private sweepOn = false;
  private sweepT0 = performance.now();
  /** milliseconds per revolution */
  sweepPeriod = 9000;
  private reveal: { prevKey: string; start: number; t0: number } | null = null;
  onRevealDone?: () => void;
  /** the flat map's matrix as last drawn with (null: on the globe) */
  private seen: Float64Array | null = null;

  constructor(id: string) {
    this.id = id;
  }

  onAdd(map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    if (!(gl instanceof WebGL2RenderingContext)) throw new Error('WebGL2 is required');
    this.map = map;
    this.gl = gl;
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link error');
    this.program = prog;
    for (const u of [
      'u_matrix', 'u_center', 'u_site', 'u_data', 'u_lut', 'u_prev', 'u_prevLut', 'u_mode', 'u_geom', 'u_prevGeom', 'u_size',
      'u_elev', 'u_prevElev', 'u_opacity', 'u_sweep', 'u_beam', 'u_hasPrev', 'u_revealStart', 'u_revealed',
      'u_zmode', 'u_zscale', 'u_exag', 'u_siteAlt', 'u_sphere', 'u_globe', 'u_eye',
    ]) {
      this.loc[u] = gl.getUniformLocation(prog, u);
    }
    this.aPos = gl.getAttribLocation(prog, 'a_pos');
    this.aGround = gl.getAttribLocation(prog, 'a_ground');
    const queued = [...this.pending];
    this.pending.clear();
    for (const [k, p] of queued) this.upload(k, p.frame, p.lut);
  }

  onRemove(): void {
    // Style changes remove custom layers: keep CPU copies so frames re-upload on re-add.
    for (const [k, f] of [...this.frames]) {
      const lut = this.luts.get(k)!;
      this.drop(k);
      this.pending.set(k, { frame: f.frame, lut });
      this.luts.set(k, lut);
    }
    for (const m of this.meshes.values()) this.freeMesh(m, true);
    this.meshes.clear();
    this.gl = undefined;
    this.program = undefined;
  }

  private meshFor(gl: WebGL2RenderingContext, frame: RenderFrame, c: maplibregl.MercatorCoordinate): Mesh {
    const range = frameRangeKm(frame);
    const key = `${frame.lat.toFixed(4)},${frame.lon.toFixed(4)},${range.toFixed(1)}`;
    const hit = this.meshes.get(key);
    if (hit) {
      hit.refs++;
      return hit;
    }
    const dLat = range / 111.0;
    const dLon = range / (111.0 * Math.cos((frame.lat * Math.PI) / 180));
    const nw = maplibregl.MercatorCoordinate.fromLngLat([frame.lon - dLon, Math.min(85, frame.lat + dLat)]);
    const se = maplibregl.MercatorCoordinate.fromLngLat([frame.lon + dLon, Math.max(-85, frame.lat - dLat)]);
    const n = MESH_N;
    const pos = new Float32Array((n + 1) * (n + 1) * 2);
    for (let j = 0; j <= n; j++)
      for (let i = 0; i <= n; i++) {
        const k = (j * (n + 1) + i) * 2;
        pos[k] = nw.x - c.x + ((se.x - nw.x) * i) / n;
        pos[k + 1] = nw.y - c.y + ((se.y - nw.y) * j) / n;
      }
    const idx = new Uint32Array(n * n * 6);
    let q = 0;
    for (let j = 0; j < n; j++)
      for (let i = 0; i < n; i++) {
        const a = j * (n + 1) + i;
        const b = a + 1;
        const d = a + n + 1;
        const e = d + 1;
        idx[q++] = a;
        idx[q++] = b;
        idx[q++] = d;
        idx[q++] = b;
        idx[q++] = e;
        idx[q++] = d;
      }
    const vbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
    const ibo = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    const ground = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, ground);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array((n + 1) * (n + 1)), gl.DYNAMIC_DRAW);
    const m: Mesh = { key, pos, vbo, ibo, count: idx.length, ground, groundGen: -1, refs: 1 };
    this.meshes.set(key, m);
    return m;
  }

  private freeMesh(m: Mesh, force = false) {
    if (!force && --m.refs > 0) return;
    const gl = this.gl;
    if (gl) {
      gl.deleteBuffer(m.vbo);
      gl.deleteBuffer(m.ibo);
      gl.deleteBuffer(m.ground);
    }
    this.meshes.delete(m.key);
  }

  /** Terrain tiles changed (or exaggeration did): resample terrain under draped meshes. */
  terrainChanged(): void {
    this.terrainGen++;
    this.map?.triggerRepaint();
  }

  private sampleGround(m: Mesh, center: [number, number]) {
    const map = this.map;
    const gl = this.gl;
    if (!map || !gl) return;
    const n = (MESH_N + 1) * (MESH_N + 1);
    const out = new Float32Array(n);
    const mc = new maplibregl.MercatorCoordinate(0, 0, 0);
    for (let k = 0; k < n; k++) {
      mc.x = center[0] + m.pos[k * 2];
      mc.y = center[1] + m.pos[k * 2 + 1];
      out[k] = map.queryTerrainElevation(mc.toLngLat()) ?? 0;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, m.ground);
    gl.bufferData(gl.ARRAY_BUFFER, out, gl.DYNAMIC_DRAW);
    m.groundGen = this.terrainGen;
    map.triggerRepaint();
  }

  private texParams(gl: WebGL2RenderingContext) {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  has(key: string): boolean {
    return this.frames.has(key) || this.pending.has(key);
  }

  upload(key: string, frame: RenderFrame, lutRGBA: Uint8Array): void {
    this.luts.set(key, lutRGBA);
    const gl = this.gl;
    if (!gl) {
      this.pending.set(key, { frame, lut: lutRGBA });
      return;
    }
    if (this.frames.has(key)) this.drop(key);
    this.luts.set(key, lutRGBA);
    const lut = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, lut);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, lutRGBA);
    this.texParams(gl);
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    const w = frame.kind === 'radial' ? frame.nBins : frame.nCols;
    const h = frame.kind === 'radial' ? frame.nRadials : frame.nRows;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, frame.data);
    this.texParams(gl);

    const c = maplibregl.MercatorCoordinate.fromLngLat([frame.lon, frame.lat]);
    const mesh = this.meshFor(gl, frame, c);
    this.frames.set(key, { frame, tex, lut, center: [c.x, c.y], zscale: c.meterInMercatorCoordinateUnits(), mesh });
    if (key === this.current) this.map?.triggerRepaint();
  }

  drop(key: string): void {
    this.pending.delete(key);
    this.luts.delete(key);
    const f = this.frames.get(key);
    if (!f || !this.gl) return;
    this.gl.deleteTexture(f.tex);
    this.gl.deleteTexture(f.lut);
    this.freeMesh(f.mesh);
    this.frames.delete(key);
  }

  /** Drop all frames whose key isn't in `keep`. */
  retain(keep: Set<string>): void {
    for (const k of [...this.frames.keys(), ...this.pending.keys()]) if (!keep.has(k)) this.drop(k);
  }

  clear(): void {
    this.retain(new Set());
    this.current = null;
    this.map?.triggerRepaint();
  }

  show(key: string | null): void {
    this.current = key;
    this.map?.triggerRepaint();
  }

  /** the scan on screen is on the graphics card, and fitted to the ground it lies on */
  get ready(): boolean {
    if (!this.current || this.opacity <= 0) return true;
    const f = this.frames.get(this.current);
    const draped = this.zmode === 2 || (this.zmode === 1 && !(f?.frame.kind === 'radial' && f.frame.elevAngle > 0.05));
    return !!f && (!draped || f.mesh.groundGen === this.terrainGen);
  }

  get currentKey(): string | null {
    return this.current;
  }

  getFrame(key: string): RenderFrame | undefined {
    return this.frames.get(key)?.frame ?? this.pending.get(key)?.frame;
  }

  getLut(key: string): Uint8Array | undefined {
    return this.luts.get(key);
  }

  /** Replace a frame's colours. */
  setLut(key: string, lutRGBA: Uint8Array): void {
    if (!this.luts.has(key)) return;
    this.luts.set(key, lutRGBA);
    const wait = this.pending.get(key);
    if (wait) wait.lut = lutRGBA;
    const f = this.frames.get(key);
    const gl = this.gl;
    if (!f || !gl) return;
    gl.bindTexture(gl.TEXTURE_2D, f.lut);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, lutRGBA);
    this.map?.triggerRepaint();
  }

  /** Turn the rotating beam on/off (live single-site view). */
  setSweep(on: boolean): void {
    if (on === this.sweepOn) return;
    this.sweepOn = on;
    if (!on) this.reveal = null;
    this.map?.triggerRepaint();
  }

  get sweeping(): boolean {
    return this.sweepOn;
  }

  private beamAngle(now: number): number {
    return ((((now - this.sweepT0) % this.sweepPeriod) + this.sweepPeriod) % this.sweepPeriod) / this.sweepPeriod * Math.PI * 2;
  }

  /** The rotating beam now (null: off); while it paints a new scan over `prevKey`, how far it's got (radians). */
  get beam(): { angle: number; reveal?: { prevKey: string; painted: number } } | null {
    if (!this.sweepOn) return null;
    const now = performance.now();
    const r = this.reveal;
    return { angle: this.beamAngle(now), reveal: r ? { prevKey: r.prevKey, painted: Math.min(1, (now - r.t0) / this.sweepPeriod) * Math.PI * 2 } : undefined };
  }

  /** Reveal the current frame over `prevKey`, starting at the beam's present azimuth. */
  startReveal(prevKey: string): void {
    if (!this.sweepOn || !this.frames.has(prevKey) || prevKey === this.current) return;
    const now = performance.now();
    this.reveal = { prevKey, start: this.beamAngle(now), t0: now };
    this.map?.triggerRepaint();
  }

  get revealing(): boolean {
    return this.reveal !== null;
  }

  /** The scan showing at an azimuth (radians): a new one is painted in over the last behind the beam. */
  shownAt(az: number): string | null {
    const r = this.reveal;
    if (!this.sweepOn || !r || !this.frames.has(r.prevKey)) return this.current;
    const done = ((performance.now() - r.t0) / this.sweepPeriod) * Math.PI * 2;
    return (((az - r.start) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) <= done ? this.current : r.prevKey;
  }

  /**
   * In 3D a scan hangs at its beam's height, so what shows at a screen point isn't over the
   * ground there. Returns the place on the scan ([lon, lat]; null: the line of sight misses
   * it, or the ground is in the way), or undefined when the scan lies on the ground.
   */
  surfaceAt(x: number, y: number, ground: { lng: number; lat: number }): [number, number] | null | undefined {
    const f = this.current ? this.frames.get(this.current) : undefined;
    const map = this.map;
    if (!f || !map || !this.seen || this.zmode !== 1 || f.frame.kind !== 'radial' || !(f.frame.elevAngle > 0.05)) return undefined;
    const fr = f.frame;
    const site = (fr.heightFt ?? 0) * 0.3048 + 20;
    const up = f.zscale * this.exaggeration;
    const lngLat = (mx: number, my: number): [number, number] => [mx * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * my))) * 180) / Math.PI];
    const height = (mx: number, my: number) => {
      const p = polarAt(fr, ...lngLat(mx, my));
      return (site + p.beamKm * 1000) * up;
    };
    const R = frameRangeKm(fr);
    const w = (R * 1000 * f.zscale) * 1.15;
    const el = map.getCanvas();
    const hit = meet(this.seen, (x / el.clientWidth) * 2 - 1, 1 - (y / el.clientHeight) * 2, height, [f.center[0] - w, f.center[1] - w, 0], [f.center[0] + w, f.center[1] + w, (site + polarHeight(fr, R) * 1000) * up * 1.01]);
    if (!hit) return null;
    // the ground, where it's nearer than the scan, hides it
    const { from, dir } = hit.s;
    const flat = dir[0] ** 2 + dir[1] ** 2;
    const g = maplibregl.MercatorCoordinate.fromLngLat(ground);
    const tg = ((g.x - from[0]) * dir[0] + (g.y - from[1]) * dir[1]) / flat;
    if (flat > (dir[2] * 0.05) ** 2 && tg > 0 && tg < hit.t * 0.995) return null;
    return lngLat(hit.x, hit.y);
  }

  setOpacity(o: number): void {
    this.opacity = o;
    this.map?.triggerRepaint();
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    const g = gl as WebGL2RenderingContext;
    if (!this.program || !this.current || this.opacity <= 0) return;
    const f = this.frames.get(this.current);
    if (!f) return;
    const fr = f.frame;
    g.useProgram(this.program);
    const gv = globeView(args);
    this.matFlat.set(gv.flat);
    this.seen = gv.t > 0 ? null : Float64Array.from(gv.flat);
    this.matSphere.set(gv.sphere);
    g.uniformMatrix4fv(this.loc.u_matrix, false, this.matFlat);
    g.uniformMatrix4fv(this.loc.u_sphere, false, this.matSphere);
    g.uniform1f(this.loc.u_globe, gv.t);
    g.uniform3f(this.loc.u_eye, gv.eye[0], gv.eye[1], gv.eye[2]);
    g.uniform2f(this.loc.u_center, f.center[0], f.center[1]);
    g.uniform2f(this.loc.u_site, (fr.lon * Math.PI) / 180, (fr.lat * Math.PI) / 180);
    g.uniform1f(this.loc.u_opacity, this.opacity);
    if (fr.kind === 'radial') {
      g.uniform1i(this.loc.u_mode, 0);
      g.uniform4f(this.loc.u_geom, fr.gateKm, fr.firstBin, fr.nBins, fr.nRadials);
      g.uniform2f(this.loc.u_size, fr.nBins, fr.nRadials);
      g.uniform1f(this.loc.u_elev, (fr.elevAngle * Math.PI) / 180);
    } else {
      g.uniform1i(this.loc.u_mode, 1);
      g.uniform4f(this.loc.u_geom, fr.cellKm, fr.x0Km, fr.yTopKm, 0);
      g.uniform2f(this.loc.u_size, fr.nCols, fr.nRows);
      g.uniform1f(this.loc.u_elev, 0);
    }
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, f.tex);
    g.uniform1i(this.loc.u_data, 0);
    g.activeTexture(g.TEXTURE1);
    g.bindTexture(g.TEXTURE_2D, f.lut);
    g.uniform1i(this.loc.u_lut, 1);

    // Live sweep + progressive reveal of a new scan over the previous one
    const now = performance.now();
    const sweep = this.sweepOn && fr.kind === 'radial';
    g.uniform1i(this.loc.u_sweep, sweep ? 1 : 0);
    g.uniform1f(this.loc.u_beam, this.beamAngle(now));
    let prev: GLFrame | undefined;
    if (sweep && this.reveal) {
      const revealed = ((now - this.reveal.t0) / this.sweepPeriod) * Math.PI * 2;
      prev = this.frames.get(this.reveal.prevKey);
      if (revealed >= Math.PI * 2 || !prev || prev.frame.kind !== 'radial') {
        this.reveal = null;
        prev = undefined;
        this.onRevealDone?.();
      } else {
        const pf = prev.frame as PolarFrame;
        g.uniform1i(this.loc.u_hasPrev, 1);
        g.uniform1f(this.loc.u_revealStart, this.reveal.start);
        g.uniform1f(this.loc.u_revealed, revealed);
        g.uniform4f(this.loc.u_prevGeom, pf.gateKm, pf.firstBin, pf.nBins, pf.nRadials);
        g.uniform1f(this.loc.u_prevElev, (pf.elevAngle * Math.PI) / 180);
      }
    }
    if (!prev) g.uniform1i(this.loc.u_hasPrev, 0);
    g.activeTexture(g.TEXTURE2);
    g.bindTexture(g.TEXTURE_2D, (prev ?? f).tex);
    g.uniform1i(this.loc.u_prev, 2);
    g.activeTexture(g.TEXTURE3);
    g.bindTexture(g.TEXTURE_2D, (prev ?? f).lut);
    g.uniform1i(this.loc.u_prevLut, 3);

    // 3D placement: polar scans float at their true beam height; other products drape on terrain.
    let zmode = this.zmode as number;
    if (zmode === 1 && !(fr.kind === 'radial' && fr.elevAngle > 0.05)) zmode = 2;
    if (zmode === 2 && f.mesh.groundGen !== this.terrainGen) {
      // Sample terrain outside the render pass, at most a few times per second.
      if (!this.groundTimer) {
        const mesh = f.mesh;
        const center = f.center;
        this.groundTimer = window.setTimeout(() => {
          this.groundTimer = 0;
          if (this.meshes.get(mesh.key) === mesh) this.sampleGround(mesh, center); // (it may be gone by now)
        }, 120);
      }
    }
    g.uniform1i(this.loc.u_zmode, zmode);
    g.uniform1f(this.loc.u_zscale, f.zscale);
    g.uniform1f(this.loc.u_exag, this.exaggeration);
    g.uniform1f(this.loc.u_siteAlt, (fr.heightFt ?? 0) * 0.3048 + 20);

    const aPos = this.aPos;
    const aGround = this.aGround;
    g.bindBuffer(g.ARRAY_BUFFER, f.mesh.vbo);
    g.enableVertexAttribArray(aPos);
    g.vertexAttribPointer(aPos, 2, g.FLOAT, false, 0, 0);
    if (aGround >= 0) {
      g.bindBuffer(g.ARRAY_BUFFER, f.mesh.ground);
      g.enableVertexAttribArray(aGround);
      g.vertexAttribPointer(aGround, 1, g.FLOAT, false, 0, 0);
    }
    g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, f.mesh.ibo);
    g.enable(g.BLEND);
    g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
    if (zmode === 1 && gv.t <= 0) {
      // let terrain occlude the beam (blockage), without writing our own depth.
      // Draped data (zmode 2) skips the test: the mesh is coarser than the terrain.
      g.enable(g.DEPTH_TEST);
      g.depthFunc(g.LEQUAL);
      g.depthMask(false);
    } else g.disable(g.DEPTH_TEST);
    g.drawElements(g.TRIANGLES, f.mesh.count, g.UNSIGNED_INT, 0);
    if (aGround >= 0) g.disableVertexAttribArray(aGround);
    g.disable(g.DEPTH_TEST);
    g.activeTexture(g.TEXTURE0);
    if (sweep) this.map?.triggerRepaint(); // keep the beam animating
  }
}

/** height of a polar scan's beam above the antenna (km) at a ground distance */
function polarHeight(fr: PolarFrame, s: number): number {
  const RE = (6371 * 4) / 3;
  const el = (fr.elevAngle * Math.PI) / 180;
  const phi = s / RE;
  const r = (RE * Math.sin(phi)) / Math.cos(el + phi);
  return Math.sqrt(r * r + RE * RE + 2 * r * RE * Math.sin(el)) - RE;
}

/** distance (km) and azimuth (radians) of a place from the radar, and the beam's height there */
function polarAt(fr: RenderFrame, lon: number, lat: number): { s: number; az: number; beamKm: number } {
  const toR = Math.PI / 180;
  const lat0 = fr.lat * toR;
  const la = lat * toR;
  const dlon = (lon - fr.lon) * toR;
  const dlat = la - lat0;
  const a = Math.sin(dlat / 2) ** 2 + Math.cos(lat0) * Math.cos(la) * Math.sin(dlon / 2) ** 2;
  const s = 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
  let az = Math.atan2(Math.sin(dlon) * Math.cos(la), Math.cos(lat0) * Math.sin(la) - Math.sin(lat0) * Math.cos(la) * Math.cos(dlon));
  if (az < 0) az += 2 * Math.PI;
  return { s, az, beamKm: fr.kind === 'radial' ? polarHeight(fr, s) : NaN };
}

/** CPU-side lookup of the data level under a lon/lat (for the inspector). */
export function sampleFrame(fr: RenderFrame, lon: number, lat: number): { level: number; rangeKm: number; azDeg: number; beamKm: number } | null {
  const toR = Math.PI / 180;
  const RE = (6371 * 4) / 3;
  const { s, az, beamKm } = polarAt(fr, lon, lat);
  if (fr.kind === 'radial') {
    const phi = s / RE;
    const r = (RE * Math.sin(phi)) / Math.cos(fr.elevAngle * toR + phi);
    const bin = Math.floor(r / fr.gateKm - fr.firstBin);
    if (bin < 0 || bin >= fr.nBins) return null;
    const row = Math.floor((az / (2 * Math.PI)) * fr.nRadials) % fr.nRadials;
    return { level: fr.data[row * fr.nBins + bin], rangeKm: s, azDeg: az / toR, beamKm };
  }
  const x = s * Math.sin(az);
  const y = s * Math.cos(az);
  const col = Math.floor((x - fr.x0Km) / fr.cellKm);
  const row = Math.floor((fr.yTopKm - y) / fr.cellKm);
  if (col < 0 || row < 0 || col >= fr.nCols || row >= fr.nRows) return null;
  return { level: fr.data[row * fr.nCols + col], rangeKm: s, azDeg: az / toR, beamKm: NaN };
}
