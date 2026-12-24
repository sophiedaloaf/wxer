// Promise wrapper around the volume prep worker(s).
import type { PrepRequest } from './prep.worker.ts';

export class PrepClient {
  private workers: Worker[] = [];
  /** jobs each worker has */
  private busy: number[] = [];
  private seq = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private count: number;

  constructor(count = 2) {
    this.count = count;
  }

  private pool() {
      while (this.workers.length < this.count) {
        const w = new Worker(new URL('./prep.worker.ts', import.meta.url), { type: 'module' });
        w.onmessage = (ev) => {
          const p = this.pending.get(ev.data.id);
          if (!p) return;
          this.pending.delete(ev.data.id);
          if (ev.data.error) p.reject(new Error(ev.data.error));
          else p.resolve(ev.data.res);
        };
        this.workers.push(w);
        this.busy.push(0);
      }
    return this.workers;
  }

  /** more workers for a while (a render), or back to fewer once they're done */
  resize(count: number) {
    this.count = count;
    while (this.workers.length > count && !this.busy[this.busy.length - 1]) {
      this.workers.pop()!.terminate();
      this.busy.pop();
    }
  }

  run<T>(req: PrepRequest, transfer: Transferable[] = []): Promise<T> {
    const ws = this.pool();
    const id = ++this.seq;
    let w = 0;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      // (the least busy: a scan's clouds take seconds, a motion field a moment)
      w = this.busy.indexOf(Math.min(...this.busy));
      this.busy[w]++;
      ws[w].postMessage({ id, req }, transfer);
    }).finally(() => {
      this.busy[w]--;
      if (this.workers.length > this.count) this.resize(this.count);
    });
  }
}
