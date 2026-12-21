// Graphics quality tiers.
//
// A browser's user agent doesn't say what GPU the machine has (every Mac reports the
// same "Intel Mac OS X", Apple silicon included), so Auto asks WebGL instead: the
// WEBGL_debug_renderer_info extension names the GPU ("Apple M1", "NVIDIA GeForce RTX
// 3060", "Intel(R) Iris(TM) Plus"). That picks a starting tier; from there the heavy
// passes (the ocean's shading) adapt their resolution to measured frame times.

export type GfxTier = 'high' | 'balanced' | 'low' | 'ultra';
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

/** A starting tier from the GPU's name. Unknown GPUs start balanced and adapt. */
export function guessTier(name: string): GfxTier {
  const n = name.toLowerCase();
  // software rendering, phone/tablet GPUs, older integrated graphics
  if (/swiftshader|llvmpipe|software|mali|adreno|powervr|apple gpu|intel.*(hd|uhd|iris)/.test(n)) return 'low';
  // Apple silicon: the base M1 and M2 (7–10 GPU cores) drawing a retina canvas spent
  // 60–90 ms a frame panning on Balanced with the clouds on (measured on an M1 Air):
  // they start on Low. Ultra performance stays a choice the user makes.
  const m = /apple m(\d+)( pro| max| ultra)?/.exec(n);
  if (m) return m[2] || +m[1] >= 3 ? 'high' : 'low';
  if (/nvidia|geforce|rtx|quadro|radeon (rx|pro)|arc a/.test(n)) return 'high';
  return 'balanced';
}

export function profile(tier: GfxTier): GfxProfile {
  const dpr = window.devicePixelRatio || 1;
  switch (tier) {
    case 'high':
      return { tier, pixelRatio: dpr, ocean: { scale: 0.75, min: 0.45, max: 1, fps: 60, still: 1 } };
    case 'balanced':
      return { tier, pixelRatio: dpr, ocean: { scale: 0.5, min: 0.3, max: 0.75, fps: 30, still: 1 } };
    case 'low':
      // a retina canvas has 4× the pixels of a 1× one: draw the map at ~1.25× and let
      // the browser upscale; the ocean shades at a fraction of that and upsamples again
      return { tier, pixelRatio: Math.min(dpr, 1.25), ocean: { scale: 0.4, min: 0.25, max: 0.5, fps: 24, still: 0.75 } };
    case 'ultra':
      // Ultra performance: every feature, at the least it can cost. The map draws at 1×
      // (a quarter of a retina screen's pixels), the sea shades at a third of that, the
      // clouds are a lit 2D sheet zoomed out and a coarse, lighter volume close in (see
      // CloudLayer.lite), the buildings render small and upscale
      return { tier, pixelRatio: Math.min(dpr, 1), ocean: { scale: 0.32, min: 0.22, max: 0.42, fps: 20, still: 0.5 } };
  }
}

export function resolveTier(setting: GfxSetting): GfxTier {
  return setting === 'auto' ? guessTier(gpuName()) : setting;
}
