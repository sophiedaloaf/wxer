/// <reference lib="webworker" />
// GIF encoder: each frame gets its own 255 colours (median cut), a light ordered dither
// so gradients don't band, and only stores the pixels that changed since the last one.

export type GifRequest =
  | { op: 'start'; width: number; height: number }
  | { op: 'frame'; rgba: Uint8ClampedArray; delay: number }
  | { op: 'end' };

let W = 0, H = 0;
let chunks: Uint8Array[] = [];
let prev: Uint8ClampedArray | null = null;
const CLEAR = 255; // the palette entry for "as before"

/** a byte buffer that grows */
class Bytes {
  buf = new Uint8Array(1 << 16);
  n = 0;
  push(b: number) {
    if (this.n === this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.n++] = b;
  }
  done() {
    return this.buf.slice(0, this.n);
  }
}
const u16 = (v: number) => [v & 255, (v >> 8) & 255];

/** up to 255 colours for the pixels given (a histogram of 5 bits a channel, cut at medians) */
function palette(px: Uint8ClampedArray, use: Uint8Array): number[][] {
  const count = new Uint32Array(32768);
  const sum = [new Float64Array(32768), new Float64Array(32768), new Float64Array(32768)];
  for (let i = 0, o = 0; i < use.length; i++, o += 4) {
    if (!use[i]) continue;
    const k = ((px[o] >> 3) << 10) | ((px[o + 1] >> 3) << 5) | (px[o + 2] >> 3);
    count[k]++;
    for (let c = 0; c < 3; c++) sum[c][k] += px[o + c];
  }
  const cells: number[] = [];
  for (let k = 0; k < 32768; k++) if (count[k]) cells.push(k);
  if (!cells.length) return [[0, 0, 0]];
  const mean = (k: number, c: number) => sum[c][k] / count[k];
  interface Box {
    cells: number[];
    axis: number;
    score: number;
  }
  const measure = (list: number[]): Box => {
    let axis = 0, wide = -1, total = 0;
    for (const k of list) total += count[k];
    for (let c = 0; c < 3; c++) {
      let m = 0, v = 0;
      for (const k of list) m += mean(k, c) * count[k];
      m /= total;
      for (const k of list) v += (mean(k, c) - m) ** 2 * count[k];
      if (v > wide) (wide = v), (axis = c);
    }
    // (rare colours count for more than their pixels: a small red core in a sea of blue)
    return { cells: list, axis, score: list.length > 1 ? wide / Math.sqrt(total) : -1 };
  };
  const boxes = [measure(cells)];
  while (boxes.length < CLEAR) {
    let b = 0;
    for (let i = 1; i < boxes.length; i++) if (boxes[i].score > boxes[b].score) b = i;
    const box = boxes[b];
    if (box.score <= 0) break;
    const list = box.cells.sort((x, y) => mean(x, box.axis) - mean(y, box.axis));
    let total = 0, run = 0, cut = 1;
    for (const k of list) total += count[k];
    for (; cut < list.length - 1; cut++) if ((run += count[list[cut - 1]]) >= total / 2) break;
    boxes[b] = measure(list.slice(0, cut));
    boxes.push(measure(list.slice(cut)));
  }
  return boxes.map(({ cells: list }) => {
    let n = 0;
    const s = [0, 0, 0];
    for (const k of list) {
      n += count[k];
      for (let c = 0; c < 3; c++) s[c] += sum[c][k];
    }
    return s.map((v) => Math.round(v / n));
  });
}

const BAYER = [0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21];

function lzw(idx: Uint8Array, out: Bytes) {
  out.push(8);
  const block = new Uint8Array(255);
  let fill = 0, acc = 0, bits = 0, size = 9, next = 258;
  const byte = (b: number) => {
    block[fill++] = b;
    if (fill === 255) flush();
  };
  const flush = () => {
    if (!fill) return;
    out.push(fill);
    for (let i = 0; i < fill; i++) out.push(block[i]);
    fill = 0;
  };
  const code = (c: number) => {
    acc |= c << bits;
    bits += size;
    while (bits >= 8) {
      byte(acc & 255);
      acc >>>= 8;
      bits -= 8;
    }
  };
  // (prefix, next index) → code, open addressing
  const MASK = 16383;
  const keys = new Int32Array(MASK + 1).fill(-1);
  const vals = new Uint16Array(MASK + 1);
  code(256);
  let cur = idx[0];
  for (let i = 1; i < idx.length; i++) {
    const k = (cur << 8) | idx[i];
    let h = (k * 0x9e3779b1) >>> 18;
    while (keys[h] !== -1 && keys[h] !== k) h = (h + 1) & MASK;
    if (keys[h] === k) {
      cur = vals[h];
      continue;
    }
    code(cur);
    if (next < 4096) {
      keys[h] = k;
      vals[h] = next++;
      if (next - 1 === 1 << size && size < 12) size++;
    } else {
      code(256);
      keys.fill(-1);
      size = 9;
      next = 258;
    }
    cur = idx[i];
  }
  code(cur);
  code(257);
  if (bits > 0) byte(acc & 255);
  flush();
  out.push(0);
}

function frame(px: Uint8ClampedArray, delay: number) {
  const n = W * H;
  const use = new Uint8Array(n).fill(1);
  let x0 = 0, y0 = 0, x1 = W - 1, y1 = H - 1;
  if (prev) {
    // a pixel off by a shade or two is left as it was
    x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let i = 0, o = 0; i < n; i++, o += 4) {
      if (Math.abs(px[o] - prev[o]) + Math.abs(px[o + 1] - prev[o + 1]) + Math.abs(px[o + 2] - prev[o + 2]) <= 6) {
        use[i] = 0;
        px[o] = prev[o], px[o + 1] = prev[o + 1], px[o + 2] = prev[o + 2];
        continue;
      }
      const x = i % W, y = (i - x) / W;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      y1 = y;
    }
    if (x1 < 0) x0 = y0 = x1 = y1 = 0; // (nothing changed: one pixel, to hold the time)
  }
  const pal = palette(px, use);
  const cache = new Int16Array(32768).fill(-1);
  const nearest = (r: number, g: number, b: number) => {
    const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    if (cache[k] >= 0) return cache[k];
    let best = 0, bd = Infinity;
    for (let i = 0; i < pal.length; i++) {
      const dr = pal[i][0] - r, dg = pal[i][1] - g, db = pal[i][2] - b;
      const d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
      if (d < bd) (bd = d), (best = i);
    }
    return (cache[k] = best);
  };
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const idx = new Uint8Array(w * h);
  const c8 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y + y0) * W + x + x0, o = i * 4;
      const d = (BAYER[((y + y0) & 7) * 8 + ((x + x0) & 7)] - 31.5) / 9;
      idx[y * w + x] = use[i] ? nearest(c8(px[o] + d) | 0, c8(px[o + 1] + d) | 0, c8(px[o + 2] + d) | 0) : CLEAR;
    }
  const out = new Bytes();
  for (const b of [0x21, 0xf9, 4, (1 << 2) | 1, ...u16(delay), CLEAR, 0, 0x2c, ...u16(x0), ...u16(y0), ...u16(w), ...u16(h), 0x87]) out.push(b);
  for (let i = 0; i < 256; i++) for (let c = 0; c < 3; c++) out.push(pal[i]?.[c] ?? 0);
  lzw(idx, out);
  chunks.push(out.done());
  prev = px;
}

self.onmessage = (ev: MessageEvent<GifRequest>) => {
  const m = ev.data;
  const post = (x: unknown) => (self as unknown as Worker).postMessage(x);
  try {
    if (m.op === 'start') {
      W = m.width;
      H = m.height;
      prev = null;
      const A = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
      // no shared palette; the NETSCAPE block makes it loop
      chunks = [new Uint8Array([...A('GIF89a'), ...u16(W), ...u16(H), 0x70, 0, 0, 0x21, 0xff, 11, ...A('NETSCAPE2.0'), 3, 1, 0, 0, 0])];
      post({ ok: true });
    } else if (m.op === 'frame') {
      frame(m.rgba, m.delay);
      post({ ok: true });
    } else {
      post({ ok: true, blob: new Blob([...(chunks as BlobPart[]), new Uint8Array([0x3b])], { type: 'image/gif' }) });
      chunks = [];
      prev = null;
    }
  } catch (e) {
    post({ error: String((e as Error).message ?? e) });
  }
};
