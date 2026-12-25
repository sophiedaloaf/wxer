// What the traced lights share: the squares of heights they trace through (see SceneLight.ts),
// the shaders that read and build them, and the elevation tiles they're built from.

export const N = 1024; // cells across a square
export const LEVELS = 11;
/** squares, each four times wider than the one before: the last goes to the horizon */
export const SQ = 5;
export const SHADE_N = 512;

export const QUAD = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;

/** Reading the squares, and tracing rays through them. */
export const TRACE = `
precision highp sampler2DArray;
const int CN = ${N}, SQS = ${SQ};
uniform sampler2DArray u_H;     // highest point, ground (m), with coarser copies
uniform sampler2DArray u_W;     // buildings' colour (√) · 0 none, 0.3 leaves, 0.6 masonry, 1 glass; then, a layer each again, what shines there by night (√) · 1 from the walls' windows, 0 off the street
uniform sampler2DArray u_G;     // the ground's colour as seen on the map · seen at all
uniform sampler2DArray u_S;     // height below which a spot is shaded, how far off what shades it is
uniform vec4 u_sq[${SQ}];           // each square: middle x, y; half its size (m)
uniform int u_hills;            // 3D terrain
uniform vec3 u_sun;
uniform vec3 u_mean;            // the ground's average colour
uniform sampler2D u_box;
uniform int u_boxes;
uniform float u_lift;            // how much higher things are in the squares than on the map (m)

int squareAt(vec2 p) {
  for (int c = 0; c < ${SQ}; c++) if (all(lessThan(abs(p - u_sq[c].xy), vec2(u_sq[c].z * 0.98)))) return c;
  return ${SQ};
}
float cellOf(int c) { return u_sq[c].z * 2.0 / float(CN); }
vec2 cellsAt(vec2 p, int c) { return (p - u_sq[c].xy + u_sq[c].z) / cellOf(c); }

/** the ground between the cells' middles */
float groundAt(vec2 p, int c) {
  if (u_hills == 0) return 0.0;
  vec2 q = cellsAt(p, c) - 0.5, f = fract(q);
  ivec2 i = ivec2(floor(q)), m = ivec2(CN - 1);
  float a = texelFetch(u_H, ivec3(clamp(i, ivec2(0), m), c), 0).g, b = texelFetch(u_H, ivec3(clamp(i + ivec2(1, 0), ivec2(0), m), c), 0).g;
  float d = texelFetch(u_H, ivec3(clamp(i + ivec2(0, 1), ivec2(0), m), c), 0).g, e = texelFetch(u_H, ivec3(clamp(i + 1, ivec2(0), m), c), 0).g;
  return mix(mix(a, b, f.x), mix(d, e, f.x), f.y);
}
vec3 groundNormal(vec2 p, int c) {
  if (u_hills == 0) return vec3(0.0, 0.0, 1.0);
  float e = cellOf(c) * 1.5;
  return normalize(vec3(groundAt(p - vec2(e, 0.0), c) - groundAt(p + vec2(e, 0.0), c), groundAt(p - vec2(0.0, e), c) - groundAt(p + vec2(0.0, e), c), 2.0 * e));
}

struct Hit { float t; int kind; vec3 n; int sq; int box; };  // kind: 0 nothing, 1 ground, 2 wall, 3 roof, 4 something moving

/** how far the last ray had come when it ran out of steps (−1: it didn't) */
float g_spent = -1.0;
/** The first thing a ray meets. things: false for the ground alone. */
Hit trace(vec3 o, vec3 d, float tmax, int steps, bool things) {
  Hit h = Hit(tmax, 0, vec3(0.0, 0.0, 1.0), 0, -1);
  g_spent = -1.0;
  if (things) for (int i = 0; i < u_boxes; i++) {
    vec4 a = texelFetch(u_box, ivec2(0, i), 0), b = texelFetch(u_box, ivec2(1, i), 0), c = texelFetch(u_box, ivec2(2, i), 0);
    vec3 q = vec3(dot(a.xyz, o) + a.w, dot(b.xyz, o) + b.w, dot(c.xyz, o) + c.w);
    vec3 r = vec3(dot(a.xyz, d), dot(b.xyz, d), dot(c.xyz, d));
    r += vec3(lessThan(abs(r), vec3(1e-7))) * 1e-7;
    vec3 t0 = (-sign(r) - q) / r, t1 = (sign(r) - q) / r;
    float n = max(t0.x, max(t0.y, t0.z)), f = min(t1.x, min(t1.y, t1.z));
    if (n > 0.02 && n < f && n < h.t) {
      h.t = n; h.kind = 4; h.box = i;
      h.n = normalize(-(n == t0.x ? a.xyz * sign(r.x) : n == t0.y ? b.xyz * sign(r.y) : c.xyz * sign(r.z)));
    }
  }
  int c = squareAt(o.xy);
  if (c > ${SQ - 1}) return h;
  vec2 dv = vec2(abs(d.x) < 1e-6 ? 1e-6 : d.x, abs(d.y) < 1e-6 ? 1e-6 : d.y);
  float flat_ = length(dv), t = 0.0, skip = cellOf(c) * 1.5 / flat_;
  int lv = 1;
  for (int i = 0; i < steps; i++) {
    vec3 p = o + d * t;
    if (any(greaterThan(abs(p.xy - u_sq[c].xy), vec2(u_sq[c].z * 0.999)))) {
      if (++c > ${SQ - 1}) return h;
      lv = 2;
      continue;
    }
    float cell = cellOf(c), eps = cell * 0.004 / flat_, s = exp2(float(lv)) * cell;
    vec2 lo = u_sq[c].xy - u_sq[c].z, at = floor((p.xy - lo) / s);
    vec2 e2 = (lo + (at + step(0.0, dv)) * s - o.xy) / dv;
    float te = max(min(e2.x, e2.y), t);
    float z1 = o.z + d.z * min(te, h.t);
    vec2 g = texelFetch(u_H, ivec3(ivec2(at), c), lv).rg;
    float top = things ? g.r : g.g;
    if (min(p.z, z1) > top) {
      t = te + eps;
      if (t > h.t) return h;
      lv = min(lv + 1, ${LEVELS - 1});
    } else if (lv > 0) {
      if (p.z > top) t = max(t, (top - o.z) / d.z - eps);
      lv--;
    } else {
      if (things && g.r - g.g > 1.0 && t > skip) {
        // a building: its wall, or down onto its roof
        bool wall = p.z <= g.r;
        h.t = wall ? t : max(t, (g.r - o.z) / d.z);
        h.kind = wall ? 2 : 3;
        h.sq = c;
        if (wall) {
          // facing the way the heights fall off round here
          ivec2 k = ivec2(at) / 2, m = ivec2(CN / 2 - 1);
          vec2 f = vec2(
            texelFetch(u_H, ivec3(clamp(k - ivec2(1, 0), ivec2(0), m), c), 1).r - texelFetch(u_H, ivec3(clamp(k + ivec2(1, 0), ivec2(0), m), c), 1).r,
            texelFetch(u_H, ivec3(clamp(k - ivec2(0, 1), ivec2(0), m), c), 1).r - texelFetch(u_H, ivec3(clamp(k + ivec2(0, 1), ivec2(0), m), c), 1).r);
          vec2 back = -normalize(dv);
          h.n = vec3(dot(f, back) > 0.2 * length(f) && length(f) > 0.5 ? normalize(f) : back, 0.0);
        }
        return h;
      }
      float f0 = p.z - groundAt(p.xy, c), f1 = z1 - groundAt(o.xy + d.xy * min(te, h.t), c);
      if (f1 < 0.0 && (f0 >= 0.0 || t > skip)) {
        h.t = min(h.t, mix(t, min(te, h.t), clamp(f0 / max(f0 - f1, 1e-6), 0.0, 1.0)));
        h.kind = 1;
        h.sq = c;
        return h;
      }
      t = te + eps;
      if (t > h.t) return h;
      lv = 1;
    }
  }
  g_spent = t;
  return h;
}

/** the share of the sun reaching a point, as the squares remember it */
float sunNear(vec3 p) {
  if (u_sun.z <= 0.0) return 0.0;
  int c = squareAt(p.xy);
  if (c > ${SQ - 1}) return 1.0;
  vec2 s = texelFetch(u_S, ivec3(ivec2(cellsAt(p.xy, c)) * ${SHADE_N} / CN, c), 0).rg;
  float w = 0.3 + s.g * 0.01;
  return smoothstep(-w, w, p.z - s.r);
}

/** …reaching it along d, traced: past where the ray runs out of steps, as remembered */
float sunFar(vec3 o, vec3 d) {
  if (trace(o, d, 1e5, 96, true).kind != 0) return 0.0;
  return g_spent < 0.0 ? 1.0 : sunNear(o + d * g_spent);
}

// how bright the map shows a surface (0…1) ↔ the light it sends, in pbrDisplay's terms
const float EXPOSED = 0.7;
vec3 fromMap(vec3 c) { return -log(1.0 - min(pow(c, vec3(2.2)), 0.97)) / (1.35 * EXPOSED); }

/** the ground's colour on the map at a spot (as light) */
vec3 mapAt(vec2 p, int c) {
  vec4 g = texelFetch(u_G, ivec3(ivec2(cellsAt(p, c)), c), 0);
  return fromMap(mix(u_mean, g.rgb, g.a));
}
float hash12(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

uniform vec3 u_open;     // the light round an open spot on the ground, facing up
uniform float u_sunUp;   // the sun's light on open level ground
/** the light a hit sends back along the ray. mirror: seen sharp, so with its windows */
vec3 lightFrom(Hit h, vec3 o, vec3 d, bool mirror) {
  vec3 p = o + d * h.t, sunC = pbrSun(u_sun) / PBR_PI;
  float night = 1.0 - smoothstep(-0.1, 0.06, u_sun.z);
  if (h.kind == 1) {
    vec3 open = u_open + sunC * u_sunUp;
    return mapAt(p.xy, h.sq) * (u_open * 0.85 + sunC * u_sunUp * sunNear(p + vec3(0.0, 0.0, 0.4))) / open;
  }
  float face = max(dot(h.n, u_sun), 0.0);
  if (h.kind == 4) {
    vec3 a = texelFetch(u_box, ivec2(3, h.box), 0).rgb;
    return a * (sunC * face * sunNear(p) + u_open * (0.6 + 0.3 * h.n.z));
  }
  vec4 w = texelFetch(u_W, ivec3(ivec2(cellsAt(p.xy + d.xy * cellOf(h.sq) * 0.02, h.sq)), h.sq), 0);
  vec3 a = w.rgb * w.rgb;
  if (w.a > 0.15 && w.a < 0.45) return a * (sunC * max(dot(h.n, u_sun), 0.35) * u_sunUp * sunNear(p + vec3(0.0, 0.0, 1.0)) + u_open * 0.7); // (leaves)
  // by night: lit streets, and the windows of what stands on them
  ivec2 at = ivec2(cellsAt(p.xy + d.xy * cellOf(h.sq) * 0.02, h.sq));
  vec4 e = night > 0.0 ? texelFetch(u_W, ivec3(at, h.sq + SQS), 0) : vec4(0.0);
  vec3 glow = e.rgb * e.rgb * night;
  if (h.kind == 3) return (e.a > 0.5 ? vec3(0.0) : glow) + a * (sunC * max(u_sun.z, 0.0) * sunNear(p + vec3(0.0, 0.0, 0.5)) + u_open);
  float lit = sunNear(p + h.n * cellOf(h.sq) * 1.5);
  vec3 L = a * (sunC * face * lit + u_open * 0.5);
  if (mirror) {
    // floors and bays, roughly as BuildingLayer lays them out
    vec2 along = vec2(dot(p.xy, vec2(-h.n.y, h.n.x)) / 2.8, p.z / 3.7);
    vec2 f = fract(along), id = floor(along);
    float win = step(0.18, f.x) * step(f.x, 0.82) * step(0.3, f.y) * step(f.y, 0.86);
    L *= mix(1.25, 0.45, win);
    if (e.a > 0.5) glow *= win * step(hash12(id + 7.0), 0.35) * 7.0;
  }
  if (night > 0.0 && e.a > 0.5) {
    // (and the foot of a wall has the street's light on it)
    vec4 s = texelFetch(u_W, ivec3(clamp(ivec2(cellsAt(p.xy + h.n.xy * cellOf(h.sq) * 2.5, h.sq)), 0, CN - 1), h.sq + SQS), 0);
    if (s.a < 0.5) glow += s.rgb * s.rgb * night * 0.5 * exp(-max(p.z - texelFetch(u_H, ivec3(at, h.sq), 0).g - 5.0 - u_lift, 0.0) / 9.0);
  }
  return L + glow;
}`;

/** open ground, before the hills and buildings are drawn */
export const DEM_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
uniform vec4 u_rect;   // clip x, y, size
out vec2 v_t;
void main() { v_t = a_pos * 0.5 + 0.5; gl_Position = vec4(u_rect.xy + v_t * u_rect.zw, 0.0, 1.0); }`;
export const DEM_FS = `#version 300 es
precision highp float;
in vec2 v_t;
uniform sampler2D u_tile;
uniform float u_exag;
uniform float u_low;   // no ground lower than this (m)
layout(location = 0) out vec4 o_h;
layout(location = 1) out vec4 o_w;
float at(ivec2 i) {
  vec3 c = texelFetch(u_tile, clamp(i, ivec2(0), textureSize(u_tile, 0) - 1), 0).rgb * 255.0;
  return c.r * 256.0 + c.g + c.b / 256.0 - 32768.0;
}
void main() {
  vec2 q = v_t * vec2(textureSize(u_tile, 0)) - 0.5, f = fract(q);
  ivec2 i = ivec2(floor(q));
  float h = mix(mix(at(i), at(i + ivec2(1, 0)), f.x), mix(at(i + ivec2(0, 1)), at(i + ivec2(1, 1)), f.x), f.y);
  h = max(h, u_low) * u_exag;
  o_h = vec4(h, h, 0.0, 1.0);
  o_w = vec4(0.0);
}`;
export const UP_FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
uniform sampler2DArray u_H;
uniform int u_layer;
out vec4 frag;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy) * 2;
  vec2 a = texelFetch(u_H, ivec3(p, u_layer), 0).rg, b = texelFetch(u_H, ivec3(p + ivec2(1, 0), u_layer), 0).rg;
  vec2 c = texelFetch(u_H, ivec3(p + ivec2(0, 1), u_layer), 0).rg, d = texelFetch(u_H, ivec3(p + ivec2(1, 1), u_layer), 0).rg;
  frag = vec4(max(max(a, b), max(c, d)), 0.0, 1.0);
}`;

export interface Dem {
  tex: WebGLTexture | null;
  state: 'loading' | 'ready' | 'missing';
  used: number;
}

/** Elevation tiles on the graphics card, fetched as they're asked for. */
export class DemTiles {
  private all = new Map<string, Dem>();
  /** goes up with every tile that arrives */
  version = 0;
  private used = 0;
  constructor(
    private gl: WebGL2RenderingContext,
    private url: string,
    private maxzoom: number,
    private changed: () => void,
  ) {}

  get loading(): boolean {
    for (const d of this.all.values()) if (d.state === 'loading') return true;
    return false;
  }
  get size(): number {
    return this.all.size;
  }

  /** the elevation tiles under a square, coarse ones first; missing ones are fetched */
  under(s: { x: number; y: number; r: number }): { d: Dem; x: number; y: number; w: number }[] {
    const z = Math.max(0, Math.min(this.maxzoom, Math.round(Math.log2(1 / ((s.r * 2) / N) / 256)) - 1));
    const out: { d: Dem; x: number; y: number; w: number }[] = [];
    for (const zz of [Math.max(0, z - 3), z]) {
      const k = 2 ** zz;
      for (let y = Math.max(0, Math.floor((s.y - s.r) * k)); y <= Math.min(k - 1, Math.floor((s.y + s.r) * k)); y++)
        for (let x = Math.floor((s.x - s.r) * k); x <= Math.floor((s.x + s.r) * k); x++) {
          const id = `${zz}/${((x % k) + k) % k}/${y}`;
          let d = this.all.get(id);
          if (!d) {
            d = { tex: null, state: 'loading', used: this.used };
            this.all.set(id, d);
            void this.load(id, d);
          }
          d.used = this.used;
          if (d.tex) out.push({ d, x: x / k, y: y / k, w: 1 / k });
        }
    }
    return out;
  }
  private async load(id: string, d: Dem) {
    try {
      const [z, x, y] = id.split('/');
      const r = await fetch(this.url.replace('{z}', z).replace('{x}', x).replace('{y}', y));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const img = await createImageBitmap(await r.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      const g = this.gl;
      if (this.all.get(id) !== d) return;
      const t = g.createTexture()!;
      g.activeTexture(g.TEXTURE0);
      g.bindTexture(g.TEXTURE_2D, t);
      g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
      g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, img);
      wrap(g, g.TEXTURE_2D, g.NEAREST, false);
      g.bindTexture(g.TEXTURE_2D, null);
      img.close();
      d.tex = t;
      d.state = 'ready';
    } catch {
      d.state = 'missing';
    }
    this.version++;
    this.changed();
  }

  /** call now and then: lets go of tiles long out of use */
  tidy() {
    this.used++;
    if (this.all.size <= 160) return;
    for (const [id, d] of this.all)
      if (d.used < this.used - 300 && d.state !== 'loading') {
        this.gl.deleteTexture(d.tex);
        this.all.delete(id);
      }
  }
  free() {
    for (const d of this.all.values()) this.gl.deleteTexture(d.tex);
    this.all.clear();
  }
}

export function bind(g: WebGL2RenderingContext, unit: number, target: number, t: WebGLTexture | null, loc: WebGLUniformLocation | null) {
  g.activeTexture(g.TEXTURE0 + unit);
  g.bindTexture(target === g.TEXTURE_2D ? g.TEXTURE_2D_ARRAY : g.TEXTURE_2D, null);
  g.bindTexture(target, t);
  g.uniform1i(loc, unit);
}
export function wrap(g: WebGL2RenderingContext, target: number, filter: number, levels: boolean) {
  g.texParameteri(target, g.TEXTURE_MIN_FILTER, levels ? (filter === g.LINEAR ? g.LINEAR_MIPMAP_LINEAR : g.NEAREST_MIPMAP_NEAREST) : filter);
  g.texParameteri(target, g.TEXTURE_MAG_FILTER, filter);
  g.texParameteri(target, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
  g.texParameteri(target, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
}
export function compile(g: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = g.createProgram()!;
  for (const [type, src] of [[g.VERTEX_SHADER, vs], [g.FRAGMENT_SHADER, fs]] as const) {
    const s = g.createShader(type)!;
    g.shaderSource(s, src);
    g.compileShader(s);
    if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(s) ?? 'light shader');
    g.attachShader(p, s);
    g.deleteShader(s);
  }
  g.linkProgram(p);
  if (!g.getProgramParameter(p, g.LINK_STATUS)) throw new Error(g.getProgramInfoLog(p) ?? 'light link');
  return p;
}

/** pbrIrr(up, s) of src/render/pbr.ts, for the shaders that need it at every hit */
export function openLight(s: [number, number, number]): [number, number, number] {
  const sm = (a: number, b: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const mix = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t);
  const day = sm(-0.12, 0.08, s[2]), tw = 1 - sm(0, 0.16, Math.abs(s[2] + 0.03));
  // (straight up: the zenith, and the sun's glow round it)
  const zen = mix(mix([0.006, 0.009, 0.02], [0.16, 0.36, 0.72], day), [0.2, 0.24, 0.42], tw * 0.3);
  const mu = Math.max(s[2], 0), sunC = mix([1, 0.42, 0.12], [1, 0.95, 0.86], sm(-0.02, 0.3, s[2]));
  const glow = (mu ** 600 * 0.5 + mu ** 40 * 0.25 + mu ** 6 * 0.08) * sm(-0.03, 0.01, s[2]) * (0.4 + 0.6 * day);
  const lin = zen.map((v, i) => (v + sunC[i] * glow) ** 2.2);
  const lum = lin[0] * 0.2126 + lin[1] * 0.7152 + lin[2] * 0.0722;
  const night = 1 - sm(-0.12, 0.06, s[2]);
  const moon = [0.01 + 0.02 * 0.2, 0.012 + 0.013 * 0.2, 0.018 + 0.006 * 0.2];
  return lin.map((v, i) => (lum + (v - lum) * 0.4) * 1.35 + moon[i] * night) as [number, number, number];
}

/** pbrSun(s) of src/render/pbr.ts on level ground, as light sent back by white */
export function openSun(s: [number, number, number]): [number, number, number] {
  const sm = (a: number, b: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const k = (sm(-0.03, 0.08, s[2]) * (1.4 + 2 * sm(0, 0.5, s[2])) * Math.max(0, s[2])) / Math.PI, w = sm(0.02, 0.4, s[2]);
  return [1, 0.42 + 0.53 * w, 0.16 + 0.72 * w].map((v) => v * k) as [number, number, number];
}
