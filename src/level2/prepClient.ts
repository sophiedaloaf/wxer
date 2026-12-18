// Promise wrapper around the volume prep worker(s).
import type { PrepRequest } from './prep.worker.ts';

export class PrepClient {
  private workers: Worker[] = [];
  private next = 0;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private readonly count: number;

  constructor(count = 2) {
    this.count = count;
  }

  private pool() {
    if (!this.workers.length)
      for (let i = 0; i < this.count; i++) {
        const w = new Worker(new URL('./prep.worker.ts', import.meta.url), { type: 'module' });
        w.onmessage = (ev) => {
          const p = this.pending.get(ev.data.id);
          if (!p) return;
          this.pending.delete(ev.data.id);
          if (ev.data.error) p.reject(new Error(ev.data.error));
          else p.resolve(ev.data.res);
        };
        this.workers.push(w);
      }
    return this.workers;
  }

  run<T>(req: PrepRequest, transfer: Transferable[] = []): Promise<T> {
    const ws = this.pool();
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      ws[this.next++ % ws.length].postMessage({ id, req }, transfer);
    });
  }
}
