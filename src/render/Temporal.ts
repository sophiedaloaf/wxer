/**
 * Temporal anti-aliasing for the buildings and plants. Each frame they're drawn a fraction of
 * a pixel over from the last, and what each pixel showed is averaged into what the same spot
 * showed before: leaves thinner than a pixel stop flickering in and out.
 */

const VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 frag;
uniform sampler2D u_cur, u_old;
uniform highp sampler2D u_dep;
uniform mat4 u_was;      // clip space now → clip space last frame
uniform vec2 u_range;    // the depth range it was drawn with
uniform float u_k;       // this frame's share
uniform int u_still, u_scene;
vec4 ycc(vec4 c) { return vec4(dot(c.rgb, vec3(0.25, 0.5, 0.25)), dot(c.rgb, vec3(0.5, 0.0, -0.5)), dot(c.rgb, vec3(-0.25, 0.5, -0.25)), c.a); }
vec4 rgb(vec4 c) { float t = c.x - c.z; return vec4(t + c.y, c.x + c.z, t - c.y, c.a); }
/** the old picture between its pixels, without blurring it a little more every frame */
vec4 sharp(vec2 uv) {
  vec2 size = vec2(textureSize(u_old, 0)), p = uv * size, c = floor(p - 0.5) + 0.5, f = p - c;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f)), w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f)), w3 = f * f * (-0.5 + 0.5 * f), w12 = w1 + w2;
  vec2 a = (c - 1.0) / size, b = (c + w2 / w12) / size, d = (c + 2.0) / size;
  vec4 s = texture(u_old, vec2(b.x, a.y)) * w12.x * w0.y + texture(u_old, vec2(a.x, b.y)) * w0.x * w12.y + texture(u_old, b) * w12.x * w12.y
    + texture(u_old, vec2(d.x, b.y)) * w3.x * w12.y + texture(u_old, vec2(b.x, d.y)) * w12.x * w3.y;
  return max(s / (w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y), 0.0);
}
void main() {
  vec4 cur = texture(u_cur, v_uv);
  if (u_scene == 1) cur.a = 0.0;
  frag = cur;
  // the nearest thing around: an edge moves with what's in front
  ivec2 ds = textureSize(u_dep, 0), at = ivec2(v_uv * vec2(ds));
  float d = 1.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) d = min(d, texelFetch(u_dep, clamp(at + ivec2(x, y), ivec2(0), ds - 1), 0).r);
  bool near = d < u_range.y;
  if (u_scene == 1) {
    if (!near) return;
    cur.a = 1.0;
  }
  vec4 old;
  if (u_still == 1) old = texelFetch(u_old, ivec2(gl_FragCoord.xy), 0);
  else {
    float z = near ? (d - u_range.x) / (u_range.y - u_range.x) * 2.0 - 1.0 : 1.0;
    vec4 q = u_was * vec4(v_uv * 2.0 - 1.0, z, 1.0);
    vec2 uv = q.xy / q.w * 0.5 + 0.5;
    if (q.w <= 0.0 || any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) { frag = cur; return; }
    old = sharp(uv);
  }
  if (u_scene == 1) old.a = 1.0;
  // no further from what's here now than its surroundings are
  ivec2 cs = textureSize(u_cur, 0), ca = ivec2(v_uv * vec2(cs));
  vec4 m = vec4(0.0), m2 = vec4(0.0);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec4 s = texelFetch(u_cur, clamp(ca + ivec2(x, y), ivec2(0), cs - 1), 0);
    if (u_scene == 1) s.a = 1.0;
    s = ycc(s);
    m += s; m2 += s * s;
  }
  m /= 9.0;
  vec4 sd = sqrt(max(m2 / 9.0 - m * m, 0.0)) * (u_still == 1 ? 2.5 : 1.4) + 0.004, o = ycc(old) - m, r = abs(o) / sd;
  old = rgb(m + o / max(1.0, max(max(r.x, r.y), max(r.z, r.w))));
  // (a glint counts for less, or it would flash)
  float wc = u_k / (1.0 + dot(cur.rgb, vec3(0.3, 0.6, 0.1)) * 1.5), wo = (1.0 - u_k) / (1.0 + dot(max(old.rgb, 0.0), vec3(0.3, 0.6, 0.1)) * 1.5);
  frag = max((cur * wc + old * wo) / (wc + wo), 0.0);
  if (frag.a > 0.99) frag.a = 1.0;
}`;

const OUT_FS = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
out vec4 frag;
void main() {
  vec4 c = texelFetch(u_tex, ivec2(gl_FragCoord.xy), 0);
  if (c.a < 0.5) discard;
  // (dithered: slow gradients band in 8 bits)
  frag = vec4(c.rgb + (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0, 1.0);
}`;

/** where in its pixel each frame samples: evenly spread over every 8 or 16 */
export function jitterAt(i: number): [number, number] {
  const halton = (n: number, b: number) => {
    let r = 0;
    for (let f = 1 / b; n > 0; n = Math.floor(n / b), f /= b) r += (n % b) * f;
    return r;
  };
  const k = (i % 16) + 1;
  return [halton(k, 2) - 0.5, halton(k, 3) - 0.5];
}

const mul = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
};

const SETTLED = 40;

export class Temporal {
  private tex: WebGLTexture[] = [];
  private fb: WebGLFramebuffer | null = null;
  private size = [0, 0];
  private progs: WebGLProgram[] = [];
  private at = new Map<string, WebGLUniformLocation | null>();
  private last: { flat: number[]; origin: [number, number]; when: number } | null = null;
  private n = 0;

  constructor(private g: WebGL2RenderingContext, private quad: () => void) {}

  free() {
    for (const t of this.tex) this.g.deleteTexture(t);
    for (const p of this.progs) this.g.deleteProgram(p);
    if (this.fb) this.g.deleteFramebuffer(this.fb);
    this.tex = [];
    this.progs = [];
    this.at.clear();
    this.fb = this.last = null;
    this.size = [0, 0];
  }

  private use(i: number, fs: string) {
    const g = this.g;
    if (!this.progs[i]) {
      const p = g.createProgram()!;
      for (const [type, src] of [[g.VERTEX_SHADER, VS], [g.FRAGMENT_SHADER, fs]] as const) {
        const s = g.createShader(type)!;
        g.shaderSource(s, src);
        g.compileShader(s);
        g.attachShader(p, s);
        g.deleteShader(s);
      }
      g.linkProgram(p);
      if (!g.getProgramParameter(p, g.LINK_STATUS)) throw new Error(g.getProgramInfoLog(p) || 'temporal');
      this.progs[i] = p;
    }
    const p = this.progs[i];
    g.useProgram(p);
    return (n: string) => {
      const k = `${i}${n}`;
      if (!this.at.has(k)) this.at.set(k, g.getUniformLocation(p, n));
      return this.at.get(k)!;
    };
  }

  /**
   * This frame's picture averaged into the ones before. `flat`: (mercator − origin) → clip,
   * not shifted; `invert`: its inverse. `scene`: the picture is the whole screen's, of which only what's near a building
   * or plant is averaged (alpha 1 in the result).
   */
  resolve(cur: WebGLTexture, dep: WebGLTexture, range: [number, number], flat: number[], invert: (m: number[]) => ArrayLike<number> | null, origin: [number, number], w: number, h: number, scene: boolean): WebGLTexture {
    const g = this.g;
    if (this.size[0] !== w || this.size[1] !== h) {
      for (const t of this.tex) g.deleteTexture(t);
      this.tex = [0, 1].map(() => {
        const t = g.createTexture()!;
        g.bindTexture(g.TEXTURE_2D, t);
        g.texStorage2D(g.TEXTURE_2D, 1, g.RGBA16F, w, h);
        for (const [k, v] of [[g.TEXTURE_MIN_FILTER, g.LINEAR], [g.TEXTURE_MAG_FILTER, g.LINEAR], [g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE], [g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE]]) g.texParameteri(g.TEXTURE_2D, k, v);
        return t;
      });
      this.size = [w, h];
      this.last = null;
    }
    const was = this.last, now = performance.now();
    const still = !!was && was.origin[0] === origin[0] && was.origin[1] === origin[1] && was.flat.every((v, i) => v === flat[i]);
    let M: number[] | null = null;
    if (was && !still) {
      const inv = invert(flat);
      if (inv) M = mul(mul(was.flat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, origin[0] - was.origin[0], origin[1] - was.origin[1], 0, 1]), inv);
    }
    // (woken after a rest: something changed, like the radar, and should show soon)
    if (!still) this.n = 8;
    else if (now - was!.when > 100 && this.n >= SETTLED) this.n = 6;
    else this.n++;
    this.last = { flat, origin, when: now };
    this.fb ??= g.createFramebuffer();
    this.tex.reverse();
    g.bindFramebuffer(g.FRAMEBUFFER, this.fb);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, this.tex[0], 0);
    g.viewport(0, 0, w, h);
    g.disable(g.DEPTH_TEST);
    g.disable(g.BLEND);
    const U = this.use(0, FS);
    [cur, this.tex[1], dep].forEach((t, i) => {
      g.activeTexture(g.TEXTURE0 + i);
      g.bindTexture(g.TEXTURE_2D, t);
      g.uniform1i(U(['u_cur', 'u_old', 'u_dep'][i]), i);
    });
    g.uniformMatrix4fv(U('u_was'), false, M ? new Float32Array(M) : new Float32Array(16));
    g.uniform2f(U('u_range'), ...range);
    g.uniform1f(U('u_k'), still ? 1 / Math.min(this.n, 16) : M ? 0.1 : 1);
    g.uniform1i(U('u_still'), still ? 1 : 0);
    g.uniform1i(U('u_scene'), scene ? 1 : 0);
    this.quad();
    for (let i = 2; i >= 0; i--) {
      g.activeTexture(g.TEXTURE0 + i);
      g.bindTexture(g.TEXTURE_2D, null);
    }
    return this.tex[0];
  }

  /** more frames would still make it better */
  get busy(): boolean {
    return this.n < SETTLED;
  }

  /** a `scene`'s result onto the bound target */
  put(t: WebGLTexture) {
    const g = this.g, U = this.use(1, OUT_FS);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, t);
    g.uniform1i(U('u_tex'), 0);
    this.quad();
    g.bindTexture(g.TEXTURE_2D, null);
  }
}
