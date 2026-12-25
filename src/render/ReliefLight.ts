// The basemap's own light, from the whole country down to a city: sun on the slopes, the
// shadows hills throw, valleys that see less sky, and light bouncing from one slope to
// another, traced through real elevation. Close in, or with 3D terrain, SceneLight takes
// over with everything that stands on the ground.
//
// Light on open ground is the same from wherever it's seen, so it's traced on the map, not
// the screen (as Unreal's Lumen lights its surface cache): three nested squares round the
// view, two and eight times wider than the first, hold how bright each spot is next to level
// ground in the open. It's averaged over a dozen rounds, and then there's nothing to do
// until the view leaves a square or the sun moves on. The map under the radar is
// multiplied by it.
//
// Frame: metres (Web Mercator's, at the view's centre) from there, x east, y north, z up.

import type { CustomRenderMethodInput, Map as MlMap } from 'maplibre-gl';
import { GLSL_SEA, GLOBE_MODE_T, globeView, invert, mul, setMorph } from './globe.ts';
import { bind, compile, DEM_FS, DEM_VS, type DemTiles, LEVELS, N, QUAD, TRACE, UP_FS, wrap } from './lightShared.ts';
import { GLSL_PBR } from './pbr.ts';
import { sunEcef } from '../sun.ts';

const EARTH = 2 * Math.PI * 6371008.8;
const ROUNDS = 12;
const WIDER = [1, 2, 8];

const LIGHT_FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
out vec4 frag;            // light next to an open level spot's · rounds in it
uniform int u_layer;
uniform sampler2DArray u_old;
uniform vec4 u_was[3];    // where the squares were when it was made (in this frame); w: 0 nothing there
uniform float u_most;     // rounds the old light may count for
uniform float u_seed;
uniform vec3 u_ecef;      // the sun, from the Earth's middle; w/o real sun: from the spot
uniform int u_real;
uniform vec3 u_geo;       // this frame's origin (mercator), mercator per metre
${GLSL_PBR}
${TRACE}
vec2 rnd(float k) {
  return fract(vec2(hash12(gl_FragCoord.xy), hash12(gl_FragCoord.yx + 71.7)) + (u_seed * 4.0 + k) * vec2(0.7548776662, 0.5698402910));
}
vec3 sunAt(vec2 p) {
  if (u_real == 0) return u_ecef;
  float lon = (u_geo.x + p.x * u_geo.z - 0.5) * 6.283185307, m = (0.5 - u_geo.y + p.y * u_geo.z) * 6.283185307;
  float e = exp(m), sl = (e * e - 1.0) / (e * e + 1.0), cl = 2.0 * e / (e * e + 1.0);
  vec2 h = vec2(cos(lon), sin(lon));
  return vec3(-h.y * u_ecef.x + h.x * u_ecef.y, -sl * dot(h, u_ecef.xy) + cl * u_ecef.z, cl * dot(h, u_ecef.xy) + sl * u_ecef.z);
}
void main() {
  vec4 sq = u_sq[u_layer];
  float cell = cellOf(u_layer);
  vec2 p = sq.xy - sq.z + gl_FragCoord.xy * cell;
  vec3 s = sunAt(p), up = vec3(0.0, 0.0, 1.0);
  float day = smoothstep(-0.03, 0.09, s.z), n = 0.0;
  vec3 k = vec3(1.0);
  // what was here before, from the finest square that had it
  vec3 old = vec3(1.0);
  for (int c = 0; c < 3; c++) {
    vec2 o = (p - u_was[c].xy + u_was[c].z) / (2.0 * u_was[c].z);
    if (u_was[c].w > 0.0 && all(greaterThan(o, vec2(0.001))) && all(lessThan(o, vec2(0.999)))) {
      vec4 v = textureLod(u_old, vec3(o, float(c)), 0.0);
      old = v.rgb;
      // (taken from a coarser square, it's a stopgap)
      n = min(v.a, u_was[c].z > sq.z * 1.1 ? 1.0 : u_most);
      break;
    }
  }
  if (day > 0.0) {
    vec3 g = groundNormal(p, u_layer), o = vec3(p, groundAt(p, u_layer)) + g * cell * 0.8;
    vec3 sunC = pbrSun(s) / PBR_PI, open = pbrIrr(up, s), irr = vec3(0.0);
    vec3 a = normalize(cross(g, vec3(0.0, 1.0, 0.001))), b = cross(g, a);
    float reach = u_sq[2].z;
    for (int i = 0; i < 3; i++) {
      vec2 r = rnd(float(i));
      float ph = r.x * 6.2831853, q = sqrt(r.y);
      vec3 d = normalize(a * cos(ph) * q + b * sin(ph) * q + g * sqrt(1.0 - r.y));
      Hit h = trace(o, d, reach, 48, false);
      if (h.kind == 0) irr += open;
      else {
        // sunlit slopes send light back (stronger than life, as in SceneLight)
        vec3 hn = groundNormal((o + d * h.t).xy, h.sq);
        irr += u_mean * 2.2 * (open * 0.8 + sunC * max(dot(hn, s), 0.0));
      }
    }
    irr /= 3.0;
    float face = dot(g, s), sun = 0.0;
    if (face > 0.0 && s.z > 0.0) {
      vec2 r = rnd(3.0);
      vec3 e = normalize(cross(s, vec3(0.0, 1.0, 0.02))), f = cross(s, e);
      vec3 d = normalize(s + (e * cos(r.x * 6.2831853) + f * sin(r.x * 6.2831853)) * sqrt(r.y) * 0.012);
      d.z = max(d.z, 0.004);
      sun = trace(o, d, reach * 2.0, 80, false).kind == 0 ? face : 0.0;
    }
    // (a low sun hardly lights level ground: compared with that, slopes facing it would blaze)
    k = (sunC * sun + irr) / (sunC * max(s.z, 0.25) + open);
    k += (1.0 - (sunC * max(s.z, 0.0) + open) / (sunC * max(s.z, 0.25) + open)); // (level ground stays as it is)
    k = mix(vec3(1.0), clamp(k, 0.12, 2.6), day);
  }
  frag = vec4(mix(old, k, 1.0 / (n + 1.0)), n + 1.0);
}`;

const SHOW_FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec2 v_uv;
out vec4 frag;
uniform sampler2DArray u_L;
uniform vec4 u_sq[3];
uniform float u_amount;
uniform float u_lift;     // 0: multiply the map by the light; else add this much of what's over level ground's
uniform int u_near;       // the flat map: along this frame's own rays, exact close in
uniform vec3 u_cam, u_d0, u_dx, u_dy;
${GLSL_SEA}
void main() {
  frag = u_lift > 0.0 ? vec4(0.0) : vec4(0.5, 0.5, 0.5, 1.0);
  vec2 ndc = v_uv * 2.0 - 1.0, p;
  if (u_near == 1) {
    vec3 rd = u_d0 + ndc.x * u_dx + ndc.y * u_dy;
    if (rd.z >= 0.0) return;
    p = u_cam.xy - rd.xy * u_cam.z / rd.z;
  } else {
    vec3 P, V;
    if (!seaPoint(ndc, P, V)) return;
    p = P.xy * 1000.0;
  }
  vec3 k = vec3(1.0);
  float left = 1.0;
  vec3 sum = vec3(0.0);
  for (int c = 0; c < 3; c++) {
    vec2 q = (p - u_sq[c].xy) / u_sq[c].z;
    float m = max(abs(q.x), abs(q.y)), w = left * (1.0 - smoothstep(0.8, 0.97, m));
    if (w > 0.0) { sum += textureLod(u_L, vec3(q * 0.5 + 0.5, float(c)), 0.0).rgb * w; left -= w; }
  }
  k = mix(vec3(1.0), sum + left, u_amount);
  k = pow(max(k, 0.0), vec3(1.0 / 2.2));
  if (u_lift > 0.0) { frag = vec4(max(k - 1.0, 0.0) * u_lift, 0.0); return; }
  // (blended as 2 × this × the map. Dithered: slow gradients band in 8 bits)
  frag = vec4(clamp(k * 0.5 + (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0, 0.0, 1.0), 0.5);
}`;

interface Square {
  x: number;
  y: number;
  r: number;
  key: string;
  n: number;
}
type Prog = { p: WebGLProgram; U: (n: string) => WebGLUniformLocation | null };

export class ReliefLight {
  /** dark maps have next to nothing to multiply: this much is added where the light is strong */
  lift = 0;
  /** rendering a video: a frame waits for its light, so it's traced faster and with fewer rounds */
  exporting = false;
  /** drawn on the map (SceneLight lights 3D hills itself) */
  shown = true;
  private failed = false;
  private progs = new Map<string, Prog>();
  private H: WebGLTexture | null = null;
  private L: WebGLTexture[] = [];
  private fb: WebGLFramebuffer | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;
  private sq: Square[] = [];
  private was: ({ x: number; y: number; r: number } | null)[] = [null, null, null];
  private exag = 1;
  private sunKey = '';
  private seed = 0;
  private frame = 0;
  private busy = false;

  constructor(
    private map: MlMap,
    private gl: WebGL2RenderingContext,
    private dems: DemTiles,
  ) {}

  /** how strongly it shows: all of it over a region, none over the whole Earth or down among the buildings */
  private get amount(): number {
    const z = this.map.getZoom(), at = (a: number, b: number) => Math.max(0, Math.min(1, (z - a) / (b - a)));
    return this.shown && !this.failed ? at(2.5, 4) * (1 - at(14, 15.5)) : 0;
  }
  get settled(): boolean {
    return this.amount === 0 || ((!this.busy || (this.exporting && this.sq.length > 0 && this.sq.every((s) => s.n >= 4))) && !this.dems.loading);
  }
  stats() {
    return { amount: this.amount, rounds: this.sq.map((s) => s.n), exag: this.exag };
  }

  free() {
    const g = this.gl;
    if (!this.H) return;
    for (const t of [this.H, ...this.L]) g.deleteTexture(t);
    for (const p of this.progs.values()) g.deleteProgram(p.p);
    g.deleteFramebuffer(this.fb);
    g.deleteVertexArray(this.vao);
    g.deleteBuffer(this.vbo);
    this.H = null;
    this.L = [];
    this.progs.clear();
    this.sq = [];
    this.was = [null, null, null];
  }

  private prog(name: string, vs: string, fs: string): Prog {
    let r = this.progs.get(name);
    if (!r) {
      const g = this.gl, p = compile(g, vs, fs), at = new Map<string, WebGLUniformLocation | null>();
      r = {
        p,
        U: (n) => {
          if (!at.has(n)) at.set(n, g.getUniformLocation(p, n));
          return at.get(n)!;
        },
      };
      this.progs.set(name, r);
    }
    return r;
  }

  private ensure(g: WebGL2RenderingContext) {
    if (this.H) return;
    const arr = (f: number, levels: number, filter: number) => {
      const t = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D_ARRAY, t);
      g.texStorage3D(g.TEXTURE_2D_ARRAY, levels, f, N, N, 3);
      wrap(g, g.TEXTURE_2D_ARRAY, filter, levels > 1);
      return t;
    };
    g.activeTexture(g.TEXTURE0);
    this.H = arr(g.RG32F, LEVELS, g.NEAREST);
    this.L = [arr(g.RGBA16F, 1, g.LINEAR), arr(g.RGBA16F, 1, g.LINEAR)];
    g.bindTexture(g.TEXTURE_2D_ARRAY, null);
    this.fb = g.createFramebuffer();
    this.vao = g.createVertexArray();
    this.vbo = g.createBuffer();
    g.bindVertexArray(this.vao);
    g.bindBuffer(g.ARRAY_BUFFER, this.vbo);
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
    g.bindVertexArray(null);
    this.sq = [0, 1, 2].map(() => ({ x: 0, y: 0, r: 0, key: '', n: 0 }));
  }

  private quad(g: WebGL2RenderingContext) {
    g.bindVertexArray(this.vao);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    g.bindVertexArray(null);
  }
  private into(g: WebGL2RenderingContext, t: WebGLTexture, i: number, level: number) {
    g.bindFramebuffer(g.FRAMEBUFFER, this.fb);
    g.framebufferTextureLayer(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, t, level, i);
    g.drawBuffers([g.COLOR_ATTACHMENT0]);
    g.viewport(0, 0, N >> level, N >> level);
  }

  /** time: ms, or null for a fixed sun (maps without day and night) */
  render(g: WebGL2RenderingContext, args: CustomRenderMethodInput, time: number | null) {
    const amount = this.amount;
    this.busy = false;
    if (amount <= 0) return;
    const fb = g.getParameter(g.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    try {
      for (const c of [g.BLEND, g.STENCIL_TEST, g.CULL_FACE, g.SCISSOR_TEST, g.DEPTH_TEST]) g.disable(c);
      g.colorMask(true, true, true, true);
      g.depthMask(false);
      this.ensure(g);
      this.draw(g, args, time, amount, fb, vp);
    } catch (e) {
      console.error('ground light failed', e);
      this.failed = true;
      this.free();
    }
    g.bindFramebuffer(g.FRAMEBUFFER, fb);
    g.viewport(vp[0], vp[1], vp[2], vp[3]);
    for (let i = 2; i >= 0; i--) {
      g.activeTexture(g.TEXTURE0 + i);
      g.bindTexture(g.TEXTURE_2D, null);
      g.bindTexture(g.TEXTURE_2D_ARRAY, null);
    }
    g.enable(g.BLEND);
    g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
  }

  private draw(g: WebGL2RenderingContext, args: CustomRenderMethodInput, time: number | null, amount: number, screen: WebGLFramebuffer | null, vp: Int32Array) {
    const map = this.map, zoom = map.getZoom(), c = map.getCenter(), la = (c.lat * Math.PI) / 180;
    const ox = (c.lng + 180) / 360, oy = 0.5 - Math.log(Math.tan(Math.PI / 4 + la / 2)) / (2 * Math.PI), mpm = 1 / (EARTH * Math.cos(la));
    this.frame++;
    // (halfway between sizes it keeps the one it has: zooming back and forth is common)
    const want = 16 - zoom, lv = this.sq[0].r ? Math.log2(this.sq[0].r / (512 / EARTH)) : NaN;
    const lvl = Math.abs(lv - want) < 0.75 ? Math.round(lv) : Math.round(want);
    const r0 = (512 / EARTH) * 2 ** Math.max(-1, lvl);
    // slopes all but vanish over a whole region seen from high up: heights grow with the view
    const exag = Math.round(Math.max(1, Math.min(6, ((r0 * EARTH) / 8192) ** 0.35)) * 4) / 4;
    const sun = time === null ? [0.35, 0.3, 0.8876] : Array.from(sunEcef(time));
    const sunKey = `${sun.map((v) => v.toFixed(2)).join()},${time === null}`;
    if (sunKey !== this.sunKey) {
      this.sunKey = sunKey;
      for (const s of this.sq) s.n = Math.min(s.n, 0);
    }

    // where the squares belong now, and the heights in them
    for (let i = 0; i < 3; i++) {
      const s = this.sq[i], r = r0 * WIDER[i], snap = r / 4;
      const x = Math.round(ox / snap) * snap, y = Math.round(oy / snap) * snap;
      const moved = Math.abs(s.r / r - 1) > 1e-6 || Math.abs(s.x - x) > snap * 0.51 || Math.abs(s.y - y) > snap * 0.51;
      const key = `${this.dems.version},${exag}`;
      if (!moved && key === s.key) continue;
      // (tiles arrive one by one: not a redraw for each)
      if (!moved && s.key && this.dems.loading && this.frame % 10) {
        this.busy = true;
        continue;
      }
      if (moved) Object.assign(s, { x, y, r });
      s.key = key;
      s.n = 0;
      this.heights(g, i, s, exag);
    }
    this.exag = exag;

    // one more round of light, for the square that has the fewest
    let at = 0;
    for (let i = 1; i < 3; i++) if (this.sq[i].n < this.sq[at].n) at = i;
    const rel = (q: { x: number; y: number; r: number }): [number, number, number] => [(q.x - ox) / mpm, (oy - q.y) / mpm, q.r / mpm];
    // (all three when the view has left what's lit: nothing half done is shown)
    const fresh = this.sq.some((s, i) => !this.was[i] || Math.abs(this.was[i]!.x - s.x) + Math.abs(this.was[i]!.y - s.y) + Math.abs(this.was[i]!.r - s.r) > s.r * 1e-6);
    if (fresh || this.sq[at].n < ROUNDS) {
      const { p, U } = this.prog('light', QUAD, LIGHT_FS);
      g.useProgram(p);
      bind(g, 0, g.TEXTURE_2D_ARRAY, this.H, U('u_H'));
      bind(g, 1, g.TEXTURE_2D_ARRAY, this.L[0], U('u_old'));
      bind(g, 2, g.TEXTURE_2D, null, U('u_box')); // (no traffic up here: declared by TRACE all the same)
      g.uniform1i(U('u_boxes'), 0);
      const v = new Float32Array(12), w = new Float32Array(12);
      this.sq.forEach((s, i) => v.set([...rel(s), 0], i * 4));
      this.was.forEach((s, i) => w.set(s ? [...rel(s), 1] : [0, 0, 1, 0], i * 4));
      g.uniform4fv(U('u_sq[0]'), v);
      g.uniform4fv(U('u_was[0]'), w);
      g.uniform1i(U('u_hills'), 1);
      g.uniform3f(U('u_mean'), 0.16, 0.15, 0.13);
      g.uniform3f(U('u_ecef'), sun[0], sun[1], sun[2]);
      g.uniform1i(U('u_real'), time === null ? 0 : 1);
      g.uniform3f(U('u_geo'), ox, oy, mpm);
      g.uniform1f(U('u_seed'), this.seed++ % 4096);
      const todo = fresh || this.exporting ? [0, 1, 2] : [at];
      for (const i of todo) {
        // (when the sun has moved or the ground has changed, what was there fades out over a few rounds)
        g.uniform1f(U('u_most'), Math.max(2, this.sq[i].n));
        g.uniform1i(U('u_layer'), i);
        this.into(g, this.L[1], i, 0);
        this.quad(g);
        this.sq[i].n++;
      }
      bind(g, 1, g.TEXTURE_2D_ARRAY, null, null);
      if (todo.length === 3) this.L.reverse();
      else {
        g.bindFramebuffer(g.READ_FRAMEBUFFER, this.fb);
        g.activeTexture(g.TEXTURE0);
        g.bindTexture(g.TEXTURE_2D_ARRAY, this.L[0]);
        g.copyTexSubImage3D(g.TEXTURE_2D_ARRAY, 0, 0, 0, at, 0, 0, N, N);
      }
      this.was = this.sq.map(({ x, y, r }) => ({ x, y, r }));
    }
    if (this.sq.some((s) => s.n < ROUNDS)) this.busy = true;
    if (this.busy) map.triggerRepaint();

    // onto the map
    const gv = globeView(args);
    const { p, U } = this.prog('show', QUAD, SHOW_FS);
    g.bindFramebuffer(g.FRAMEBUFFER, screen);
    g.viewport(vp[0], vp[1], vp[2], vp[3]);
    g.useProgram(p);
    bind(g, 0, g.TEXTURE_2D_ARRAY, this.L[0], U('u_L'));
    const v = new Float32Array(12);
    this.sq.forEach((s, i) => v.set([...rel(s), 0], i * 4));
    g.uniform4fv(U('u_sq[0]'), v);
    g.uniform1f(U('u_amount'), amount);
    const near = gv.t <= 0;
    g.uniform1i(U('u_near'), near ? 1 : 0);
    if (near) {
      const inv = invert(mul(gv.flat, [mpm, 0, 0, 0, 0, -mpm, 0, 0, 0, 0, mpm, 0, ox, oy, 0, 1]));
      if (!inv) return;
      const cam = [0, 1, 2].map((k) => inv[8 + k] / inv[11]);
      const far = (x: number, y: number) => {
        const q = inv[3] * x + inv[7] * y + inv[11] + inv[15];
        return [0, 1, 2].map((k) => (inv[k] * x + inv[k + 4] * y + inv[k + 8] + inv[k + 12]) / q - cam[k]);
      };
      const d0 = far(0, 0), e1 = far(1, 0), e2 = far(0, 1);
      g.uniform3f(U('u_cam'), cam[0], cam[1], cam[2]);
      g.uniform3f(U('u_d0'), d0[0], d0[1], d0[2]);
      g.uniform3f(U('u_dx'), e1[0] - d0[0], e1[1] - d0[1], e1[2] - d0[2]);
      g.uniform3f(U('u_dy'), e2[0] - d0[0], e2[1] - d0[1], e2[2] - d0[2]);
    } else {
      const globe = gv.t >= GLOBE_MODE_T, km = mpm * 1000;
      const iP = invert(mul(gv.flat, [km, 0, 0, 0, 0, -km, 0, 0, 0, 0, km, 0, ox, oy, 0, 1])), iS = invert(gv.sphere);
      if (!iP || !iS) return;
      g.uniformMatrix4fv(U('u_invP'), false, new Float32Array(iP));
      g.uniformMatrix4fv(U('u_invS'), false, new Float32Array(iS));
      g.uniform1i(U('u_gmode'), globe ? 1 : 0);
      g.uniform3f(U('u_geoK'), ox, oy, km);
      setMorph(g, U, gv, !globe);
    }
    g.enable(g.BLEND);
    g.blendFuncSeparate(g.DST_COLOR, g.SRC_COLOR, g.ZERO, g.ONE);
    g.uniform1f(U('u_lift'), 0);
    this.quad(g);
    if (this.lift > 0) {
      g.blendFuncSeparate(g.ONE, g.ONE, g.ZERO, g.ONE);
      g.uniform1f(U('u_lift'), this.lift);
      this.quad(g);
    }
  }

  private heights(g: WebGL2RenderingContext, i: number, s: Square, exag: number) {
    this.into(g, this.H!, i, 0);
    g.clearBufferfv(g.COLOR, 0, [0, 0, 0, 0]);
    const { p, U } = this.prog('dem', DEM_VS, DEM_FS);
    g.useProgram(p);
    g.activeTexture(g.TEXTURE0);
    g.uniform1i(U('u_tile'), 0);
    g.uniform1f(U('u_exag'), exag);
    g.uniform1f(U('u_low'), 0); // (the sea is level, whatever its floor does)
    for (const t of this.dems.under(s)) {
      g.uniform4f(U('u_rect'), (t.x - s.x) / s.r, (s.y - t.y) / s.r, t.w / s.r, -t.w / s.r);
      g.bindTexture(g.TEXTURE_2D, t.d.tex);
      this.quad(g);
    }
    g.bindTexture(g.TEXTURE_2D, null);
    const up = this.prog('up', QUAD, UP_FS);
    g.useProgram(up.p);
    g.uniform1i(up.U('u_H'), 0);
    g.uniform1i(up.U('u_layer'), i);
    g.bindTexture(g.TEXTURE_2D_ARRAY, this.H);
    for (let l = 1; l < LEVELS; l++) {
      g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_BASE_LEVEL, l - 1);
      g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_MAX_LEVEL, l - 1);
      this.into(g, this.H!, i, l);
      this.quad(g);
    }
    g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_BASE_LEVEL, 0);
    g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_MAX_LEVEL, LEVELS - 1);
    g.bindTexture(g.TEXTURE_2D_ARRAY, null);
  }
}
