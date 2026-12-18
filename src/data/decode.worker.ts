// Fetches and decodes Level III products off the main thread.
import { parseLevel3 } from '../level3/parse.ts';

export interface DecodeRequest {
  id: number;
  url: string;
}

self.onmessage = async (ev: MessageEvent<DecodeRequest>) => {
  const { id, url } = ev.data;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    const product = parseLevel3(buf);
    (self as unknown as Worker).postMessage({ id, product }, [product.data.buffer]);
  } catch (e) {
    (self as unknown as Worker).postMessage({ id, error: (e as Error).message });
  }
};
