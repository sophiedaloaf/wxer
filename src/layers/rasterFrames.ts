// Animates a sequence of raster tile sets (one source/layer per frame).
// Frames near the current one are preloaded at zero opacity so scrubbing
// is instant; distant frames are removed to bound memory.

import type { Map as MlMap } from 'maplibre-gl';

export interface RasterFrame {
  time: number;
  tiles: string;
  key: string;
}

export class RasterFrames {
  private map: MlMap;
  private prefix: string;
  private beforeId: () => string | undefined;
  private frames: RasterFrame[] = [];
  private live = new Set<string>();
  private current = -1;
  private opacity = 0.85;
  private window: number;
  private tileSize: number;
  private resampling: 'nearest' | 'linear';
  maxzoom: number;
  visible = true;

  constructor(map: MlMap, prefix: string, beforeId: () => string | undefined, opts: { window?: number; tileSize?: number; maxzoom?: number; resampling?: 'nearest' | 'linear' } = {}) {
    this.map = map;
    this.prefix = prefix;
    this.beforeId = beforeId;
    this.window = opts.window ?? 4;
    this.tileSize = opts.tileSize ?? 256;
    this.maxzoom = opts.maxzoom ?? 12;
    this.resampling = opts.resampling ?? 'nearest';
  }

  setFrames(frames: RasterFrame[]): void {
    const keep = new Set(frames.map((f) => f.key));
    for (const k of [...this.live]) if (!keep.has(k)) this.remove(k);
    this.frames = frames;
    this.current = -1;
  }

  getFrames(): RasterFrame[] {
    return this.frames;
  }

  private id(key: string) {
    return `${this.prefix}-${key}`;
  }

  private ensure(f: RasterFrame) {
    const id = this.id(f.key);
    if (this.live.has(f.key)) return;
    if (!this.map.getSource(id)) {
      this.map.addSource(id, { type: 'raster', tiles: [f.tiles], tileSize: this.tileSize, maxzoom: this.maxzoom });
    }
    this.map.addLayer(
      {
        id,
        type: 'raster',
        source: id,
        paint: { 'raster-opacity': 0, 'raster-opacity-transition': { duration: 0 }, 'raster-fade-duration': 0, 'raster-resampling': this.resampling },
      },
      this.beforeId(),
    );
    this.live.add(f.key);
  }

  private remove(key: string) {
    const id = this.id(key);
    if (this.map.getLayer(id)) this.map.removeLayer(id);
    if (this.map.getSource(id)) this.map.removeSource(id);
    this.live.delete(key);
  }

  /** Show frame index (or -1 for none). */
  show(index: number): void {
    this.current = index;
    if (!this.visible || index < 0 || index >= this.frames.length) {
      for (const k of this.live) this.map.setPaintProperty(this.id(k), 'raster-opacity', 0);
      return;
    }
    const lo = Math.max(0, index - 1);
    const hi = Math.min(this.frames.length - 1, index + this.window);
    const want = new Set<string>();
    for (let i = lo; i <= hi; i++) want.add(this.frames[i].key);
    // keep a few extra already-loaded frames to make looping smooth
    for (const f of this.frames) if (want.has(f.key)) this.ensure(f);
    if (this.live.size > this.window * 4 + 8) {
      for (const k of [...this.live]) if (!want.has(k)) this.remove(k);
    }
    const cur = this.frames[index].key;
    for (const k of this.live) this.map.setPaintProperty(this.id(k), 'raster-opacity', k === cur ? this.opacity : 0);
  }

  /** Preload every frame (used for short sequences like the mosaic loop). */
  preloadAll(): void {
    for (const f of this.frames) this.ensure(f);
    this.show(this.current);
  }

  setOpacity(o: number): void {
    this.opacity = o;
    this.show(this.current);
  }

  setVisible(v: boolean): void {
    this.visible = v;
    this.show(this.current);
  }

  clear(): void {
    for (const k of [...this.live]) this.remove(k);
    this.frames = [];
    this.current = -1;
  }

  /** Re-add layers after a basemap style change. */
  reattach(): void {
    this.live.clear();
    this.show(this.current);
  }
}
