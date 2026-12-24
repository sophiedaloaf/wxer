// Waiting, from a worker's clock: a page in a background tab has its own timers slowed to
// one a second, which would make a render there take all day.

const worker = new Worker(URL.createObjectURL(new Blob(['onmessage = (e) => setTimeout(() => postMessage(e.data[0]), e.data[1])'], { type: 'text/javascript' })));
const waiting = new Map<number, () => void>();
let next = 0;
worker.onmessage = (e: MessageEvent<number>) => {
  waiting.get(e.data)?.();
  waiting.delete(e.data);
};

export const sleep = (ms: number) =>
  new Promise<void>((done) => {
    waiting.set(++next, done);
    worker.postMessage([next, ms]);
  });
