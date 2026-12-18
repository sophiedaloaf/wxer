/// <reference lib="webworker" />
// Decompresses and parses Level II records off the main thread.
import { parseRecord, type RadialPack } from './parse.ts';

self.onmessage = (ev: MessageEvent<{ id: number; buf: ArrayBuffer }>) => {
  const { id, buf } = ev.data;
  try {
    const pack = parseRecord(new Uint8Array(buf));
    const transfer: ArrayBuffer[] = [pack.hdr.buffer as ArrayBuffer];
    for (const m of Object.values(pack.moments))
      if (m) transfer.push(m.gates.buffer as ArrayBuffer, m.firstKm.buffer as ArrayBuffer, m.gateKm.buffer as ArrayBuffer, m.offs.buffer as ArrayBuffer, m.data.buffer as ArrayBuffer);
    (self as unknown as Worker).postMessage({ id, pack } satisfies { id: number; pack: RadialPack }, transfer);
  } catch (e) {
    (self as unknown as Worker).postMessage({ id, error: String((e as Error).message ?? e) });
  }
};
