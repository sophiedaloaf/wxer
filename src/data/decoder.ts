// Pool of decode workers with an LRU cache of decoded products.
import type { L3Product } from '../level3/parse.ts';

type Pending = { resolve: (p: L3Product) => void; reject: (e: Error) => void };

export class DecoderPool {
  private workers: Worker[] = [];
  private next = 0;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private cache = new Map<string, Promise<L3Product>>();
  /** decoded bytes per cached url (0 while in flight) */
  private sizes = new Map<string, number>();
  private bytes = 0;
  /**
   * Byte budget, not an entry count: super-res products are ~1.3 MB each, so a few
   * hundred entries left over from other sites and products could pin half a gigabyte.
   * The current timeline (≤ 90 scans) always fits.
   */
  private maxBytes = 192 * 1024 * 1024;
  private maxEntries = 400;

  constructor(size = Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 1))) {
    for (let i = 0; i < size; i++) {
      const w = new Worker(new URL('./decode.worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (ev) => {
        const { id, product, error } = ev.data;
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        if (error) p.reject(new Error(error));
        else p.resolve(product);
      };
      this.workers.push(w);
    }
  }

  get(url: string): Promise<L3Product> {
    const hit = this.cache.get(url);
    if (hit) {
      this.cache.delete(url);
      this.cache.set(url, hit);
      return hit;
    }
    const id = ++this.seq;
    const p = new Promise<L3Product>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.workers[this.next++ % this.workers.length].postMessage({ id, url });
    });
    this.cache.set(url, p);
    this.sizes.set(url, 0);
    p.then(
      (prod) => {
        if (this.cache.get(url) !== p) return;
        const n = prod.data.byteLength;
        this.bytes += n - (this.sizes.get(url) ?? 0);
        this.sizes.set(url, n);
        this.trim();
      },
      () => {
        if (this.cache.get(url) === p) this.evict(url);
      },
    );
    this.trim();
    return p;
  }

  private evict(url: string) {
    this.cache.delete(url);
    this.bytes -= this.sizes.get(url) ?? 0;
    this.sizes.delete(url);
  }

  private trim() {
    // oldest first; never the newest entry
    while ((this.bytes > this.maxBytes || this.cache.size > this.maxEntries) && this.cache.size > 1)
      this.evict(this.cache.keys().next().value!);
  }
}
