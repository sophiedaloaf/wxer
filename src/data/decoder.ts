// Pool of decode workers with an LRU cache of decoded products.
import type { L3Product } from '../level3/parse.ts';

type Pending = { resolve: (p: L3Product) => void; reject: (e: Error) => void };

export class DecoderPool {
  private workers: Worker[] = [];
  private next = 0;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private cache = new Map<string, Promise<L3Product>>();
  private maxCache = 400;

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
    p.catch(() => this.cache.delete(url));
    this.cache.set(url, p);
    while (this.cache.size > this.maxCache) this.cache.delete(this.cache.keys().next().value!);
    return p;
  }
}
