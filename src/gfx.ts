// Graphics quality tiers.
//
// A browser's user agent doesn't say what GPU the machine has (every Mac reports the
// same "Intel Mac OS X", Apple silicon included), so Auto asks WebGL instead: the
// WEBGL_debug_renderer_info extension names the GPU ("Apple M1", "NVIDIA GeForce RTX
// 3060", "Intel(R) Iris(TM) Plus"). That picks a starting tier; from there the heavy
// passes (the ocean's shading) adapt their resolution to measured frame times.

import type { LightQuality } from './render/SceneLight.ts';

export type GfxTier = 'ultra' | 'high' | 'balanced' | 'low' | 'perf';
export type GfxSetting = 'auto' | GfxTier;

export interface GfxProfile {
  tier: GfxTier;
  /** canvas pixels per CSS pixel (below the screen's own on Low: the cheapest big win) */
  pixelRatio: number;
  /**
   * ocean shading resolution: start, floor, ceiling (fractions of canvas pixels), and
   * `still`: used zoomed out with the camera at rest, where no waves are drawn and the
   * shading is cheap enough to run at (near) full resolution
   */
  ocean: { scale: number; min: number; max: number; fps: number; still: number };
  /**
   * the radar's 3D volumes: resolution (of CSS pixels) at rest and while the camera moves,
   * most steps a ray takes and the shortest (km), how finely clouds are drawn, the graphics
   * card's time a picture may take before it's drawn smaller (ms, 0: any), and `bounce`:
   * reflections in water (SSR), light between clouds and ground (SSGI) and finer grids
   */
  volume: { quality: number; moving: number; steps: number; step: number; detail: 0 | 1 | 2; budget: number; bounce: boolean };
  /** light traced through the ground, buildings and traffic (src/render/SceneLight.ts); null: none */
  light: LightQuality | null;
}

/** The saved choice. (What used to be called Ultra is Performance now.) */
export function savedGfx(): GfxSetting {
  const now = localStorage.getItem('wxer.graphics');
  const old = localStorage.getItem('wxer.gfx');
  const v = now ?? (old === 'ultra' ? 'perf' : old);
  return v && ['auto', 'ultra', 'high', 'balanced', 'low', 'perf'].includes(v) ? (v as GfxSetting) : 'auto';
}
export function saveGfx(v: GfxSetting) {
  localStorage.setItem('wxer.graphics', v);
}

/** The GPU's name, if the browser will tell (some hide it for privacy). */
export function gpuName(gl?: WebGLRenderingContext | WebGL2RenderingContext | null): string {
  try {
    const g = gl ?? document.createElement('canvas').getContext('webgl2');
    if (!g) return '';
    const ext = g.getExtension('WEBGL_debug_renderer_info');
    const name = ext ? g.getParameter(ext.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER);
    return String(name ?? '');
  } catch {
    return '';
  }
}

/**
 * A graphics card with the power for ray-traced clouds (src/render/CloudTracer.ts): a
 * desktop-class GeForce RTX, a recent mid-range or better Radeon, a big Apple chip, or a
 * workstation card. Being quick at the live map ("High") isn't enough.
 */
export function isHighEnd(name: string): boolean {
  const n = name.toLowerCase();
  const rtx = /rtx (\d)0(\d)0/.exec(n);
  if (rtx) return +rtx[2] >= 6 || (+rtx[1] >= 4 && +rtx[2] >= 5);
  if (/rtx (pro|a?[4-6]\d{3})|titan (rtx|v)/.test(n)) return true;
  if (/radeon.* rx (6[7-9]\d\d|7[6-9]\d\d|90[67]0)/.test(n)) return true;
  if (/apple m\d+ (max|ultra)/.test(n)) return true;
  const pro = /apple m(\d+) pro/.exec(n);
  return (!!pro && +pro[1] >= 3) || /arc.*b[57]\d0/.test(n);
}

/** A starting tier from the GPU's name. Unknown GPUs start balanced and adapt. */
export function guessTier(name: string): GfxTier {
  const n = name.toLowerCase();
  // software rendering, phone/tablet GPUs, older integrated graphics
  if (/swiftshader|llvmpipe|software|mali|adreno|powervr|apple gpu|intel.*(hd|uhd|iris)/.test(n)) return 'low';
  // Apple silicon: the base M1 and M2 (7–10 GPU cores) drawing a retina canvas spent
  // 60–90 ms a frame panning on Balanced with the clouds on (measured on an M1 Air):
  // they start on Low. Performance and Ultra stay choices the user makes.
  const m = /apple m(\d+)( pro| max| ultra)?/.exec(n);
  if (m) return m[2] || +m[1] >= 3 ? 'high' : 'low';
  if (/nvidia|geforce|rtx|quadro|radeon (rx|pro)|arc a/.test(n)) return 'high';
  return 'balanced';
}

export function profile(tier: GfxTier): GfxProfile {
  const dpr = window.devicePixelRatio || 1;
  switch (tier) {
    case 'ultra':
      // everything there is, for a strong desktop card
      return {
        tier, pixelRatio: dpr, ocean: { scale: 1, min: 0.6, max: 1, fps: 60, still: 1 },
        volume: { quality: 1, moving: 0.6, steps: 1400, step: 0.1, detail: 2, budget: 20, bounce: true },
        light: { rays: 3, scale: 0.6, min: 0.4, smooth: 4, budget: 8 },
      };
    case 'high':
      return {
        tier, pixelRatio: dpr, ocean: { scale: 0.75, min: 0.45, max: 1, fps: 60, still: 1 },
        volume: { quality: 0.75, moving: 0.45, steps: 900, step: 0.2, detail: 1, budget: 12, bounce: false },
        light: { rays: 1, scale: 0.5, min: 0.3, smooth: 4, budget: 4 },
      };
    case 'balanced':
      return {
        tier, pixelRatio: dpr, ocean: { scale: 0.5, min: 0.3, max: 0.75, fps: 30, still: 1 },
        volume: { quality: 0.6, moving: 0.35, steps: 600, step: 0.25, detail: 0, budget: 0, bounce: false },
        light: null,
      };
    case 'low':
      // a retina canvas has 4× the pixels of a 1× one: draw the map at ~1.25× and let
      // the browser upscale; the ocean shades at a fraction of that and upsamples again
      return {
        tier, pixelRatio: Math.min(dpr, 1.25), ocean: { scale: 0.4, min: 0.25, max: 0.5, fps: 24, still: 0.75 },
        volume: { quality: 0.5, moving: 0.35, steps: 500, step: 0.3, detail: 0, budget: 0, bounce: false },
        light: null,
      };
    case 'perf':
      // Performance: every feature, at the least it can cost. The map draws at 1×
      // (a quarter of a retina screen's pixels), the sea shades at a third of that, the
      // clouds are a lit 2D sheet zoomed out and a coarse, lighter volume close in (see
      // CloudLayer.lite), the buildings render small and upscale
      return {
        tier, pixelRatio: Math.min(dpr, 1), ocean: { scale: 0.32, min: 0.22, max: 0.42, fps: 20, still: 0.5 },
        volume: { quality: 0.35, moving: 0.3, steps: 350, step: 0.4, detail: 0, budget: 0, bounce: false },
        light: null,
      };
  }
}

export function resolveTier(setting: GfxSetting): GfxTier {
  return setting === 'auto' ? guessTier(gpuName()) : setting;
}
