// The map's water, simulated (waves.ts), in every basemap.
//
// Where is it? MapLibre answers that itself: a fill layer ("ocean-key") paints the water's
// polygons in key colours, one for each kind, and two custom layers capture the screen just
// before it and just after. Per pixel, the share of key between the two is how much water
// there is: the exact shoreline MapLibre drew (right tile level, smooth edges, hidden
// behind hills in 3D), with no geometry of our own.
//
// On the flat maps the shading runs at a fraction of the screen's resolution, adapting to
// the frame rate, on the level plane under each pixel; a full-resolution composite then
// puts it over the key by coverage, so shores stay sharp. On Google's cities the key is
// wiped off again, and their surface wears the water where it lies at the water's level
// (PhotoTiles.ts): bridges, piers and boats stand above it.

import type { CustomLayerInterface, CustomRenderMethodInput, Map as MlMap } from 'maplibre-gl';
import * as maplibregl from 'maplibre-gl';
import { sunPosition } from '../level2/prep.ts';
import { GLSL_SUN, sunEcef } from '../sun.ts';
import { GLOBE_MODE_T, GLSL_SEA, globeView, invert, mul, setMorph } from '../render/globe.ts';
import { GLSL_PBR } from '../render/pbr.ts';
import type { FieldRequest, FieldResult } from './field.worker.ts';
import { keyColor, MIX, wetOnly } from './kinds.ts';
import { GLSL_WATER, SET, WAVES } from './waves.ts';

const QUAD_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

/** (the water's own level, not the sea's: with hills on, lakes lie high up) */
const SEA = `uniform float u_level; // km\n${GLSL_SEA.replace('-ro.z / rd.z', '(u_level - ro.z) / rd.z')}`;

/** how much of a pixel is water, and its kind, from the screen before (B) and after (C) the key */
const MASK = `
vec2 waterMask(vec3 C, vec3 B) {
  vec3 d = C - B;
  if (dot(d, d) < 1e-5) return vec2(0.0);
  float kind = floor(C.g * 5.0 + 0.5);
  if (C.r > 0.997 && C.b > 0.997 && kind < 3.5 && abs(C.g * 5.0 - kind) < 0.03) return vec2(1.0, kind);
  vec2 room = 1.0 - B.rb;
  float all_ = dot(room, room), a = all_ > 0.02 ? clamp(dot(d.rb, room) / all_, 0.0, 1.0) : 0.5;
  return vec2(a, clamp(floor((C.g - B.g * (1.0 - a)) / max(a, 0.1) * 5.0 + 0.5), 0.0, 3.0));
}`;

const SHADE_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform vec3 u_sunC;     // toward the sun at the view's centre
uniform vec3 u_sunE;     // toward the sun, Earth-centred
uniform int u_realSun;   // 1: the sun per pixel (day and night across the view)
uniform vec4 u_grade;    // exposure, saturation, lift toward white; 1: over a photograph
uniform vec3 u_geo;      // origin mercator x, y; mercator units per km
uniform sampler2D u_base;
uniform sampler2D u_screen;
uniform vec2 u_texel;    // one shading texel in screen uv
uniform vec2 u_px;       // one full-resolution pixel in screen uv
uniform int u_nFlash;
uniform vec4 u_flash[8]; // x, y km, brightness
out vec4 frag;
${GLSL_PBR}
${MASK}
${SEA}
${GLSL_SUN}
${GLSL_WATER}
// The photograph's colour under the water, smoothed over some pixels and from water only
// (no land at the shore; its JPEG blocks would show as squares)
vec3 waterBase(vec2 uv, vec3 B0) {
  vec3 acc = B0 * 2.0;
  float ws = 2.0;
  for (int i = 0; i < 12; i++) {
    float a = float(i) * 0.5236 + (i >= 6 ? 0.2618 : 0.0);
    vec2 q = uv + vec2(cos(a), sin(a)) * u_px * (i < 6 ? 4.0 : 8.0);
    vec3 b = texture(u_base, q).rgb;
    float w = waterMask(texture(u_screen, q).rgb, b).x * (i < 6 ? 1.0 : 0.6);
    acc += b * w;
    ws += w;
  }
  return acc / ws;
}
void main() {
  vec3 B = texture(u_base, v_uv).rgb, P, V;
  bool hit = seaPoint(v_uv * 2.0 - 1.0, P, V);
  vec2 p = P.xy * 1000.0, dx = dFdx(p), dy = dFdy(p);
  // (toward the horizon a pixel spans many times more water up than across)
  float lx = length(dx), ly = length(dy), fp = clamp(max(lx, ly), 1e-3, min(lx, ly) * 4.0 + 1e-3);
  // nothing to do where there's no water near; at the shore, the kind of what's beside
  vec2 m = vec2(0.0);
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    vec2 q = v_uv + vec2(float(i), float(j)) * u_texel, k = waterMask(texture(u_screen, q).rgb, texture(u_base, q).rgb);
    if (k.x > m.x + (i == 0 && j == 0 ? -0.1 : 0.0)) m = k;
  }
  if (m.x <= 0.0 || !hit) {
    frag = vec4(B, 0.0);
#ifdef SURFACE
    frag = vec4(0.0);
#endif
    return;
  }
  Water w = waterAt(p, m.y, fp);
#ifdef SURFACE
  // for the ray tracers: the waves' slopes, their roughness, and how much of it mirrors
  frag = vec4(w.n.xy, w.a2, waterMask(texture(u_screen, v_uv).rgb, B).x * (1.0 - w.foam));
  return;
#endif
  vec3 s = u_sunC;
  if (u_realSun == 1) {
    float mx = u_geo.x + P.x * u_geo.z, my = u_geo.y - P.y * u_geo.z;
    s = sunAt(u_sunE, atan(sinh(PBR_PI * (1.0 - 2.0 * my))), mx * 2.0 * PBR_PI - PBR_PI);
  }
  vec3 irr = pbrIrr(vec3(0.0, 0.0, 1.0), s);
  float photo = u_grade.w * u_wNow.w;
  if (photo > 0.0) {
    // from far off, the photograph's own seas: shoals, silt
    vec3 b = pow(waterBase(v_uv, B), vec3(2.2));
    w.body = mix(w.body, b * 0.42, photo * 0.8);
  }
  float F = waterF(w, V);
  vec3 c = waterAlb(w) * irr * (1.0 - F) + pbrEnv(waterR(w.n, w.a2, V), s) * F + waterSun(w, V, s);
  // lightning: a flash some km up lights the water under it and glints in the waves
  for (int f = 0; f < 8; f++) {
    if (f >= u_nFlash) break;
    vec3 Q = vec3(u_flash[f].xy, 6.0), l = normalize(Q - P), h = normalize(l + V);
    vec2 o = Q.xy - P.xy;
    float nh = max(dot(w.n, h), 1e-3), c2 = nh * nh, a2 = w.a2 + 0.002;
    float gl = min(exp(-(1.0 - c2) / (c2 * a2)) / (PBR_PI * a2 * c2 * c2) * 0.02, 20.0);
    c += vec3(0.75, 0.82, 1.0) * (u_flash[f].z * 36.0 / (dot(o, o) + 36.0)) * (0.1 + 0.6 * F + 0.3 * gl);
  }
  vec3 col = pbrDisplay(c * 0.7 * u_grade.x);
  col = mix(vec3(dot(col, vec3(0.2126, 0.7152, 0.0722))), col, u_grade.y);
  col = mix(col, vec3(0.96, 1.0, 1.02), u_grade.z * (1.0 - col));
  // the last few metres, the bottom shows
  if (u_grade.w > 0.0) col = mix(col, B, exp(-w.shore / 4.0) * 0.55 * (1.0 - w.foam) * smoothstep(3.0, 1.0, fp));
  frag = vec4(col, 1.0);
}`;

const COMP_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_shade;
uniform sampler2D u_base;
uniform sampler2D u_screen;
out vec4 frag;
${MASK}
${SEA}
void main() {
  vec3 P, V;
  bool hit = seaPoint(v_uv * 2.0 - 1.0, P, V);
  float wide = length(dFdx(P.xy)), deep = length(dFdy(P.xy));
  vec3 B = texture(u_base, v_uv).rgb;
  float m = waterMask(texture(u_screen, v_uv).rgb, B).x;
  if (m <= 0.002) discard;
  // toward the horizon rivers and ponds come out as bright dashes a pixel high, flickering
  // as the view moves: only water several pixels high is drawn there
  float flat_ = hit ? smoothstep(4.0, 12.0, deep / max(wide, 1e-6)) : 0.0;
  if (flat_ > 0.0) {
    float py = 1.0 / float(textureSize(u_screen, 0).y), around = m;
    for (int i = -2; i <= 2; i++) {
      if (i == 0) continue;
      vec2 q = v_uv + vec2(0.0, float(i) * py);
      around += waterMask(texture(u_screen, q).rgb, texture(u_base, q).rgb).x;
    }
    m *= mix(1.0, smoothstep(0.25, 0.9, around / 5.0), flat_);
  }
  // (what isn't water in the shading is the map as it was: from the shore's own side only)
  vec2 size = vec2(textureSize(u_shade, 0)), q = v_uv * size - 0.5, f = fract(q);
  vec4 s = vec4(0.0);
  for (int i = 0; i < 4; i++) {
    ivec2 k = ivec2(i & 1, i >> 1);
    vec4 t = texelFetch(u_shade, clamp(ivec2(floor(q)) + k, ivec2(0), ivec2(size) - 1), 0);
    s += vec4(t.rgb, 1.0) * t.a * (k.x == 1 ? f.x : 1.0 - f.x) * (k.y == 1 ? f.y : 1.0 - f.y);
  }
  frag = vec4(mix(B, s.a > 0.001 ? s.rgb / s.a : B, m), 1.0);
}`;

export type WaterBasemap = 'dark' | 'gray' | 'light' | 'satellite' | 'photo';

/** Below this (view) zoom no wave is drawn: the water is colour and roughness. */
const STILL_ZOOM = 9.5;
/** from here on there's a field round the view */
const FIELD_ZOOM = 8.5;

/** exposure, saturation, lift toward white; over a photograph or not */
const GRADES: Record<WaterBasemap, [number, number, number, number]> = {
  dark: [0.24, 0.7, 0, 0],
  gray: [0.9, 0.22, 0.12, 0],
  light: [1.7, 0.5, 0.72, 0],
  satellite: [1, 0.92, 0, 1],
  photo: [1, 1, 0, 0],
};

export interface WaterFlash {
  lat: number;
  lon: number;
  I: number;
}

/** Captures the screen just before the key fill: what's under the water. */
class Capture implements CustomLayerInterface {
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  constructor(
    readonly id: string,
    private owner: WaterLayer,
  ) {}
  render(gl: WebGLRenderingContext | WebGL2RenderingContext) {
    this.owner.capture(gl as WebGL2RenderingContext, 'base');
  }
}

interface Field {
  /** the square: north-west corner and side (mercator) */
  x: number;
  y: number;
  side: number;
  data: Uint8Array;
  mix: Uint8Array;
  wet: boolean;
}
type Loc = (n: string) => WebGLUniformLocation | null;

/** cells across: the field, and the water's levels */
const CELLS = 768, LEVELS = 64;

export class WaterLayer implements CustomLayerInterface {
  readonly id = 'ocean';
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  /** goes right before the key fill */
  readonly pre = new Capture('ocean-pre', this);
  readonly keyId = 'ocean-key';

  basemap: WaterBasemap = 'dark';
  /** displayed time (ms): where the sun is */
  time = Date.now();
  /** shading resolution as a fraction of device pixels (the upscaler) */
  scale = 0.5;
  minScale = 0.3;
  maxScale = 0.75;
  /** shading resolution zoomed out with the camera at rest (see STILL_ZOOM) */
  stillScale = 1;
  /** light it by the real sun per pixel (day and night across the view) */
  realSun = false;
  /** adapt the scale to the frame rate */
  adaptive = true;
  /** export (src/export): the waves' own clock, seconds. null = real time */
  clock: number | null = null;
  /** animation frame-rate cap while waves are visible */
  fps = 30;
  /** Google's cities: the height of what's on top there (mercator 0…1 → m), and a number that changes as more comes */
  top: { at: (mx: number, my: number) => number | null; version: () => number } | null = null;
  /**
   * Also draw the water's surface (slopes x, y · mean-square slope · coverage), for the ray
   * tracers to bounce light off. Needs float render targets.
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
  /** that surface, as last drawn (undefined: no water of ours on the flat map) */
  get surface(): WebGLTexture | undefined {
    return this.visible && this.mirrored && this.basemap !== 'photo' ? this.texSurf : undefined;
  }

  private mirrored = false;
  private surfProg?: WebGLProgram;
  private texSurf?: WebGLTexture;
  private surfFbo?: WebGLFramebuffer;
  private surfSize = '';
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
  /** the key is on texScreen, for Google's surface to wear */
  private worn = false;
  private origin = { x: 0, y: 0, k: 1, set: false };
  /**
   * What the shading holds, when it was drawn still and zoomed out (no visible motion):
   * while that lasts only the composite runs. Any tile arriving clears it.
   */
  private shadeKey = '';
  private onTile = (e: { tile?: unknown }) => {
    if (e.tile) this.shadeKey = '';
  };
  /** frames that shaded / reused the shading (diagnostics) */
  shades = 0;
  shadeReuses = 0;
  private flashes: WaterFlash[] = [];
  private flashAt = 0;
  private visible = true;
  private tick = 0;
  private frameTimes: number[] = [];
  private lastAdapt = 0;

  private worker?: Worker;
  private asked: (FieldRequest & { at: number }) | null = null;
  private failedAt = -1e9;
  private fieldId = 0;
  private field: Field | null = null;
  private fieldAt = 0;
  private texField?: WebGLTexture;
  private texMix?: WebGLTexture;
  private fieldNew = false;
  private texLevel?: WebGLTexture;
  private level = { ref: 0, field: null as Field | null, version: -1, at: 0, ready: false };
  private waves = new Float32Array(WAVES * 4);

  get on() {
    return this.visible;
  }
  set on(v: boolean) {
    this.visible = v;
    const m = this.map;
    if (m?.getLayer(this.keyId)) m.setLayoutProperty(this.keyId, 'visibility', v ? 'visible' : 'none');
    m?.triggerRepaint();
  }

  setFlashes(f: WaterFlash[]) {
    this.flashes = f;
    this.flashAt = performance.now();
  }

  private source = '';
  /** The key fill for a water source; it goes between ocean-pre and ocean. */
  keyLayer(source: string): maplibregl.FillLayerSpecification {
    this.source = source;
    return {
      id: this.keyId,
      type: 'fill',
      source,
      'source-layer': 'water',
      filter: wetOnly as unknown as maplibregl.FilterSpecification,
      layout: { visibility: this.visible ? 'visible' : 'none' },
      paint: { 'fill-color': keyColor, 'fill-antialias': true },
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
    this.texField = g.createTexture()!;
    this.texMix = g.createTexture()!;
    this.texLevel = g.createTexture()!;
    this.fbo = g.createFramebuffer()!;
    this.size = [0, 0];
    this.shadeSize = [0, 0];
    this.fieldNew = !!this.field;
    this.level.field = null;
    this.level.ready = false;
    this.worn = false;
    map.on('moveend', this.settle);
    map.on('sourcedata', this.onTile);
    this.shadeKey = '';
    clearTimeout(this.tick);
    this.animate();
  }

  onRemove(_map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    const g = gl as WebGL2RenderingContext;
    this.map?.off('moveend', this.settle);
    this.map?.off('sourcedata', this.onTile);
    clearTimeout(this.tick);
    for (const p of [this.shadeProg, this.compProg, this.surfProg]) if (p) g.deleteProgram(p);
    this.surfProg = undefined;
    if (this.texSurf) g.deleteTexture(this.texSurf);
    if (this.surfFbo) g.deleteFramebuffer(this.surfFbo);
    this.texSurf = this.surfFbo = undefined;
    if (this.vao) g.deleteVertexArray(this.vao);
    if (this.vbo) g.deleteBuffer(this.vbo);
    for (const t of [this.texBase, this.texScreen, this.texShade, this.texField, this.texMix, this.texLevel]) if (t) g.deleteTexture(t);
    if (this.fbo) g.deleteFramebuffer(this.fbo);
    this.loc.clear();
    this.worn = false;
    this.map = undefined;
  }

  /**
   * Repaint pacing. The map only needs redrawing for the water while something visibly
   * moves: waves big enough to see, near water; flashes.
   */
  private animate = () => {
    const map = this.map;
    let delay = 500;
    if (map && this.visible && !document.hidden) {
      const z = this.viewZoom(), wet = !this.field || this.field.wet;
      if ((performance.now() - this.flashAt < 300 && this.flashes.length > 0) || (wet && z >= 12)) {
        delay = 1000 / this.fps;
        map.triggerRepaint();
      } else if (wet && z >= STILL_ZOOM) {
        delay = 250;
        map.triggerRepaint();
      }
    }
    this.tick = window.setTimeout(this.animate, delay);
  };

  /** The camera came to rest: one more frame, at the still resolution (frameScale). */
  private settle = () => {
    if (this.visible) this.map?.triggerRepaint();
  };

  // ---- what the water round the view is like

  private ensureField(g: WebGL2RenderingContext, map: MlMap) {
    if (this.fieldNew && this.field) {
      this.fieldNew = false;
      g.bindTexture(g.TEXTURE_2D, this.texField!);
      g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
      g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      g.pixelStorei(g.UNPACK_ALIGNMENT, 4);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, CELLS, CELLS, 0, g.RGBA, g.UNSIGNED_BYTE, this.field.data);
      this.params(g, g.LINEAR);
      g.bindTexture(g.TEXTURE_2D, this.texMix!);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, MIX, MIX, 0, g.RGBA, g.UNSIGNED_BYTE, this.field.mix);
      this.params(g, g.LINEAR);
    }
    const now = performance.now(), zoom = map.getZoom();
    if (zoom < FIELD_ZOOM || this.asked || now - this.failedAt < 8000) return;
    const cv = map.getCanvas(), c = maplibregl.MercatorCoordinate.fromLngLat(map.getCenter());
    // some views' width, and never less than a few km: how open the water is shows further off
    const least = c.meterInMercatorCoordinateUnits() * 5000;
    const side = 2 ** (Math.ceil(Math.log2(Math.max(least, (Math.max(cv.clientWidth, cv.clientHeight) / (512 * 2 ** zoom)) * 2.6)) * 2) / 2);
    const f = this.field, grid = side / 8;
    const x = Math.round(c.x / grid) * grid - side / 2, y = Math.round(c.y / grid) * grid - side / 2;
    // (kept till the view has moved a good way on, or zoomed)
    if (f && Math.abs(Math.log2(f.side / side)) < 0.6 && Math.abs(f.x + f.side / 2 - c.x) < f.side / 7 && Math.abs(f.y + f.side / 2 - c.y) < f.side / 7) return;
    const src = map.getSource(this.source) as unknown as { tiles?: string[]; maxzoom?: number } | undefined, url = src?.tiles?.[0];
    if (!url) return;
    this.worker ??= this.start();
    this.asked = { id: ++this.fieldId, url, maxzoom: src.maxzoom ?? 14, x, y, side, n: CELLS, at: now };
    this.worker.postMessage(this.asked);
  }
  private start(): Worker {
    const w = new Worker(new URL('./field.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<FieldResult>) => {
      const q = this.asked;
      if (!q || q.id !== e.data.id) return;
      this.asked = null;
      if (!e.data.data || !e.data.mix) {
        this.failedAt = performance.now();
        return;
      }
      if (!this.field) this.fieldAt = performance.now();
      this.field = { x: q.x, y: q.y, side: q.side, data: e.data.data, mix: e.data.mix, wet: !!e.data.wet };
      this.fieldNew = true;
      this.shadeKey = '';
      this.map?.triggerRepaint();
    };
    return w;
  }
  /** the field under the view has come (exports wait for it) */
  get ready(): boolean {
    return !this.visible || !this.map || this.map.getZoom() < FIELD_ZOOM || (!!this.field && !this.asked && (!this.worn || !this.field.wet || this.level.ready));
  }

  /** a few frames after the ground came: how high the water lies, place by place (m) */
  private ensureLevel(g: WebGL2RenderingContext) {
    const f = this.field, top = this.top, L = this.level, now = performance.now();
    if (!f || !top || !f.wet) return;
    const version = top.version();
    if (L.field === f && (L.version === version || now - L.at < (L.ready ? 500 : 200))) return;
    L.field = f;
    L.version = version;
    L.at = now;
    const n = LEVELS, step = CELLS / n, v = new Float32Array(n * n).fill(NaN), some: number[] = [];
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        some.length = 0;
        for (let i = 0; i < 9; i++) {
          const cx = Math.floor((x + ((i % 3) + 0.5) / 3) * step), cy = Math.floor((y + (Math.floor(i / 3) + 0.5) / 3) * step);
          // (off the very edge: the two maps' shores are some metres apart)
          if (f.data[(cy * CELLS + cx) * 4] < 12) continue;
          const h = top.at(f.x + ((cx + 0.5) / CELLS) * f.side, f.y + ((cy + 0.5) / CELLS) * f.side);
          if (h !== null) some.push(h);
        }
        // (low among them: there may be boats, and bridges)
        if (some.length) v[y * n + x] = some.sort((a, b) => a - b)[Math.floor(some.length * 0.25)];
      }
    // a cell that's all bridge: the water round it lies lower
    const w = v.slice();
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        some.length = 0;
        for (let j = Math.max(0, y - 2); j <= Math.min(n - 1, y + 2); j++) for (let i = Math.max(0, x - 2); i <= Math.min(n - 1, x + 2); i++) if (v[j * n + i] === v[j * n + i]) some.push(v[j * n + i]);
        const m = some.length ? some.sort((a, b) => a - b)[Math.floor(some.length * 0.4)] : NaN, h = v[y * n + x];
        if (h !== h || h > m + 2) w[y * n + x] = m;
      }
    // …and on over what's still without, from what's next to it
    let left = true;
    for (let k = 0; k < 6 && left; k++) {
      left = false;
      const from = w.slice();
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
        if (from[y * n + x] === from[y * n + x]) continue;
        let s = 0, c = 0;
        for (const [i, j] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
          const h = x + i < 0 || x + i >= n || y + j < 0 || y + j >= n ? NaN : from[(y + j) * n + x + i];
          if (h === h) (s += h), c++;
        }
        if (c) w[y * n + x] = s / c;
        else left = true;
      }
    }
    let sum = 0, count = 0;
    for (const h of w) if (h === h) (sum += h), count++;
    if (!count) return;
    L.ref = sum / count;
    const out = new Float32Array(n * n * 2);
    for (let i = 0; i < w.length; i++) if (w[i] === w[i]) (out[i * 2] = w[i] - L.ref), (out[i * 2 + 1] = 1);
    g.bindTexture(g.TEXTURE_2D, this.texLevel!);
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
    g.pixelStorei(g.UNPACK_ALIGNMENT, 4);
    g.texImage2D(g.TEXTURE_2D, 0, g.RG16F, n, n, 0, g.RG, g.FLOAT, out);
    this.params(g, g.LINEAR);
    L.ready = true;
    this.levelMs = performance.now() - now;
  }
  /** how long the last look at the levels took (diagnostics) */
  levelMs = 0;

  /** GLSL_WATER's uniforms; the field goes on texture units `unit` and the next */
  private bindWater(g: WebGL2RenderingContext, U: Loc, unit: number, waves: number) {
    const map = this.map!, O = this.origin, t = (this.clock ?? performance.now() / 1000) % 40000, f = this.field, M = 1000 / O.k;
    for (let i = 0; i < WAVES; i++) this.waves.set([SET[i][0], SET[i][1], (t * SET[i][3] + i * 2.4) % (2 * Math.PI), SET[i][2]], i * 4);
    g.uniform4fv(U('u_wWave[0]'), this.waves);
    const lat = Math.abs(map.getCenter().lat), tr = Math.max(0, Math.min(1, (32 - lat) / 9));
    g.uniform4f(U('u_wNow'), t, tr * tr * (3 - 2 * tr), waves, Math.max(0, Math.min(1, (12 - map.getZoom()) / 2)));
    const near = f && map.getZoom() >= FIELD_ZOOM - 0.5;
    if (near) g.uniform4f(U('u_wBox'), (f.x - O.x) * M, (O.y - f.y - f.side) * M, 1 / (f.side * M), Math.min(1, (performance.now() - this.fieldAt) / 600));
    else g.uniform4f(U('u_wBox'), 0, 0, 1, 0);
    this.bindTex(g, unit, this.texField!, U('u_wField'));
    this.bindTex(g, unit + 1, this.texMix!, U('u_wMix'));
  }

  /** For Google's surface (PhotoTiles.ts): origin is where its own positions count from (mercator). False: no water to wear. */
  wear(g: WebGL2RenderingContext, U: Loc, unit: number, origin: [number, number]): boolean {
    const ok = this.visible && this.worn && !!this.field && this.level.ready;
    g.uniform1i(U('u_hasWater'), ok ? 1 : 0);
    // (samplers of different kinds mustn't share a unit, water or none)
    g.uniform1i(U('u_wField'), unit);
    g.uniform1i(U('u_wMix'), unit + 1);
    g.uniform1i(U('u_wLevel'), unit + 2);
    g.uniform1i(U('u_wKey'), unit + 3);
    if (!ok) return false;
    const O = this.origin, M = 1000 / O.k;
    this.bindWater(g, U, unit, this.scale > 0.45 ? WAVES : 15);
    this.bindTex(g, unit + 2, this.texLevel!, U('u_wLevel'));
    this.bindTex(g, unit + 3, this.texScreen!, U('u_wKey'));
    g.uniform4f(U('u_wOrg'), (origin[0] - O.x) * M, (O.y - origin[1]) * M, M, this.level.ref);
    return true;
  }

  // ---- drawing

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
    if (this.basemap === 'photo') return;
    const s = this.frameScale();
    const sw = Math.max(1, Math.round(w * s)), sh = Math.max(1, Math.round(h * s));
    if (this.shadeSize[0] !== sw || this.shadeSize[1] !== sh) {
      this.shadeSize = [sw, sh];
      g.bindTexture(g.TEXTURE_2D, this.texShade!);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, sw, sh, 0, g.RGBA, g.UNSIGNED_BYTE, null);
      this.params(g, g.NEAREST);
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
    if (which === 'screen' || this.basemap !== 'photo') {
      g.bindTexture(g.TEXTURE_2D, which === 'base' ? this.texBase : this.texScreen!);
      g.copyTexSubImage2D(g.TEXTURE_2D, 0, 0, 0, vp[0], vp[1], vp[2], vp[3]);
    }
    if (which === 'base') this.baseOk = true;
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput) {
    const g = gl as WebGL2RenderingContext;
    const map = this.map;
    this.worn = false;
    if (!this.visible || !map || !this.shadeProg || !this.compProg || !this.baseOk) return;
    this.baseOk = false;
    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    const prevFb = g.getParameter(g.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    this.capture(g, 'screen');
    this.ensureField(g, map);

    // Local km frame: re-centred only when the view gets far from it (that shifts the waves)
    const c = map.getCenter();
    const mc = maplibregl.MercatorCoordinate.fromLngLat(c);
    const k = mc.meterInMercatorCoordinateUnits() * 1000;
    const o = this.origin;
    const farKm = o.set ? Math.hypot(mc.x - o.x, mc.y - o.y) / k : Infinity;
    if (farKm > 400 || (farKm > 50 && map.getZoom() < 10) || (farKm > 20 && map.getZoom() >= 10)) this.origin = { x: mc.x, y: mc.y, k, set: true };
    const O = this.origin;

    if (this.basemap === 'photo') {
      // (the key was only for the taking: what's drawn next goes on nothing)
      this.ensureLevel(g);
      g.colorMask(true, true, true, true);
      g.disable(g.SCISSOR_TEST);
      g.clearColor(0, 0, 0, 0);
      g.clear(g.COLOR_BUFFER_BIT);
      this.worn = true;
      return;
    }
    this.adapt();

    const model = [O.k, 0, 0, 0, 0, -O.k, 0, 0, 0, 0, O.k, 0, O.x, O.y, 0, 1];
    // on the globe, shade the sphere; otherwise the level plane, following the map's
    // morph between them (see GLSL_UNMORPH)
    const gv = globeView(args);
    const gmode = gv.t > GLOBE_MODE_T ? 1 : 0;
    const inv = invert(mul(gv.flat, model));
    const invS = gmode ? invert(gv.sphere) : inv;
    if (!inv || !invS) return;
    const up = gmode ? 0 : this.height(map) / 1000;
    const setView = (U: Loc) => {
      g.uniformMatrix4fv(U('u_invP'), false, new Float32Array(inv));
      g.uniformMatrix4fv(U('u_invS'), false, new Float32Array(invS));
      g.uniform1i(U('u_gmode'), gmode);
      g.uniform1f(U('u_level'), up);
      g.uniform3f(U('u_geoK'), O.x, O.y, O.k);
      setMorph(g, U, gv, !gmode);
    };
    const [az, el] = sunPosition(this.time, c.lat, c.lng);
    const D = Math.PI / 180;
    // (day and night off: a fine day, as for the buildings)
    const sun = this.realSun ? [Math.sin(az * D) * Math.cos(el * D), Math.cos(az * D) * Math.cos(el * D), Math.sin(el * D)] : [0.35, 0.3, 0.888];
    const se = sunEcef(this.time);
    // flashes not refreshed lately (lightning turned off, paused) are over
    if (performance.now() - this.flashAt > 250) this.flashes = [];

    // 1. shading at reduced resolution; still and zoomed out, the last one is reused
    const still = !map.isMoving() && this.viewZoom() < STILL_ZOOM && this.flashes.length === 0;
    const r3 = (v: number) => (Math.round(v * 1e3) / 1e3).toString();
    const key = still
      ? [
          this.shadeSize.join('x'), gmode, this.basemap, this.realSun ? 1 : 0, se.map(r3).join(','), sun.map(r3).join(','), O.x, O.y, O.k, this.field ? this.fieldId : 0,
          Array.from(inv, (v) => v.toPrecision(7)).join(','), Array.from(invS, (v) => v.toPrecision(7)).join(','), gv.t.toFixed(4), up.toFixed(3),
        ].join('|')
      : '';
    if (key && key === this.shadeKey) this.shadeReuses++;
    else {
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
        this.bindWater(g, L, 2, WAVES);
        g.uniform3f(L('u_sunC'), sun[0], sun[1], sun[2]);
        g.uniform3f(L('u_sunE'), se[0], se[1], se[2]);
        g.uniform1i(L('u_realSun'), this.realSun ? 1 : 0);
        g.uniform4fv(L('u_grade'), GRADES[this.basemap]);
        g.uniform3f(L('u_geo'), O.x, O.y, O.k);
        g.uniform2f(L('u_texel'), 1 / this.shadeSize[0], 1 / this.shadeSize[1]);
        g.uniform2f(L('u_px'), 1 / Math.max(1, vp[2]), 1 / Math.max(1, vp[3]));
        this.bindTex(g, 0, this.texBase!, L('u_base'));
        this.bindTex(g, 1, this.texScreen!, L('u_screen'));
        const fl = new Float32Array(32);
        let n = 0;
        for (const f of this.flashes) {
          if (n >= 8) break;
          const m = maplibregl.MercatorCoordinate.fromLngLat([f.lon, f.lat]);
          fl.set([(m.x - O.x) / O.k, (O.y - m.y) / O.k, f.I, 0], n * 4);
          n++;
        }
        g.uniform1i(L('u_nFlash'), n);
        if (n) g.uniform4fv(L('u_flash[0]'), fl);
        g.bindVertexArray(this.vao!);
        g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
      }
    }

    // 2. full-resolution composite over the key colour
    g.bindFramebuffer(g.FRAMEBUFFER, prevFb);
    g.viewport(vp[0], vp[1], vp[2], vp[3]);
    // (whatever was drawn last: this covers every pixel of key, blended by itself)
    g.disable(g.BLEND);
    g.disable(g.DEPTH_TEST);
    g.disable(g.STENCIL_TEST);
    g.disable(g.CULL_FACE);
    const C = this.uniforms(g, this.compProg);
    g.useProgram(this.compProg);
    setView(C);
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

  private high = { at: 0, x: 0, y: 0, m: 0 };
  /** with hills on, how high the water nearest the middle of the view lies (m, as drawn) */
  private height(map: MlMap): number {
    if (!map.getTerrain()) return (this.high.at = 0);
    const c = maplibregl.MercatorCoordinate.fromLngLat(map.getCenter()), h = this.high, f = this.field, now = performance.now();
    if (h.at && now - h.at < 600) return h.m;
    let at = map.getCenter(), best = Infinity;
    if (f?.wet)
      for (let y = 4; y < CELLS; y += 12) for (let x = 4; x < CELLS; x += 12) {
        if (f.data[(y * CELLS + x) * 4] < 10) continue;
        const mx = f.x + ((x + 0.5) / CELLS) * f.side, my = f.y + ((y + 0.5) / CELLS) * f.side, d = Math.hypot(mx - c.x, my - c.y);
        if (d < best) (best = d), (at = new maplibregl.MercatorCoordinate(mx, my).toLngLat());
      }
    const m = map.queryTerrainElevation(at) ?? h.m;
    this.high = { at: now, x: c.x, y: c.y, m };
    return m;
  }

  /** This frame's shading resolution: near full, zoomed out with the camera at rest. */
  private frameScale(): number {
    const map = this.map;
    if (!map || map.isMoving() || this.viewZoom() >= STILL_ZOOM) return this.scale;
    return Math.max(this.scale, this.stillScale);
  }

  /** Zoom, counting tilt as extra zoom toward the bottom of the view (the near water). */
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

  private uniforms(g: WebGL2RenderingContext, p: WebGLProgram): Loc {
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
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'water shader');
    return s;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
  gl.bindAttribLocation(p, 0, 'a_pos');
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'water link');
  return p;
}
