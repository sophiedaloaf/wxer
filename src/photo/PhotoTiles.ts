// Google's Photorealistic 3D Tiles: whole cities, ground and all, as one photographed
// surface. They're drawn as part of src/render/BuildingLayer.ts, in place of our own
// buildings and plants, so the sun's shadows, the traced light and the traffic treat them as
// they do those.
//
// Google's terms shape some of this (https://developers.google.com/maps/documentation/tile/policies):
//  - no other map with it or beside it: the Photoreal basemap has nothing else under it;
//  - its logo and the credits of the tiles on screen always show (`onCredits`);
//  - nothing is kept past what the browser's own cache is told it may;
//  - no videos of it: exports use the satellite map.
// One "root" request is what's billed. It's good for three hours, so it's kept while the page
// is open, however often the map is switched.

import { invert, mul } from '../render/globe.ts';
import { GLSL_PBR } from '../render/pbr.ts';
import type { PlantView } from '../render/Plants.ts';
import type { WaterLayer } from '../water/WaterLayer.ts';
import { GLSL_WATER } from '../water/waves.ts';
import { CityLights, GLSL_LIGHTS } from './CityLights.ts';
import type { PhotoRequest, PhotoResult } from './photo.worker.ts';

/** the index of tiles by place (topAt), finest first: how many cells round the world (about 150 m, 2.4 km, 20 km) */
const CELLS = [2 ** 18, 2 ** 14, 2 ** 11];
const GRID = 48; // (photo.worker.ts's)
const HOST = 'https://tile.googleapis.com';
const SESSION = 170 * 60e3;
const AROUND = 2 * Math.PI * 6371008.8;
const A = 6378137, E2 = 0.00669437999014;
const MB = 1 << 20;
const NONE: Tile[] = [];
/** `cover`'s number for the shadow map, where there's no traced light */
export const ALONE = 5;
type V3 = [number, number, number];

interface RawTile {
  boundingVolume: { box?: number[] };
  geometricError: number;
  children?: RawTile[];
  content?: { uri?: string };
  contents?: { uri?: string }[];
}
interface Part {
  vao: WebGLVertexArrayObject;
  bufs: WebGLBuffer[];
  tex: WebGLTexture | null;
  count: number;
  type: number;
}
interface Tile {
  raw: RawTile;
  /** how far off its shape is from the real one (m) */
  error: number;
  /** middle and three half sides, in the Earth's frame */
  box: number[];
  kids: Tile[] | null;
  uri: string | null;
  /** a list of more tiles rather than something to draw */
  list: boolean;
  state: 'none' | 'loading' | 'ready' | 'failed';
  got: PhotoResult | null;
  parts: Part[];
  origin: [number, number];
  bounds: number[];
  level: [number, number][];
  tops: Float32Array | null;
  credit: string;
  bytes: number;
  used: number;
}

const VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_n;
layout(location = 2) in vec2 a_uv;
uniform mat4 u_flat;
uniform vec2 u_tile;   // the tile's corner − the view's (mercator)
uniform float u_ts;    // mercator units per unit of a_pos
uniform float u_mpm;   // mercator units per metre up
uniform vec2 u_far;
uniform float u_base;  // the height that counts as the ground (m)
out vec3 v_pos;
out vec3 v_n;
out vec2 v_uv;
out float v_z;
void main() {
  float z = a_pos.z - u_base;
  v_pos = vec3(u_tile + a_pos.xy * u_ts, z * u_mpm);
  v_n = a_n;
  v_uv = a_uv;
  v_z = z;
  gl_Position = u_flat * vec4(v_pos, 1.0);
  // (MapLibre draws no further than where level ground meets the top of the screen: ground
  // lower than that lies past it, and would be cut off. What's near that end and past it is
  // squeezed in before it, in order: see squeeze)
  if (u_far.y > 0.0 && gl_Position.w > 0.0) {
    float x = (gl_Position.z / gl_Position.w - u_far.x) / u_far.y;
    if (x > 0.0) gl_Position.z = (u_far.x + u_far.y * x / (1.0 + x)) * gl_Position.w;
  }
}`;

/** the photograph → the surface's own colour: how it was lit taken back out, roughly */
const SURFACE = `
uniform sampler2D u_photo;
const float EXPOSED = 0.7;
vec3 light0() { return pbrSun(vec3(0.35, 0.3, 0.888)) / PBR_PI * 0.888 + pbrIrr(vec3(0.0, 0.0, 1.0), vec3(0.35, 0.3, 0.888)); }
vec3 surfaceOf(vec3 c, vec3 n) {
  c = -log(1.0 - min(c * 1.1, 0.97)) / (1.35 * EXPOSED);
  // (its own shadows, half lifted: ours fall where the sun is now)
  float l = dot(c, vec3(0.3, 0.6, 0.1));
  c *= clamp(pow(0.2 / max(l, 0.01), 0.22), 0.8, 1.7);
  // (a wall in a photograph was lit less than the street was)
  return clamp(c / light0() * mix(1.7, 1.0, clamp(n.z, 0.0, 1.0)), 0.0, 0.92);
}`;

/** how much of what's t (÷ 14 km, more from high up) off is haze: all of it at the horizon, as no fog of the map's covers this ground */
export const HAZE = `
float hazeOf(float t) { return mix((1.0 - exp(-t)) * 0.6, 1.0, smoothstep(0.9, 3.2, t)); }`;

const FS = (shadow: string) => `
precision highp float;
precision highp sampler2DShadow;
in vec3 v_pos;
in vec3 v_n;
in vec2 v_uv;
in float v_z;
uniform highp float u_base;
uniform vec3 u_cam;
uniform vec3 u_sun;
uniform float u_hazeK;
uniform float u_mpm;
uniform float u_shadowOff;
uniform mat4 u_see;        // (mercator − origin) → the screen
uniform sampler2D u_radar; // what was drawn on the ground: radar, warnings (on nothing: the map under them is clear)
uniform int u_hasRadar;
uniform float u_end;       // clip y where the flat map ends
#ifdef DEFERRED
layout(location = 0) out vec4 o_emit;
layout(location = 1) out vec4 o_sun;
layout(location = 2) out vec4 o_alb;
layout(location = 3) out vec4 o_nrm;
#else
out vec4 frag;
#endif
${GLSL_PBR}
${SURFACE}
${HAZE}
${GLSL_LIGHTS}
${GLSL_WATER}
uniform int u_hasWater;
uniform sampler2D u_wLevel; // how high the water lies, less u_wOrg.w (m) · known there
uniform sampler2D u_wKey;   // where it is, and its kind, on the level ground (WaterLayer's key)
uniform vec4 u_wOrg;        // our origin in the waves' frame (m), metres to a mercator unit, u_wLevel's zero
${shadow}
/** how much of the spot is water, and its kind */
vec2 wetAt(vec2 p, float px) {
  if (u_hasWater == 0) return vec2(0.0);
  vec4 q = u_see * vec4(v_pos.xy, 0.0, 1.0);
  vec2 uv = q.xy / q.w * 0.5 + 0.5, f = (p - u_wBox.xy) * u_wBox.z;
  if (q.w <= 0.0) return vec2(0.0);
  vec4 fd = texture(u_wField, vec2(f.x, 1.0 - f.y));
  vec3 k = texture(u_wKey, clamp(uv, 0.002, 0.998)).rgb;
  float a = k.r * smoothstep(u_end - 0.004, u_end - 0.05, uv.y * 2.0 - 1.0);
  // (its ground just off the picture: by the field, which is coarser)
  vec2 off = max(abs(uv - 0.5) - 0.5, 0.0);
  if (max(off.x, off.y) > 0.0) a = fd.r > 0.02 ? 1.0 : 0.0;
  if (a < 0.01) return vec2(0.0);
  // bridges, piers, boats: what stands above the water isn't
  vec2 l = texture(u_wLevel, clamp(vec2(f.x, 1.0 - f.y), 0.0, 1.0)).rg;
  if (l.g < 0.3) return vec2(0.0);
  float over = v_z + u_base - u_wOrg.w - l.r / l.g, may = 1.3 + px * 1.2;
  a *= 1.0 - smoothstep(may, may * 1.5 + 0.3, over);
  return vec2(a, clamp(floor(k.g / max(k.r, 0.1) * 5.0 + 0.5), 0.0, 3.0));
}
void main() {
  vec3 v = normalize((u_cam - v_pos) * vec3(1.0, -1.0, 1.0));
  vec2 wp = u_wOrg.xy + vec2(v_pos.x, -v_pos.y) * u_wOrg.z, wx = dFdx(wp), wy = dFdy(wp);
  vec3 n = normalize(v_n);
  if (dot(n, v) < 0.0) n = normalize(n - 1.02 * dot(n, v) * v);
  vec3 photo = texture(u_photo, v_uv).rgb;
  // radar lies on all of it, streets and roofs alike, as seen on the ground straight below
  vec4 radar = vec4(0.0);
  if (u_hasRadar == 1) {
    vec4 q = u_see * vec4(v_pos.xy, 0.0, 1.0);
    vec2 uv = q.xy / q.w * 0.5 + 0.5;
    // (what stands up at the picture's edge has its ground just off it: the nearest there is)
    if (q.w > 0.0 && all(greaterThan(uv, vec2(-0.5))) && all(lessThan(uv, vec2(1.5)))) {
      radar = textureLod(u_radar, clamp(uv, 0.002, 0.998), 0.0);
      radar = vec4(radar.rgb / max(radar.a, 0.01), radar.a * 0.8);
      // (it's drawn no further than the flat map goes: fade before that)
      radar.a *= smoothstep(u_end - 0.01, u_end - 0.2, uv.y * 2.0 - 1.0);
    }
  }
  Material m;
  m.albedo = surfaceOf(photo, n) * (1.0 - radar.a);
  m.rough = 0.85; m.metal = 0.0; m.f0 = vec3(0.04); m.ao = 1.0;
  // (as it shows in the shade: worked out for the sun, it would flood the streets with its colour)
  vec3 bare = surfaceOf(photo, n);
  m.emit = pbrSheet(radar, bare * pbrIrr(n, u_sun) * 0.5 * EXPOSED);
  // our water in place of theirs
  float lx = length(wx), ly = length(wy), fp = clamp(max(lx, ly), 1e-3, min(lx, ly) * 4.0 + 1e-3);
  vec2 wet = wetAt(wp, max(lx, ly));
  if (wet.x > 0.5) {
    Water w = waterAt(wp, wet.y, fp);
    // (the last few metres, the bottom shows)
    w.body = mix(w.body, bare, exp(-w.shore / 4.0) * 0.6);
    float clear = 1.0 - radar.a;
    vec3 sun = waterSun(w, v, u_sun) * clear;
#ifdef DEFERRED
    vec3 q4 = w.n / (abs(w.n.x) + abs(w.n.y) + abs(w.n.z));
    o_emit = vec4(m.emit, 1.0);
    o_sun = vec4(sun, min(sqrt(w.a2), 1.0));
    // (the fourth: how near the shore. Far off it only steps in Google's surface throw shade)
    o_alb = vec4(sqrt(waterAlb(w) * clear), 1.0 - smoothstep(250.0, 600.0, w.shore));
    // (the third: 1 says water)
    o_nrm = vec4(q4.xy * 0.5 + 0.5, 1.0, (1.0 - w.foam) * clear);
#else
    float F = waterF(w, v);
    vec3 c = (waterAlb(w) * clear * pbrIrr(vec3(0.0, 0.0, 1.0), u_sun) * (1.0 - F) + pbrEnv(waterR(w.n, w.a2, v), u_sun) * F * clear + sun * mix(1.0, shadowAt(v_pos + vec3(0.0, 0.0, u_shadowOff)), 1.0 - smoothstep(250.0, 600.0, w.shore))) * EXPOSED + m.emit;
    vec3 col = pbrDisplay(c) * 0.92;
    frag = vec4(mix(col, skyColor(-v, u_sun, false), hazeOf(length(u_cam - v_pos) * u_hazeK)), 1.0);
#endif
    return;
  }
  // (not on water: seen from above, a bridge's lamps are over it)
  m.emit += cityLights(v_pos.xy, v_z + u_base, v_z, n, -v, m.albedo) * (1.0 - radar.a);
  // walls of glass: high up, smooth, and dark or blue in the photograph
  float wall = 1.0 - smoothstep(0.2, 0.45, abs(n.z)), l = dot(photo, vec3(0.3, 0.6, 0.1));
  float glass = wall * smoothstep(18.0, 45.0, v_z) * clamp(smoothstep(0.22, 0.05, l) + smoothstep(0.02, 0.1, photo.b - photo.r), 0.0, 1.0) * 0.55;
#ifdef DEFERRED
  vec3 q3 = n / (abs(n.x) + abs(n.y) + abs(n.z));
  if (q3.z < 0.0) q3.xy = (1.0 - abs(q3.yx)) * vec2(q3.x < 0.0 ? -1.0 : 1.0, q3.y < 0.0 ? -1.0 : 1.0);
  o_emit = vec4(m.emit, 1.0);
  o_sun = vec4(pbrSunlit(m, n, v, u_sun), m.rough);
  o_alb = vec4(sqrt(m.albedo), 1.0);
  o_nrm = vec4(q3.xy * 0.5 + 0.5, sqrt(glass > 0.02 ? 0.18 : 0.04), glass);
#else
  pbrSunVis = shadowAt(v_pos + vec3(n.x, -n.y, n.z) * u_shadowOff);
  vec3 c = pbrShade(m, n, v, u_sun);
  c = (c - m.emit) * EXPOSED + m.emit;
  vec3 col = pbrDisplay(c);
  col = mix(vec3(dot(col, vec3(0.2126, 0.7152, 0.0722))), col, 0.85) * 0.92;
  col = mix(col, skyColor(-v, u_sun, false), hazeOf(length(u_cam - v_pos) * u_hazeK));
  frag = vec4(col, 1.0);
#endif
}`;

const FS_TOP = `#version 300 es
precision highp float;
#define FROM_ABOVE
in vec3 v_pos;
in vec3 v_n;
in vec2 v_uv;
in float v_z;
layout(location = 0) out vec4 o_h;
layout(location = 1) out vec4 o_wall;
layout(location = 2) out vec4 o_glow;
${GLSL_LIGHTS}
${GLSL_PBR}
${SURFACE}
void main() {
  o_h = vec4(v_z, min(v_z, 0.0), 0.0, 1.0);
  // (√ colour · masonry)
  vec3 c = surfaceOf(texture(u_photo, v_uv).rgb, vec3(0.0, 0.0, 1.0));
  o_wall = vec4(sqrt(c), 0.6);
  vec4 e = cityGlow(v_pos.xy, v_z, c);
  o_glow = vec4(sqrt(min(e.rgb, 1.0)), e.a);
}`;
const FS_DEPTH = `#version 300 es
precision mediump float;
void main() {}`;

interface Prog {
  p: WebGLProgram;
  U: (n: string) => WebGLUniformLocation | null;
}

/**
 * Where the squeezed end of the depths begins (as clip z), and how long it is: from 92% of
 * the way to the matrix's far end. Looking down there's next to nothing past it, and the
 * squeeze is too short to move the ground.
 */
export function squeeze(m: ArrayLike<number>): [number, number] {
  const ww = m[3] ** 2 + m[7] ** 2 + m[11] ** 2, a = (m[2] * m[3] + m[6] * m[7] + m[10] * m[11]) / ww, b = a * m[15] - m[14];
  const far = b / (a - 1), k = (b / far) * (far > 2.5 * m[15] ? 1 / 0.92 - 1 : 1e-3);
  return [1 - k, k];
}

export class PhotoTiles {
  on = false;
  /** the error allowed on screen (pixels): less is sharper, and costs more */
  pixels = 20;
  /** …more or less than that, as the machine keeps up while the view moves (the lighter presets) */
  adapt = false;
  /** what they may take of the graphics card's memory */
  budget = 600 * MB;
  /** the credits of what's on screen, most seen first */
  onCredits: (text: string) => void = () => {};
  /** it can't be had: a sentence for the person */
  onProblem: (text: string) => void = () => {};
  /** changes with what's standing */
  version = 0;
  /** the ground may be another height now */
  onGround: () => void = () => {};

  /** the water they wear in place of their own */
  water: Pick<WaterLayer, 'wear'> | null = null;
  /** lamps and windows by night */
  readonly lights = new CityLights();

  private g: WebGL2RenderingContext | null = null;
  private repaint: () => void = () => {};
  private progs = new Map<string, Prog>();
  private root: Tile | null = null;
  private rootAt = 0;
  private asking = false;
  private session = '';
  private stopped = false;
  private workers: Worker[] = [];
  private asked = new Map<number, Tile>();
  /** come, and not on the card yet */
  private inbox: Tile[] = [];
  private lists = 0;
  private nextId = 0;
  private turn = 0;
  private held = new Set<Tile>();
  private bytes = 0;
  /** the tiles that know the ground's height, by place (topAt) */
  private index: Map<number, Tile[]>[] = CELLS.map(() => new Map());
  /** what stands round the view, in sight or not, for what it shades (cover) */
  private round: { list: Tile[]; key: string; at: number; from: number; x: number; y: number; r: number }[] = [];
  private more: Tile[] = [];
  /** asked for only for that */
  private spare = new Set<Tile>();
  private shown: Tile[] = [];
  private shownKey = '';
  private waiting = 0;
  private coarse = 1;
  /** `adapt`'s share of `pixels`, the least it may be, and the frame times it goes by */
  private share = 1;
  private floor = 0.6;
  private floorAt = 0;
  private times: number[] = [];
  private last = 0;
  private lastView = '';
  private base = 0;
  private baseAt: [number, number] | null = null;
  private baseKnown = false;
  private baseDone = false;
  /** where the ground's height is on its way to, since when */
  private baseTo: number | null = null;
  private baseT = 0;
  private looked: [number, number] = [0, 0];
  private levelled = -1;
  private credits = '';
  private radar: WebGLTexture | null = null;
  private radarSize = [0, 0];
  private radarOk = false;
  private counts = { list: 0, tile: 0, failed: 0, root: 0 };

  constructor(
    private key: string,
    private shadowGlsl: string,
  ) {}

  get ready(): boolean {
    return !this.on || this.stopped || (!!this.root && !this.waiting && this.asked.size <= this.spare.size && !this.inbox.length && !this.lists);
  }
  get drawing(): boolean {
    return this.on && this.shown.length > 0;
  }
  stats() {
    return { shown: this.shown.length, held: this.held.size, mb: Math.round(this.bytes / MB), waiting: this.waiting, base: this.base, coarse: this.coarse, ease: this.share, stopped: this.stopped, ...this.counts };
  }

  attach(g: WebGL2RenderingContext, repaint: () => void) {
    this.g = g;
    this.repaint = repaint;
  }
  detach() {
    this.clear();
    for (const { p } of this.progs.values()) this.g?.deleteProgram(p);
    this.progs.clear();
    this.g = null;
  }
  /** everything off the graphics card; the way in (`root`) is kept, as it's what's paid for */
  clear() {
    this.lights.clear(this.g);
    for (const t of [...this.held]) this.drop(t);
    for (const w of this.workers) w.terminate();
    this.workers = [];
    for (const t of this.asked.values()) t.state = 'none';
    this.asked.clear();
    for (const t of this.inbox) {
      t.state = 'none';
      for (const p of t.got?.parts ?? []) p.image?.close();
      t.got = null;
    }
    this.inbox = [];
    this.shown = [];
    this.shownKey = '';
    this.round = [];
    this.more = [];
    this.spare.clear();
    if (this.radar) this.g?.deleteTexture(this.radar);
    this.radar = null;
    this.radarSize = [0, 0];
    this.radarOk = false;
    this.version++;
  }

  // ---- getting them

  private address(uri: string): string {
    const u = new URL(uri, HOST);
    const s = u.searchParams.get('session');
    if (s) this.session = s;
    else if (this.session) u.searchParams.set('session', this.session);
    u.searchParams.set('key', this.key);
    return u.href;
  }

  private tile(raw: RawTile): Tile {
    const uri = raw.contents?.[0]?.uri ?? raw.content?.uri ?? null;
    return {
      raw, error: raw.geometricError, box: raw.boundingVolume.box ?? [], kids: null, uri, list: !!uri && /\.json(\?|$)/.test(uri),
      state: 'none', got: null, parts: [], origin: [0, 0], bounds: [], level: [], tops: null, credit: '', bytes: 0, used: 0,
    };
  }
  private kids(t: Tile): Tile[] {
    return (t.kids ??= t.list ? [] : (t.raw.children ?? []).map((c) => this.tile(c)));
  }

  private async open() {
    if (this.asking || this.stopped) return;
    this.asking = true;
    try {
      this.counts.root++;
      const r = await fetch(`${HOST}/v1/3dtiles/root.json?key=${encodeURIComponent(this.key)}`);
      if (!r.ok) {
        this.stopped = true;
        this.onProblem(
          r.status === 429 ? "Today's limit for Google's 3D map is used up"
          : r.status === 403 || r.status === 400 || r.status === 401 ? "Google refused the key: check it's allowed here, and that Map Tiles API and billing are on"
          : `Google's 3D map isn't available (${r.status})`,
        );
        return;
      }
      const j = (await r.json()) as { root: RawTile };
      this.clear();
      this.session = '';
      this.root = this.tile(j.root);
      this.rootAt = performance.now();
    } catch {
      this.stopped = true;
      this.onProblem("Google's 3D map can't be reached");
    } finally {
      this.asking = false;
      this.repaint();
    }
  }
  /** another preset: judged afresh */
  rejudge() {
    this.share = 1;
    this.floor = 0.6;
    this.times = [];
  }
  private judge(view: string) {
    const now = performance.now(), dt = now - this.last, moving = view !== this.lastView;
    this.last = now;
    this.lastView = view;
    if (!this.adapt) return;
    // (a long gap is a map at rest; frames that brought new tiles say little of the next)
    if (!moving || dt > 250 || this.inbox.length) return;
    if (this.times.push(dt) < 45) return;
    const mid = this.times.sort((x, y) => x - y)[22];
    this.times = [];
    if (now - this.floorAt > 60000) this.floor = 0.6;
    if (mid > 32 && this.share < 1.5) {
      this.floorAt = now;
      // (what was too much isn't tried again for a minute, or it would swing to and fro)
      this.floor = this.share = Math.min(1.5, this.share * 1.15);
    } else if (mid < 20 && this.share > this.floor) this.share = Math.max(this.floor, this.share * 0.88);
  }

  /** switched to again after it failed: another go */
  retry() {
    this.stopped = false;
  }

  private async openList(t: Tile) {
    t.state = 'loading';
    this.lists++;
    const root = this.root;
    try {
      const r = await fetch(this.address(t.uri!));
      if (!r.ok) throw new Error(`${r.status}`);
      const j = (await r.json()) as { root: RawTile };
      t.kids = [this.tile(j.root)];
      t.state = 'ready';
      this.counts.list++;
    } catch {
      t.state = 'failed';
      this.counts.failed++;
    }
    this.lists--;
    if (root === this.root) this.repaint();
  }

  private ask(t: Tile) {
    if (!this.workers.length)
      for (let i = 0, n = Math.max(2, Math.min(6, Math.floor((navigator.hardwareConcurrency || 4) / 3))); i < n; i++) {
        const w = new Worker(new URL('./photo.worker.ts', import.meta.url), { type: 'module' });
        w.onmessage = (e: MessageEvent<PhotoResult>) => {
          const got = this.asked.get(e.data.id);
          this.asked.delete(e.data.id);
          if (!got) return;
          this.spare.delete(got);
          if (e.data.error) {
            if (!this.counts.failed++) console.warn('photoreal tile:', e.data.error);
            got.state = 'failed';
          } else {
            got.got = e.data;
            this.inbox.push(got);
          }
          this.repaint();
        };
        this.workers.push(w);
      }
    const id = ++this.nextId;
    t.state = 'loading';
    this.asked.set(id, t);
    this.workers[id % this.workers.length].postMessage({ id, url: this.address(t.uri!) } satisfies PhotoRequest);
  }

  private upload(g: WebGL2RenderingContext, t: Tile) {
    const r = t.got!;
    t.got = null;
    t.origin = r.origin!;
    t.bounds = r.bounds!;
    t.level = r.level!;
    t.tops = r.tops!;
    t.credit = r.credit ?? '';
    const aniso = g.getExtension('EXT_texture_filter_anisotropic');
    for (const p of r.parts!) {
      const vao = g.createVertexArray()!, bufs = [0, 1, 2, 3].map(() => g.createBuffer()!);
      g.bindVertexArray(vao);
      ([[p.pos, 3, g.FLOAT, false], [p.nrm, 4, g.BYTE, true], [p.uv, 2, g.FLOAT, false]] as const).forEach(([d, n, type, norm], i) => {
        g.bindBuffer(g.ARRAY_BUFFER, bufs[i]);
        g.bufferData(g.ARRAY_BUFFER, d, g.STATIC_DRAW);
        g.enableVertexAttribArray(i);
        g.vertexAttribPointer(i, i === 1 ? 3 : n, type, norm, i === 1 ? 4 : 0, 0);
        t.bytes += d.byteLength;
      });
      g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, bufs[3]);
      g.bufferData(g.ELEMENT_ARRAY_BUFFER, p.idx, g.STATIC_DRAW);
      g.bindVertexArray(null);
      t.bytes += p.idx.byteLength;
      let tex: WebGLTexture | null = null;
      if (p.image) {
        const { width: w, height: h } = p.image;
        tex = g.createTexture();
        g.activeTexture(g.TEXTURE0);
        g.bindTexture(g.TEXTURE_2D, tex);
        g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
        g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        g.texStorage2D(g.TEXTURE_2D, Math.floor(Math.log2(Math.max(w, h))) + 1, g.SRGB8_ALPHA8, w, h);
        g.texSubImage2D(g.TEXTURE_2D, 0, 0, 0, g.RGBA, g.UNSIGNED_BYTE, p.image);
        g.generateMipmap(g.TEXTURE_2D);
        g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
        g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
        g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
        if (aniso) g.texParameterf(g.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 4);
        g.bindTexture(g.TEXTURE_2D, null);
        t.bytes += w * h * 5.33;
        p.image.close();
      }
      t.parts.push({ vao, bufs, tex, count: p.idx.length, type: p.idx instanceof Uint16Array ? g.UNSIGNED_SHORT : g.UNSIGNED_INT });
    }
    t.state = 'ready';
    this.held.add(t);
    this.file(t, true);
    this.surface++;
    if (t.error <= 300 && t.tops) {
      this.news.push({ v: this.surface, b: t.bounds.slice(0, 4).map((d, i) => t.origin[i & 1] + d / AROUND) });
      if (this.news.length > 900) this.news.splice(0, 300);
    }
    if (t.error < 40) this.onGround();
    this.bytes += t.bytes;
    this.counts.tile++;
  }
  private drop(t: Tile) {
    const g = this.g;
    this.file(t, false);
    for (const p of t.parts) {
      g?.deleteVertexArray(p.vao);
      for (const b of p.bufs) g?.deleteBuffer(b);
      if (p.tex) g?.deleteTexture(p.tex);
    }
    t.parts = [];
    this.bytes -= t.bytes;
    t.bytes = 0;
    t.state = 'none';
    this.held.delete(t);
    this.surface++;
  }

  // ---- which ones

  /**
   * Which tiles to draw this frame, and the next to fetch. `flat`: (mercator − origin) →
   * clip; `mpm`: mercator units per metre; `h`: the picture's height.
   */
  prepare(flat: ArrayLike<number>, origin: [number, number], mpm: number, h: number) {
    const g = this.g;
    if (!g || !this.on) return;
    if (!this.root || performance.now() - this.rootAt > SESSION) {
      void this.open();
      if (!this.root) return;
    }
    // onto the card, a few milliseconds' worth a frame
    const until = performance.now() + 4;
    while (this.inbox.length && performance.now() < until) this.upload(g, this.inbox.shift()!);
    if (this.inbox.length) this.repaint();
    this.turn++;
    const lon = (origin[0] - 0.5) * 2 * Math.PI, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * origin[1])));
    if (!this.baseAt || Math.hypot(this.baseAt[0] - origin[0], this.baseAt[1] - origin[1]) * AROUND > 60000) {
      this.baseAt = origin;
      this.baseDone = this.baseKnown = false;
    }
    const sl = Math.sin(lat), cl = Math.cos(lat), so = Math.sin(lon), co = Math.cos(lon);
    const N = A / Math.sqrt(1 - E2 * sl * sl), H = this.base;
    const at = [(N + H) * cl * co, (N + H) * cl * so, (N * (1 - E2) + H) * sl];
    // the view's own metres (east, north, up) → clip, its edges, and the camera
    const P = mul(flat, [mpm, 0, 0, 0, 0, -mpm, 0, 0, 0, 0, mpm, 0, 0, 0, 0, 1]);
    const inv = invert(P);
    if (!inv) return;
    const cam = [inv[8] / inv[11], inv[9] / inv[11], inv[10] / inv[11]];
    const sides = [0, 1, 2, 3].map((i) => {
      const r = i >> 1, s = i & 1 ? -1 : 1;
      const q = [0, 1, 2, 3].map((k) => P[k * 4 + 3] + s * P[k * 4 + r]);
      const l = Math.hypot(q[0], q[1], q[2]);
      return q.map((v) => v / l);
    });
    // (in metres: w itself counts in pixels)
    const aw = Math.hypot(P[3], P[7], P[11]), ahead = [P[3], P[7], P[11], P[15]].map((v) => v / aw);
    const px = Math.hypot(P[1], P[5], P[9]) / Math.hypot(P[3], P[7], P[11]) * (h / 2);
    this.judge(`${origin} ${flat[0]} ${flat[5]} ${flat[10]} ${flat[1]}`);
    const most = this.pixels * this.coarse * (this.adapt ? this.share : 1);

    const c: V3 = [0, 0, 0], a: V3[] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const turnTo = (x: number, y: number, z: number, o: V3) => {
      o[0] = -so * x + co * y;
      o[1] = -sl * co * x - sl * so * y + cl * z;
      o[2] = cl * co * x + cl * so * y + sl * z;
    };
    /** pixels its error would show as; −1 out of sight */
    const look = (t: Tile): number => {
      const b = t.box;
      if (b.length < 12) return Infinity;
      turnTo(b[0] - at[0], b[1] - at[1], b[2] - at[2], c);
      let size = 0;
      for (let i = 0; i < 3; i++) {
        turnTo(b[3 + i * 3], b[4 + i * 3], b[5 + i * 3], a[i]);
        size += Math.hypot(...a[i]);
      }
      // (the map is flat: undo the Earth's curve. Only for what's small beside the Earth.)
      const near = size < 2e5;
      // (how high the ground is here isn't known yet: anything straight above or below will do)
      if (near) c[2] = this.baseKnown ? c[2] + (c[0] * c[0] + c[1] * c[1]) / (2 * A) : 0;
      // (whole countries: is the view anywhere near?)
      else if ([0, 1, 2].some((i) => Math.abs(c[0] * a[i][0] + c[1] * a[i][1] + c[2] * a[i][2]) / (Math.hypot(...a[i]) || 1) > Math.hypot(...a[i]) + 1.5e5)) return -1;
      if (near)
        for (const s of sides) {
          const r = Math.abs(s[0] * a[0][0] + s[1] * a[0][1] + s[2] * a[0][2]) + Math.abs(s[0] * a[1][0] + s[1] * a[1][1] + s[2] * a[1][2]) + Math.abs(s[0] * a[2][0] + s[1] * a[2][1] + s[2] * a[2][2]);
          if (s[0] * c[0] + s[1] * c[1] + s[2] * c[2] + s[3] < -r * 1.05 - 5) return -1;
        }
      const w = ahead[0] * c[0] + ahead[1] * c[1] + ahead[2] * c[2] + ahead[3];
      if (near && w < -size) return -1;
      // how far the camera is from the box
      let d2 = 0;
      const e = [cam[0] - c[0], cam[1] - c[1], cam[2] - c[2]];
      for (let i = 0; i < 3; i++) {
        const l = Math.hypot(...a[i]) || 1, k = Math.abs(e[0] * a[i][0] + e[1] * a[i][1] + e[2] * a[i][2]) / l - l;
        if (k > 0) d2 += k * k;
      }
      return (Math.min(t.error, 1e9) * px) / Math.max(Math.sqrt(d2), 1);
    };

    const list: Tile[] = [], want: { t: Tile; k: number }[] = [];
    const need = (t: Tile, seen: number) => {
      t.used = this.turn;
      if (t.state === 'none') want.push({ t, k: t.error * 1e6 + Math.min(seen, 1e5) });
    };
    /** put what covers `t` on the list; false if something's still missing */
    const pick = (t: Tile): boolean => {
      const seen = look(t);
      if (seen < 0) return true;
      if (t.list) {
        if (t.state === 'none' && this.lists < 32) void this.openList(t);
        if (t.state !== 'ready') return t.state === 'failed';
        return pick(t.kids![0]);
      }
      const kids = this.kids(t), n = list.length;
      // (coarse ones too, on the way down: something to show meanwhile, and past the edge)
      const drawable = !!t.uri && t.error < 1500;
      // (but for the last step before what's wanted: a quarter of them all, seen for a moment)
      if (drawable && (!(kids.length && t.uri) || seen <= most || seen > most * 2.1)) need(t, seen);
      else t.used = this.turn;
      if (kids.length && (seen > most || !t.uri)) {
        let all = true;
        for (const k of kids) all = pick(k) && all;
        if (all) return true;
        if (t.state === 'ready') {
          list.length = n;
          list.push(t);
          return true;
        }
        return false;
      }
      if (!t.uri) return true;
      if (!drawable) need(t, seen);
      if (t.state === 'ready') list.push(t);
      else if (kids.length && kids.every((k) => !k.list && k.state === 'ready')) {
        // (zooming out: the finer ones stay till it's there)
        for (const k of kids) {
          k.used = this.turn;
          if (look(k) >= 0) list.push(k);
        }
        return true;
      }
      return t.state === 'ready' || t.state === 'failed';
    };
    pick(this.root!);
    want.sort((x, y) => y.k - x.k);
    this.waiting = want.length;
    for (const w of want) {
      if (this.asked.size >= 32) break;
      this.ask(w.t);
    }
    // (what's only there for its shade: once there's nothing better to do)
    for (const r of this.round) if (r) for (const t of r.list) t.used = this.turn;
    while (this.more.length && this.asked.size < 6) {
      const t = this.more.shift()!;
      if (t.state !== 'none') continue;
      this.spare.add(t);
      this.ask(t);
    }

    // room: the longest unseen go first; if what's in sight alone is too much, less detail
    if (this.bytes > this.budget) {
      const old = [...this.held].filter((t) => t.used !== this.turn).sort((x, y) => x.used - y.used);
      for (const t of old) {
        if (this.bytes < this.budget * 0.9) break;
        this.drop(t);
      }
      if (this.bytes > this.budget) this.coarse = Math.min(4, this.coarse * 1.05);
    } else if (this.coarse > 1 && this.bytes < this.budget * 0.6) this.coarse = Math.max(1, this.coarse * 0.99);

    const key = list.map((t) => t.uri).join();
    if (key !== this.shownKey) {
      this.shownKey = key;
      this.shown = list;
      this.version++;
      this.credit();
    }
    this.level(origin, cam, mpm);
  }

  /** the ground's height round here: the map's own layers all count from it */
  private level(origin: [number, number], cam: number[], mpm: number) {
    this.ease();
    // (settled: only looked at again when there's other ground in view)
    const moved = Math.hypot(origin[0] - this.looked[0], origin[1] - this.looked[1]) > Math.max(cam[2] * 0.1, 20) * mpm;
    if (this.baseDone && this.levelled === this.version && !moved) return;
    const settled = !this.waiting && !this.asked.size && !this.inbox.length;
    if (this.baseDone && !settled) return;
    this.levelled = this.version;
    this.looked = origin;
    // (seen from high up, no tile is that fine)
    const fine = Math.max(70, Math.min(600, Math.min(...this.shown.map((t) => t.error)) * 1.1));
    const lows = this.shown
      .filter((t) => {
        // (from its nearest side: coarse ones are kilometres wide)
        const x = (origin[0] - t.origin[0]) * AROUND, y = (origin[1] - t.origin[1]) * AROUND, b = t.bounds;
        return t.error <= fine && Math.hypot(Math.max(b[0] - x, x - b[2], 0), Math.max(b[1] - y, y - b[3], 0)) < 1500;
      })
      .flatMap((t) => t.level)
      .sort((x, y) => x[0] - y[0]);
    // of all that lies level round here (streets, water, roofs), the height a quarter is under
    let left = lows.reduce((s, l) => s + l[1], 0) / 4, b = lows[0]?.[0] ?? NaN;
    for (const [h, area] of lows) {
      b = h;
      if ((left -= area) <= 0) break;
    }
    // (among hills that can be far from the ground looked at: no farther than a quarter of the
    // camera's height, and high enough that the camera's over what's under it)
    const near: number[] = [];
    const gap = Math.max(20, Math.min(400, cam[2] * 0.06)) * mpm;
    for (let i = 0; i < 144; i++) {
      const h = this.topAt(origin[0] + ((i % 12) - 5.5) * gap, origin[1] + (Math.floor(i / 12) - 5.5) * gap);
      if (h !== null) near.push(h);
    }
    const here = near.sort((x, y) => x - y)[near.length >> 2];
    if (Number.isNaN(b)) {
      if (here === undefined) return;
      b = here;
    }
    if (here !== undefined) b = Math.max(here - cam[2] * 0.25, Math.min(here + cam[2] * 0.25, b));
    for (const [i, j] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const under = this.topAt(origin[0] + (cam[0] + i * 40) * mpm, origin[1] - (cam[1] + j * 40) * mpm);
      if (under !== null) b = Math.max(b, under + 30 + Math.min(120, cam[2] * 0.05) - cam[2]);
    }
    // (once it's all there it stays, or it would creep up and down as the map moves: until
    // the ground has really climbed or dropped, as on the way from the shore to the hills)
    if (Math.abs(b - (this.baseTo ?? this.base)) > (this.baseDone ? Math.max(12, cam[2] * 0.05) : 0.3)) {
      this.baseTo = b;
      // (the first time, or somewhere else altogether: there at once)
      if (!this.baseKnown) this.baseT = -1e9;
      this.ease();
    }
    this.baseKnown = true;
    if (settled && (lows.length > 3 || near.length > 40)) this.baseDone = true;
  }

  /** …it gets there gently: the whole picture hangs on it */
  private ease() {
    if (this.baseTo === null) return;
    const now = performance.now(), dt = now - this.baseT, left = this.baseTo - this.base;
    this.baseT = now;
    const k = dt > 1000 && dt < 1e8 ? 0.05 : 1 - Math.exp(-dt / 180);
    if (Math.abs(left) < 0.3 || k > 0.999) {
      this.base = this.baseTo;
      this.baseTo = null;
    } else this.base += left * k;
    this.repaint();
  }

  private credit() {
    const n = new Map<string, number>();
    for (const t of this.shown) for (const c of t.credit.split(';')) if (c.trim()) n.set(c.trim(), (n.get(c.trim()) ?? 0) + 1);
    const text = [...n].sort((x, y) => y[1] - x[1]).map(([c]) => c).join('; ');
    if (text !== this.credits) this.onCredits((this.credits = text));
  }

  /** goes up when tiles come or go (trees stand anew) */
  surface = 0;
  /** the latest to come: surface's number then, and where (mercator) */
  private news: { v: number; b: number[] }[] = [];
  /** has anything come there (mercator: west, north, east, south) since surface was `v`? */
  changed(v: number, x0: number, y0: number, x1: number, y1: number): boolean {
    if (v < 0 || (this.news.length && this.news[0].v > v + 1 && this.news.length >= 600)) return true;
    for (let i = this.news.length - 1; i >= 0 && this.news[i].v > v; i--) {
      const b = this.news[i].b;
      if (b[0] < x1 && b[2] > x0 && b[1] < y1 && b[3] > y0) return true;
    }
    return false;
  }
  get ground(): number {
    return this.base;
  }
  /** the radar and warnings lying on it this frame */
  get worn(): WebGLTexture | null {
    return this.radarOk ? this.radar : null;
  }
  /** the height of what's on top there (m above the ellipsoid: less `ground` for the map's own), from the finest tile at hand; null: none */
  heightAt(lon: number, lat: number): number | null {
    const s = Math.sin((lat * Math.PI) / 180), top = this.topAt(lon / 360 + 0.5, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI));
    return top;
  }
  /** the same, by mercator 0…1, in metres above the ellipsoid */
  topAt(mx: number, my: number): number | null {
    let top: number | null = null, error = 300;
    for (let i = 0; i < CELLS.length; i++) for (const t of this.index[i].get(Math.floor(mx * CELLS[i]) * CELLS[i] + Math.floor(my * CELLS[i])) ?? NONE) {
      if (t.error > error * 1.01 || !t.tops) continue;
      const b = t.bounds, x = Math.floor((((mx - t.origin[0]) * AROUND - b[0]) / (b[2] - b[0])) * GRID), y = Math.floor((((my - t.origin[1]) * AROUND - b[1]) / (b[3] - b[1])) * GRID);
      if (x < 0 || y < 0 || x >= GRID || y >= GRID) continue;
      const h = t.tops[y * GRID + x];
      if (Number.isNaN(h)) continue;
      // (tiles come in layers: one may have the ground, another what stands on it)
      top = t.error < error * 0.99 || top === null ? h : Math.max(top, h);
      error = t.error;
    }
    return top;
  }

  /** into the index, or out of it */
  private file(t: Tile, add: boolean) {
    if (t.error > 300 || !t.tops) return;
    const b = t.bounds, wide = Math.max(b[2] - b[0], b[3] - b[1]) / AROUND;
    let i = 0;
    while (i < CELLS.length - 1 && wide * CELLS[i] > 6) i++;
    const n = CELLS[i], m = this.index[i], at = (o: number, d: number) => Math.floor((o + d / AROUND) * n);
    for (let x = at(t.origin[0], b[0]); x <= at(t.origin[0], b[2]); x++)
      for (let y = at(t.origin[1], b[1]); y <= at(t.origin[1], b[3]); y++) {
        const k = x * n + y, l = m.get(k);
        if (add) l ? l.push(t) : m.set(k, [t]);
        else if (l && l.length > 1) l.splice(l.indexOf(t), 1);
        else m.delete(k);
      }
  }

  /**
   * Everything within a square (middle, half its side: mercator), in sight or not: what may
   * throw its shade into the view. As fine as `error` (m) where that's at hand; four times
   * coarser is sent for if it isn't. Kept as number `i`; its key changes when it does.
   */
  cover(i: number, x: number, y: number, r: number, error: number): string {
    const was = this.round[i], now = performance.now();
    if (!this.root || !this.on) return '';
    if (was && was.x === x && was.y === y && was.r === r && (was.from === this.surface || now - was.at < 400)) return was.key;
    const lon = (x - 0.5) * 2 * Math.PI, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y)));
    const sl = Math.sin(lat), cl = Math.cos(lat), so = Math.sin(lon), co = Math.cos(lon), N = A / Math.sqrt(1 - E2 * sl * sl);
    const half = r * AROUND * cl, at = [N * cl * co, N * cl * so, N * (1 - E2) * sl], list: Tile[] = [], more: Tile[] = [];
    error *= this.coarse;
    const near = (t: Tile): boolean => {
      const b = t.box;
      if (b.length < 12) return true;
      const e = (o: number, d: number[]) => -so * (b[o] - d[0]) + co * (b[o + 1] - d[1]);
      const n = (o: number, d: number[]) => -sl * co * (b[o] - d[0]) - sl * so * (b[o + 1] - d[1]) + cl * (b[o + 2] - d[2]);
      const O = [0, 0, 0], size = Math.hypot(b[3], b[4], b[5]) + Math.hypot(b[6], b[7], b[8]) + Math.hypot(b[9], b[10], b[11]);
      if (size > 2e5) return Math.hypot(b[0] - at[0], b[1] - at[1], b[2] - at[2]) < size + half * 1.5 + 2e4;
      const ex = Math.abs(e(3, O)) + Math.abs(e(6, O)) + Math.abs(e(9, O)), ey = Math.abs(n(3, O)) + Math.abs(n(6, O)) + Math.abs(n(9, O));
      return Math.abs(e(0, at)) < half + ex && Math.abs(n(0, at)) < half + ey;
    };
    const pick = (t: Tile): boolean => {
      if (!near(t)) return true;
      if (t.list) {
        if (t.state === 'none' && this.lists < 4 && t.error > error * 4) void this.openList(t);
        return t.state === 'ready' ? pick(t.kids![0]) : t.state === 'failed';
      }
      const kids = this.kids(t), n = list.length, own = !!t.uri && t.error < 1500;
      if (kids.length && (t.error > error || !t.uri)) {
        let all = true;
        if (own && t.error <= error * 4 && !kids.every((k) => k.state === 'ready' || !near(k))) all = false;
        else for (const k of kids) all = pick(k) && all;
        if (all) return true;
        if (own && t.state === 'ready') {
          list.length = n;
          list.push(t);
          return true;
        }
        if (own && t.state === 'none') more.push(t);
        return false;
      }
      if (!t.uri) return true;
      if (t.state === 'none') more.push(t);
      if (t.state === 'ready') list.push(t);
      return t.state === 'ready' || t.state === 'failed';
    };
    pick(this.root);
    // (coarse ones first: they stand in for the rest)
    this.more = [...new Set([...this.more, ...more])].filter((t) => t.state === 'none').sort((a, b) => b.error - a.error).slice(0, 400);
    if (this.more.length) this.repaint();
    const key = list.map((t) => t.uri).join();
    this.round[i] = { list, key: was && was.list.map((t) => t.uri).join() === key ? was.key : `${++this.covers}`, at: now, from: this.surface, x, y, r };
    return this.round[i].key;
  }
  private covers = 0;
  /** some of what's round the view is still to come */
  get filling(): boolean {
    return this.on && this.more.length > 0;
  }

  // ---- drawing them

  private prog(g: WebGL2RenderingContext, name: string, make: () => string): Prog {
    let r = this.progs.get(name);
    if (!r) {
      const p = g.createProgram()!;
      for (const [type, src] of [[g.VERTEX_SHADER, VS], [g.FRAGMENT_SHADER, make()]] as const) {
        const s = g.createShader(type)!;
        g.shaderSource(s, src);
        g.compileShader(s);
        if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(s) ?? 'photo shader');
        g.attachShader(p, s);
        g.deleteShader(s);
      }
      g.linkProgram(p);
      if (!g.getProgramParameter(p, g.LINK_STATUS)) throw new Error(g.getProgramInfoLog(p) ?? 'photo link');
      const at = new Map<string, WebGLUniformLocation | null>();
      r = {
        p,
        U: (n) => {
          if (!at.has(n)) at.set(n, g.getUniformLocation(p, n));
          return at.get(n)!;
        },
      };
      this.progs.set(name, r);
    }
    g.useProgram(r.p);
    return r;
  }

  /** every tile through program `U`; `m`: (mercator − origin) → clip */
  private each(g: WebGL2RenderingContext, U: Prog['U'], m: ArrayLike<number>, origin: [number, number], mpm: number, photo: boolean, list = this.shown, base = this.base) {
    g.uniformMatrix4fv(U('u_flat'), false, new Float32Array(m));
    g.uniform1f(U('u_ts'), 1 / AROUND);
    g.uniform1f(U('u_mpm'), mpm);
    g.uniform1f(U('u_base'), base);
    if (photo) g.uniform1i(U('u_photo'), 0);
    g.activeTexture(g.TEXTURE0);
    for (const t of list) {
      const x = t.origin[0] - origin[0], y = t.origin[1] - origin[1];
      if (!t.parts.length || this.missed(m, t, x, y, mpm, base)) continue;
      g.uniform2f(U('u_tile'), x, y);
      for (const p of t.parts) {
        if (photo) g.bindTexture(g.TEXTURE_2D, p.tex);
        g.bindVertexArray(p.vao);
        g.drawElements(g.TRIANGLES, p.count, p.type, 0);
      }
    }
    g.bindVertexArray(null);
    g.bindTexture(g.TEXTURE_2D, null);
  }
  private missed(m: ArrayLike<number>, t: Tile, x: number, y: number, mpm: number, base: number): boolean {
    const b = t.bounds, out = [0, 0, 0, 0];
    for (let i = 0; i < 8; i++) {
      const px = x + b[i & 1 ? 2 : 0] / AROUND, py = y + b[i & 2 ? 3 : 1] / AROUND, pz = (b[i & 4 ? 5 : 4] - base) * mpm;
      const cx = m[0] * px + m[4] * py + m[8] * pz + m[12], cy = m[1] * px + m[5] * py + m[9] * pz + m[13], w = m[3] * px + m[7] * py + m[11] * pz + m[15];
      if (cx < -w) out[0]++;
      if (cx > w) out[1]++;
      if (cy < -w) out[2]++;
      if (cy > w) out[3]++;
    }
    return out.includes(8);
  }

  /** the map as it is now, under them: radar and warnings, on nothing */
  noteMap(g: WebGL2RenderingContext) {
    this.radarOk = false;
    if (!this.drawing) return;
    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    g.activeTexture(g.TEXTURE0);
    if (!this.radar || this.radarSize[0] !== vp[2] || this.radarSize[1] !== vp[3]) {
      if (this.radar) g.deleteTexture(this.radar);
      this.radar = g.createTexture();
      this.radarSize = [vp[2], vp[3]];
      g.bindTexture(g.TEXTURE_2D, this.radar);
      g.texStorage2D(g.TEXTURE_2D, 1, g.RGBA8, vp[2], vp[3]);
      for (const [k, v] of [[g.TEXTURE_MIN_FILTER, g.LINEAR], [g.TEXTURE_MAG_FILTER, g.LINEAR], [g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE], [g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE]]) g.texParameteri(g.TEXTURE_2D, k, v);
    }
    g.bindTexture(g.TEXTURE_2D, this.radar);
    g.copyTexSubImage2D(g.TEXTURE_2D, 0, 0, 0, vp[0], vp[1], vp[2], vp[3]);
    g.bindTexture(g.TEXTURE_2D, null);
    this.radarOk = true;
  }

  /** onto the screen's target: their materials for the traced light, or lit here */
  draw(g: WebGL2RenderingContext, v: Pick<PlantView, 'flat' | 'origin' | 'cam' | 'sun' | 'sky'>, steady: ArrayLike<number>, mpm: number, deferred: boolean, setShadow: (U: Prog['U']) => void, shadowOff: number) {
    if (!this.drawing || !v.cam) return;
    const { U } = this.prog(g, deferred ? 'd' : 'f', () => `#version 300 es\n${deferred ? '#define DEFERRED\n' : ''}${FS(this.shadowGlsl)}`);
    g.uniform3f(U('u_cam'), ...v.cam);
    g.uniform3f(U('u_sun'), ...v.sun);
    g.uniform1f(U('u_hazeK'), 1 / Math.max(14000 * mpm, v.cam[2] * 5));
    g.uniform1f(U('u_shadowOff'), shadowOff);
    g.uniform2f(U('u_far'), ...squeeze(steady));
    g.uniform1f(U('u_end'), v.sky);
    g.uniformMatrix4fv(U('u_see'), false, new Float32Array(steady));
    g.uniform1i(U('u_hasRadar'), this.radarOk ? 1 : 0);
    setShadow(U);
    g.uniform1i(U('u_radar'), 2);
    g.activeTexture(g.TEXTURE2);
    g.bindTexture(g.TEXTURE_2D, this.radarOk ? this.radar : null);
    this.lights.bind(g, U, 3, v.origin, mpm, 5);
    if (!this.water?.wear(g, U, 8, v.origin)) {
      g.uniform1i(U('u_hasWater'), 0);
      // (its places still count as read: whatever was left in them may be what's being drawn into)
      for (let i = 8; i < 12; i++) {
        g.activeTexture(g.TEXTURE0 + i);
        g.bindTexture(g.TEXTURE_2D, null);
      }
    }
    this.each(g, U, v.flat, v.origin, mpm, true);
    this.lights.unbind(g, 3);
    g.activeTexture(g.TEXTURE2);
    g.bindTexture(g.TEXTURE_2D, null);
    g.activeTexture(g.TEXTURE0);
  }
  /** from above, into the light's square number `i` (see cover): heights over `base`, and colours */
  drawTop(g: WebGL2RenderingContext, m: ArrayLike<number>, origin: [number, number], mpm: number, i: number, base: number) {
    if (!this.drawing) return;
    const { U } = this.prog(g, 't', () => FS_TOP);
    this.lights.bind(g, U, 3, origin, mpm);
    this.each(g, U, m, origin, mpm, true, this.round[i]?.list ?? this.shown, base);
    this.lights.unbind(g, 3);
  }
  drawShadow(g: WebGL2RenderingContext, m: ArrayLike<number>, origin: [number, number], mpm: number) {
    if (this.drawing) this.each(g, this.prog(g, 's', () => FS_DEPTH).U, m, origin, mpm, false, this.round[ALONE]?.list ?? this.shown);
  }
}
