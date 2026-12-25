// The trains' painted skins on the graphics card: each made in a worker the first time its
// kind of car comes into view (until then the car shows in its plain colour), and let go
// of once it's long out of use.

import type { Skin } from './trainPaint.ts';

interface Entry {
  colour: WebGLTexture | null;
  matter: WebGLTexture | null;
  used: number;
}

export class SkinStore {
  private all = new Map<string, Entry>();
  private worker: Worker | null = null;
  private frame = 0;
  private aniso: { TEXTURE_MAX_ANISOTROPY_EXT: number } | null;
  /** texture detail for skins made from now on (1: full, 0.5: half) */
  scale = 1;

  constructor(
    private g: WebGL2RenderingContext,
    private changed: () => void,
  ) {
    this.aniso = g.getExtension('EXT_texture_filter_anisotropic');
  }

  get(kind: string): { colour: WebGLTexture; matter: WebGLTexture } | null {
    let e = this.all.get(kind);
    if (!e) {
      this.all.set(kind, (e = { colour: null, matter: null, used: 0 }));
      this.make(kind);
    }
    e.used = this.frame;
    return e.colour && e.matter ? (e as { colour: WebGLTexture; matter: WebGLTexture }) : null;
  }

  private make(kind: string) {
    if (!this.worker) {
      this.worker = new Worker(new URL('./trainPaint.worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (ev: MessageEvent<{ kind: string; skin?: Skin; error?: string }>) => {
        const { kind: k, skin, error } = ev.data;
        const e = this.all.get(k);
        // (a browser that can't draw off the page keeps the plain colours)
        if (!skin || !e) return void (error && console.warn('train paint', k, error));
        e.colour = this.upload(skin, skin.colour);
        e.matter = this.upload(skin, skin.matter);
        this.changed();
      };
    }
    this.worker.postMessage({ kind, scale: this.scale });
  }

  private upload(s: Skin, levels: Uint8Array[]): WebGLTexture {
    const g = this.g, t = g.createTexture()!;
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, t);
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    g.pixelStorei(g.UNPACK_ALIGNMENT, 4);
    g.texStorage2D(g.TEXTURE_2D, levels.length, g.RGBA8, s.w, s.h);
    levels.forEach((d, i) => g.texSubImage2D(g.TEXTURE_2D, i, 0, 0, Math.max(1, s.w >> i), Math.max(1, s.h >> i), g.RGBA, g.UNSIGNED_BYTE, d));
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    if (this.aniso) g.texParameterf(g.TEXTURE_2D, this.aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);
    g.bindTexture(g.TEXTURE_2D, null);
    return t;
  }

  /** once a frame: lets go of skins not drawn for a while (thousands of frames) */
  tidy() {
    this.frame++;
    if (this.frame % 600) return;
    for (const [k, e] of this.all)
      if (e.colour && e.used < this.frame - 3000) {
        this.g.deleteTexture(e.colour);
        this.g.deleteTexture(e.matter);
        this.all.delete(k);
      }
  }
}
