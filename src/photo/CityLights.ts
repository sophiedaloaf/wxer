// City lights by night on Google's cities: street lamps and lit windows, of the mixed colours
// real cities have. Where they are is OpenStreetMap's (lights.worker.ts); this keeps the tiles
// near the view on the graphics card, and GLSL_LIGHTS is what PhotoTiles.ts shades with.

import type { LightsRequest, LightsResult } from './lights.worker.ts';

import { GLSL_ROOMS, roomPictures } from '../render/rooms.ts';

const TILES = 2 ** 14;
/** the squares round the view looked up at once, across */
const WIDE = 32;

export const GLSL_LIGHTS = `
uniform highp sampler2DArray u_lights;
uniform sampler2D u_which;      // for each tile round the view: its layer + 1
uniform highp vec3 u_lightsAt;  // the view's origin, in tiles from u_which's corner · how much it's night
uniform highp float u_side;     // a tile's side (m)
float h31(vec3 p) {
  uvec3 q = uvec3(ivec3(p) + 65536) * uvec3(1597334673u, 3812015801u, 2798796415u);
  uint n = (q.x ^ q.y ^ q.z) * 1597334673u;
  return float((n ^ (n >> 16)) & 0xffffffu) / 16777215.0;
}
/** the light map at a spot ('p': from the view's origin, mercator); its alpha < 0: none there */
vec4 lightsAt(vec2 p, out highp vec2 f) {
  highp vec2 t = p * ${TILES}.0 + u_lightsAt.xy;
  vec2 dx = dFdx(t), dy = dFdy(t);
  ivec2 i = ivec2(floor(t));
  f = t - vec2(i);
  if (any(lessThan(i, ivec2(0))) || any(greaterThanEqual(i, ivec2(${WIDE})))) return vec4(0.0, 0.0, 0.0, -1.0);
  float layer = floor(texelFetch(u_which, i, 0).r * 255.0 + 0.5) - 1.0;
  return layer < 0.0 ? vec4(0.0, 0.0, 0.0, -1.0) : textureGrad(u_lights, vec3(f, layer), dx, dy);
}
/** a building: is there one · do people work there */
vec2 builtAt(float a) { return vec2(smoothstep(0.1, 0.5, a), smoothstep(0.7, 0.86, a)); }
#ifndef FROM_ABOVE
${GLSL_ROOMS}
/** windows of cells k times 2.5 × 3.4 m; 'd': the way one looks */
vec3 panes(vec3 q, vec3 n, vec3 d, float k, float litBy, bool work, float px) {
  vec3 c = vec3(2.5, 2.5, 3.4) * k, i = floor(q / c), f = q / c - i;
  // (each building's own: no two alike)
  bool along = abs(n.y) > abs(n.x);
  float u = along ? f.x : f.y;
  vec3 id = vec3(along ? i.x : i.y, along ? floor(q.y / 19.0) : floor(q.x / 19.0), i.z) + vec3(along ? 0.0 : 511.0, 0.0, k * 77.0);
  float r = h31(id), storey = h31(vec3(floor(q.xy / 38.0), i.z + 900.0));
  if (r > (work ? (storey < 0.16 ? 0.92 : litBy * 0.55) : litBy)) return vec3(0.0);
  float w = smoothstep(0.13, 0.19, u) * smoothstep(0.87, 0.81, u) * smoothstep(0.16, 0.22, f.z) * smoothstep(0.9, 0.84, f.z);
  if (w <= 0.0) return vec3(0.0);
  // (offices: a storey's lamps are all of a kind)
  vec3 lamp = bulbOf(work ? 1 : 0, work && storey < 0.16 ? h31(vec3(id.y, i.z, 3.0)) : h31(id.yzx + 31.0));
  float drawn = h31(id.zxy + 63.0), dim = 0.35 + 0.95 * h31(id.zxy + 7.0);
  vec3 in_ = roomLook(vec2(u * c.x, f.z * c.z), c.xz, vec3(along ? d.x : -d.y, d.z, abs(dot(d, n))), roomFor(work ? 1 : 0, h31(id + 211.0)), px);
  // curtains, some of the way down or across
  float cloth = work ? step(drawn, 0.18) * step(0.45, f.z) : step(drawn, 0.22) + step(0.8, drawn) * step(0.27, abs(u - 0.5));
  in_ = mix(in_, vec3(0.4 + 0.12 * sin(u * 70.0 / max(1.0, px * 9.0))), min(cloth, 1.0));
  return lamp * in_ * w * dim;
}
/** what shines there by night. 'z': above the ellipsoid, 'up': above the ground, 'd': the way one looks */
vec3 cityLights(vec2 p, float z, float up, vec3 n, vec3 d, vec3 albedo) {
  if (u_lightsAt.z <= 0.0) return vec3(0.0);
  highp vec2 f;
  vec4 l = lightsAt(p, f);
  float px = length(fwidth(vec3(p * ${TILES}.0 * u_side, z)));
  if (l.a < 0.0) return vec3(0.0);
  vec2 what = builtAt(l.a);
  float built = what.x, roof = built * smoothstep(5.0, 11.0, up);
  // the lamps' light on what's round them (little of it reaches up the walls, and roofs), and the lamps
  vec3 L = l.rgb * mix(1.0, exp(-max(up - 5.0, 0.0) / 9.0) * mix(0.6, 0.07, smoothstep(0.3, 0.8, n.z)), roof);
  float peak = max(L.r, max(L.g, L.b));
  vec3 e = L * (albedo * 2.8 + 0.11) + L * smoothstep(0.62, 0.95, peak) * 0.9;
  // windows
  float wall = 1.0 - smoothstep(0.25, 0.5, abs(n.z));
  if (wall * built > 0.02) {
    vec3 q = vec3(f * u_side, z), who = vec3(floor(q.xy / 38.0), 5.0);
    bool work = what.y > 0.5;
    float litBy = (work ? 0.16 : 0.12) + 0.34 * h31(who + 3.0);
    // (far off, fewer and larger, so they still twinkle rather than blur or shimmer)
    float lv = max(0.0, log2(max(px, 0.01) / 1.5)), a = floor(lv);
    vec3 w = lv <= 0.0 ? panes(q, n, d, 1.0, litBy, work, px) : mix(panes(q, n, d, exp2(a), litBy, work, px), panes(q, n, d, exp2(a + 1.0), litBy, work, px), smoothstep(0.0, 1.0, lv - a));
    e += w * wall * smoothstep(0.3, 0.8, built) * (0.42 + 0.16 * min(lv, 2.0)) * smoothstep(1.0, 4.0, up);
  }
  return e * u_lightsAt.z;
}
#endif
/** …for rays that meet it, seen from above: streets, or (alpha 1) the windows of what stands there */
vec4 cityGlow(vec2 p, float up, vec3 albedo) {
  highp vec2 f;
  vec4 l = lightsAt(p, f);
  if (l.a < 0.0 || u_lightsAt.z <= 0.0) return vec4(0.0);
  vec2 what = builtAt(l.a);
  float high = step(0.5, what.x * smoothstep(3.0, 8.0, up));
  return vec4(mix(l.rgb * (albedo * 2.8 + 0.11), mix(vec3(1.0, 0.64, 0.36), vec3(0.94, 0.95, 0.9), what.y) * 0.07, high), high);
}`;

interface Slot {
  key: string;
  used: number;
  state: 'asked' | 'ready' | 'failed';
  at: number;
}

export class CityLights {
  /** tiles kept, and how sharp (graphics tier) */
  most = 24;
  size: 512 | 1024 = 1024;
  /** the vector tiles' address, once known */
  vectors: () => string | null = () => null;

  private workers: Worker[] = [];
  private tex: WebGLTexture | null = null;
  private which: WebGLTexture | null = null;
  private made = [0, 0];
  private slots: (Slot | null)[] = [];
  private asked = new Map<number, Slot>();
  private got: { s: Slot; levels: Uint8Array<ArrayBuffer>[] }[] = [];
  private id = 0;
  private frame = 0;
  private night = 0;
  private corner = [0, 0];

  /** changes when what rays would meet does; 0 by day */
  get glow(): number {
    return this.night ? this.version : 0;
  }
  private version = 1;
  private repaint = () => {};

  get ready(): boolean {
    return this.night === 0 || (!this.asked.size && !this.got.length);
  }

  /** once a frame: `want`, zoom 14 tiles in view, nearest first; true if something's still to come */
  prepare(g: WebGL2RenderingContext, want: { x: number; y: number }[], sunUp: number, repaint: () => void): boolean {
    const t = Math.max(0, Math.min(1, (0.06 - sunUp) / 0.14));
    this.night = t * t * (3 - 2 * t);
    const url = this.vectors();
    if (!this.night || !url || !want.length) return false;
    this.frame++;
    this.repaint = repaint;
    if (this.made[0] !== this.size || this.made[1] !== this.most) this.make(g);
    for (let k = this.workers.length; k < 2; k++) {
      const w = new Worker(new URL('./lights.worker.ts', import.meta.url), { type: 'module' });
      this.workers.push(w);
      w.onmessage = (e: MessageEvent<LightsResult>) => {
        const s = this.asked.get(e.data.id);
        this.asked.delete(e.data.id);
        if (!s || !this.slots.includes(s)) return;
        if (e.data.levels) this.got.push({ s, levels: e.data.levels });
        else s.state = 'failed';
        repaint();
      };
    }
    const near = want.slice(0, this.most), now = performance.now();
    for (const w of near) {
      const s = this.slots.find((q) => q?.key === `${w.x}/${w.y}`);
      if (s) s.used = this.frame;
    }
    for (const w of near) {
      if (this.asked.size >= 6) break;
      const key = `${w.x}/${w.y}`, had = this.slots.findIndex((q) => q?.key === key);
      if (had >= 0 && !(this.slots[had]!.state === 'failed' && now - this.slots[had]!.at > 20000)) continue;
      let i = had >= 0 ? had : this.slots.indexOf(null);
      if (i < 0) this.slots.forEach((q, k) => q!.used !== this.frame && (i < 0 || q!.used < this.slots[i]!.used) && (i = k));
      if (i < 0) break;
      const s: Slot = { key, used: this.frame, state: 'asked', at: now };
      this.slots[i] = s;
      this.asked.set(++this.id, s);
      this.workers[this.id % 2].postMessage({ id: this.id, url: url.replace('{z}', '14').replace('{x}', String(w.x)).replace('{y}', String(w.y)), x: w.x, y: w.y, size: this.size } satisfies LightsRequest);
    }
    // (one a frame: they're megabytes)
    const one = this.got.shift(), layer = one ? this.slots.indexOf(one.s) : -1;
    g.activeTexture(g.TEXTURE0);
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    if (one && layer >= 0 && one.levels[0].length === this.size * this.size * 4) {
      g.bindTexture(g.TEXTURE_2D_ARRAY, this.tex);
      one.levels.forEach((d, l) => g.texSubImage3D(g.TEXTURE_2D_ARRAY, l, 0, 0, layer, this.size >> l, this.size >> l, 1, g.RGBA, g.UNSIGNED_BYTE, d));
      g.bindTexture(g.TEXTURE_2D_ARRAY, null);
      one.s.state = 'ready';
      this.version++;
    }
    this.corner = [want[0].x - WIDE / 2, want[0].y - WIDE / 2];
    const at = new Uint8Array(WIDE * WIDE * 4);
    this.slots.forEach((s, i) => {
      if (s?.state !== 'ready') return;
      const [x, y] = s.key.split('/').map(Number), u = x - this.corner[0], v = y - this.corner[1];
      if (u >= 0 && v >= 0 && u < WIDE && v < WIDE) at[(v * WIDE + u) * 4] = i + 1;
    });
    g.bindTexture(g.TEXTURE_2D, this.which);
    g.texSubImage2D(g.TEXTURE_2D, 0, 0, 0, WIDE, WIDE, g.RGBA, g.UNSIGNED_BYTE, at);
    g.bindTexture(g.TEXTURE_2D, null);
    if (this.got.length) repaint();
    return !!one;
  }

  private make(g: WebGL2RenderingContext) {
    this.clear(g);
    this.made = [this.size, this.most];
    this.slots = new Array(this.most).fill(null);
    g.activeTexture(g.TEXTURE0);
    this.tex = g.createTexture();
    g.bindTexture(g.TEXTURE_2D_ARRAY, this.tex);
    g.texStorage3D(g.TEXTURE_2D_ARRAY, Math.log2(this.size) + 1, g.RGBA8, this.size, this.size, this.most);
    g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
    g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    const f = g.getExtension('EXT_texture_filter_anisotropic');
    if (f) g.texParameterf(g.TEXTURE_2D_ARRAY, f.TEXTURE_MAX_ANISOTROPY_EXT, 16);
    g.bindTexture(g.TEXTURE_2D_ARRAY, null);
    this.which = g.createTexture();
    g.bindTexture(g.TEXTURE_2D, this.which);
    g.texStorage2D(g.TEXTURE_2D, 1, g.RGBA8, WIDE, WIDE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.NEAREST);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.NEAREST);
    g.bindTexture(g.TEXTURE_2D, null);
  }

  /** (units `unit` and the next are theirs until `unbind`) */
  bind(g: WebGL2RenderingContext, U: (n: string) => WebGLUniformLocation | null, unit: number, origin: [number, number], mpm: number, rooms = -1) {
    // (samplers of different kinds mustn't share a unit, whether there's anything on it or not)
    if (rooms >= 0) {
      g.uniform1i(U('u_rooms'), rooms);
      const t = this.night ? roomPictures(g, () => this.repaint()) : null;
      g.activeTexture(g.TEXTURE0 + rooms);
      g.bindTexture(g.TEXTURE_2D_ARRAY, t);
    }
    g.uniform1i(U('u_lights'), unit);
    g.uniform1i(U('u_which'), unit + 1);
    g.uniform3f(U('u_lightsAt'), origin[0] * TILES - this.corner[0], origin[1] * TILES - this.corner[1], this.tex ? this.night : 0);
    g.uniform1f(U('u_side'), 1 / TILES / mpm);
    g.activeTexture(g.TEXTURE0 + unit);
    g.bindTexture(g.TEXTURE_2D_ARRAY, this.tex);
    g.activeTexture(g.TEXTURE0 + unit + 1);
    g.bindTexture(g.TEXTURE_2D, this.which);
    g.activeTexture(g.TEXTURE0);
  }
  unbind(g: WebGL2RenderingContext, unit: number) {
    g.activeTexture(g.TEXTURE0 + unit);
    g.bindTexture(g.TEXTURE_2D_ARRAY, null);
    g.activeTexture(g.TEXTURE0 + unit + 1);
    g.bindTexture(g.TEXTURE_2D, null);
    g.activeTexture(g.TEXTURE0);
  }

  clear(g: WebGL2RenderingContext | null) {
    g?.deleteTexture(this.tex);
    g?.deleteTexture(this.which);
    this.tex = this.which = null;
    this.made = [0, 0];
    this.slots = [];
    this.asked.clear();
    this.got = [];
  }
}
