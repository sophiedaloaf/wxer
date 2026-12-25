import { bake } from './trainPaint.ts';

self.onmessage = (e: MessageEvent<{ kind: string; scale: number }>) => {
  const { kind, scale } = e.data;
  try {
    const skin = bake(kind, scale);
    (self as unknown as Worker).postMessage({ kind, skin }, [...skin.colour, ...skin.matter].map((a) => a.buffer));
  } catch (err) {
    (self as unknown as Worker).postMessage({ kind, error: String(err) });
  }
};
