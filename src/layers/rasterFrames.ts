// Animates a sequence of raster tile sets (one source/layer per frame).
// Frames near the current one are preloaded at zero opacity so scrubbing
// is instant; distant frames are removed to bound memory.
//
// Order matters: the NWS mosaic tiles are rendered on request (~0.5 s each) over
// HTTP/1.1, so the browser fetches only ~6 at a time. Queuing a whole 40-frame loop
// at once put the frame on screen behind hundreds of other tiles. The shown frame
// loads first; the rest follow a couple of frames at a time.
//
// While the camera moves only the shown frame stays switched on. A layer at zero
// opacity still keeps its source loading tiles, so a zoom through the loop requested
// and decoded every frame's tiles at every zoom it passed (~100 per zoom-in, decoded on
// the main thread mid-animation). The hidden frames switch off for the move and load
// for the view where it stops.

import type { Map as MlMap, RasterTileSource } from 'maplibre-gl';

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
  /** preloadAll() is filling in the rest of the loop */
  private preloading = false;
  private pumpTimer = 0;
  /** the camera is moving: only the shown frame is switched on */
  private moving = false;
  /** turns a frame's tile address into the one to load (the dBZ range) */
  private address: (tiles: string) => string = (t) => t;
  /** the address each live frame was given */
  private given = new Map<string, string>();
  private readdressing = false;

  constructor(map: MlMap, prefix: string, beforeId: () => string | undefined, opts: { window?: number; tileSize?: number; maxzoom?: number; resampling?: 'nearest' | 'linear' } = {}) {
    this.map = map;
    this.prefix = prefix;
    this.beforeId = beforeId;
    this.window = opts.window ?? 4;
    this.tileSize = opts.tileSize ?? 256;
    this.maxzoom = opts.maxzoom ?? 12;
    this.resampling = opts.resampling ?? 'nearest';
    map.on('movestart', () => {
      this.moving = true;
      this.applyVisibility();
    });
    map.on('moveend', () => {
      this.moving = false;
      this.applyVisibility();
    });
  }

  /** the shown frame always on; the rest off while the camera moves */
  private applyVisibility() {
    const cur = this.frames[this.current]?.key;
    for (const k of this.live) {
      const id = this.id(k);
      if (!this.map.getLayer(id)) continue;
      const v = !this.moving || k === cur ? 'visible' : 'none';
      if (this.map.getLayoutProperty(id, 'visibility') !== v) this.map.setLayoutProperty(id, 'visibility', v);
    }
  }

  setFrames(frames: RasterFrame[]): void {
    this.stopPreload();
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
    const url = this.address(f.tiles);
    this.given.set(f.key, url);
    if (!this.map.getSource(id)) {
      this.map.addSource(id, { type: 'raster', tiles: [url], tileSize: this.tileSize, maxzoom: this.maxzoom });
    }
    this.map.addLayer(
      {
        id,
        type: 'raster',
        source: id,
        layout: { visibility: this.moving && this.frames[this.current]?.key !== f.key ? 'none' : 'visible' },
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
    // the shown frame first: its tiles go to the front of the request queue
    this.ensure(this.frames[index]);
    // neighbours for scrubbing; while preloading, the pump adds the rest in turn
    if (!this.preloading || this.loaded(this.frames[index]))
      for (const f of this.frames) if (want.has(f.key)) this.ensure(f);
    if (this.live.size > this.window * 4 + 8) {
      for (const k of [...this.live]) if (!want.has(k)) this.remove(k);
    }
    const cur = this.frames[index].key;
    for (const k of this.live) this.map.setPaintProperty(this.id(k), 'raster-opacity', k === cur ? this.opacity : 0);
    if (this.moving) this.applyVisibility();
  }

  /** the frame on screen, and how its tiles are cut */
  get shown(): { tiles: string; tileSize: number; maxzoom: number } | null {
    const f = this.visible && this.opacity > 0 ? this.frames[this.current] : undefined;
    return f ? { tiles: f.tiles, tileSize: this.tileSize, maxzoom: this.maxzoom } : null;
  }

  /** Get a frame ready to be shown next; true once it has its tiles. */
  prime(index: number): boolean {
    const f = this.frames[index];
    if (!f || !this.visible) return true;
    if (!this.live.has(f.key)) {
      if (this.ready) this.ensure(f);
      return false;
    }
    return this.loaded(f);
  }

  /** how many frames are in */
  get loadedCount(): number {
    return this.frames.filter((f) => this.live.has(f.key) && this.loaded(f)).length;
  }

  /** the frame on screen has all its tiles */
  get ready(): boolean {
    const f = this.visible ? this.frames[this.current] : undefined;
    return !f || this.loaded(f);
  }

  private loaded(f: RasterFrame): boolean {
    // (isSourceLoaded on a missing source fires a map 'error' event, logged to the
    // console even when the throw is caught: ask whether it exists first)
    const id = this.id(f.key);
    return !!this.map.getSource(id) && this.map.isSourceLoaded(id);
  }

  /**
   * Preload every frame (used for short sequences like the mosaic loop): the shown
   * frame first, then the others in playback order, a couple of frames at a time.
   */
  preloadAll(): void {
    this.preloading = true;
    this.pump();
  }

  private stopPreload() {
    this.preloading = false;
    clearTimeout(this.pumpTimer);
  }

  private pump = () => {
    clearTimeout(this.pumpTimer);
    if (!this.preloading || !this.frames.length) return;
    // nothing chosen yet (the timeline sets the frame right after loading): the latest
    const cur = this.current >= 0 && this.current < this.frames.length ? this.current : this.frames.length - 1;
    const order = [cur, ...this.frames.keys()].filter((i, k) => k === 0 || i !== cur);
    let busy = 0;
    let done = true;
    for (const i of order) {
      const f = this.frames[i];
      if (this.live.has(f.key)) {
        if (!this.loaded(f)) {
          busy++;
          done = false;
        }
        continue;
      }
      done = false;
      // nothing else until the shown frame is in; then two frames in flight
      if (busy >= (this.loaded(this.frames[cur]) ? 2 : 1)) break;
      this.ensure(f);
      busy++;
    }
    if (done) {
      this.preloading = false;
      return;
    }
    this.pumpTimer = window.setTimeout(this.pump, 200);
  };

  /** Change how tiles are loaded (the frames already in switch over, the shown one first). */
  setAddress(fn: (tiles: string) => string): void {
    this.address = fn;
    void this.readdress();
  }

  /**
   * One frame at a time, each waited for: a slider sends dozens of changes a second, and
   * reloading for every one put the last behind a queue of outdated ones. This way each
   * reload uses the latest address there is.
   */
  private async readdress() {
    if (this.readdressing) return;
    this.readdressing = true;
    for (;;) {
      const old = (f: RasterFrame | undefined) => !!f && this.live.has(f.key) && this.given.get(f.key) !== this.address(f.tiles);
      const shown = this.frames[this.current];
      const f = old(shown) ? shown : this.frames.find(old);
      if (!f) break;
      const url = this.address(f.tiles);
      this.given.set(f.key, url);
      (this.map.getSource(this.id(f.key)) as RasterTileSource | undefined)?.setTiles([url]);
      const t0 = performance.now();
      do await new Promise((r) => setTimeout(r, 30));
      while (this.live.has(f.key) && !this.loaded(f) && performance.now() - t0 < 1500);
    }
    this.readdressing = false;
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
    this.stopPreload();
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
