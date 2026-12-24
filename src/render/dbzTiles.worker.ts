/// <reference lib="webworker" />
// Applies the dBZ range to reflectivity that comes as finished pictures (the national
// mosaics, the archived composites and HRRR): each pixel's colour is looked up in the
// colour table it was drawn with, and those outside the range are made transparent.

/** IEM's N0Q table, from -32 dBZ in steps of 0.5 (the NWS mosaics are drawn with it too) */
const TABLE =
  '85718f85728f86738d87758b87768b887789897987897a878a7b858b7d848b7e848c7f828d81808d82808e837e8f847c' +
  '8f857c90877b918879918979928b77938d759691539894579b975b9d9a60a09d64a3a068a5a36da8a671aaa976adac7a' +
  'b0af7eb2b283b7b88cbabb90bdbe94bfc199c2c49dc4c7a2c7caa6cacdaaccd0afd2d4b4cfd2b4c9ccb4c6c9b4c3c7b4' +
  'c0c4b4bdc1b4b9beb4b6bbb4b3b9b4b0b6b4adb3b4aab0b4a4abb4a0a8b49da5b49aa2b497a0b4949db4919ab4949bb5' +
  '9098b48c95b38892b2808cb07c89af7886ae7483ac7080ab6c7daa6779a96376a85f73a75b70a6576da44f67a24b64a1' +
  '4761a0435e9f415b9e4361a24568a6486faa4a76ae4d7db24f84b6518bbb5699c3599fc75ba6cb5eadcf60b4d462bbd8' +
  '65c2dc67c9e06ad0e46fd6e868d6d759d6b352d6a24bd69043d67e3cd66d35d65b11d51811d11710cd1710c81610c416' +
  '0fbc150fb7140eb3140eaf130eab130da6120da2120d9e110c99110c95100c91100b880f0b840e0a800e0a7c0d0a770d' +
  '09730c096f0c096b0b08660b08620a095e09327308467d085b88076f9207849d0698a806adb205c1bd05d6c704ead204' +
  'ffe200ffd800ffd300ffce00ffc900ffc400ffc000ffbb00ffb600ffb100ffac00ffa700ffa200ff9900ff9400ff8f00' +
  'ff8a00ff8500ff8000ff0000f80000f10000ea0000e30000d50000cd0000c60000bf0000b80000b10000aa0000a30000' +
  '9b00009400008d00007f0000780000710000fffffffff5ffffeaffffdfffffd4ffffc9ffffbeffffb3ffff9dffff92ff' +
  'ff75fffc6bfdf960faf656f7f34bf4f040f1ed36efea2bece720e9e10be3b200ffac00fca400f79b00f49300ef8800ea' +
  '8300e87900e27200dd6900db05ecf005ebf005eaf0';
const FIRST = -32;
const STEP = 0.5;

/** [dBZ, r, g, b]; the NWS tiles run smoothly from orange to red where IEM's table jumps */
function table(nws: boolean): number[][] {
  const out: number[][] = [];
  for (let i = 0; i * 6 < TABLE.length; i++) {
    const v = FIRST + i * STEP;
    const n = parseInt(TABLE.slice(i * 6, i * 6 + 6), 16);
    if (nws && v > 44.5 && v < 49.5) out.push([v, 255, Math.round((177 * (49.5 - v)) / 5), 0]);
    else out.push([v, n >> 16, (n >> 8) & 255, n & 255]);
  }
  return out;
}
const tables = { nws: table(true), iem: table(false) };
const seen = { nws: new Map<number, number>(), iem: new Map<number, number>() };

function dbzOf(kind: 'nws' | 'iem', rgb: number): number {
  let v = seen[kind].get(rgb);
  if (v === undefined) {
    const r = rgb & 255, g = (rgb >> 8) & 255, b = (rgb >> 16) & 255;
    let best = Infinity;
    v = 0;
    for (const t of tables[kind]) {
      const d = (r - t[1]) ** 2 + (g - t[2]) ** 2 + (b - t[3]) ** 2;
      if (d < best) (best = d), (v = t[0]);
    }
    seen[kind].set(rgb, v);
  }
  return v;
}

// the pictures as downloaded, so moving the range doesn't fetch them again
const KEEP = 40e6;
const files = new Map<string, Blob>();
let held = 0;
async function file(url: string, signal: AbortSignal): Promise<Blob> {
  const have = files.get(url);
  if (have) {
    files.delete(url);
    files.set(url, have);
    return have;
  }
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error(`tile failed (${r.status})`);
  const b = await r.blob();
  if (!files.has(url)) {
    files.set(url, b);
    held += b.size;
  }
  for (const [k, x] of files) {
    if (held <= KEEP) break;
    files.delete(k);
    held -= x.size;
  }
  return b;
}

// ---------- the value under the cursor ----------

type Pixels = { w: number; h: number; d: Uint8ClampedArray };
const decoded = new Map<string, Promise<Pixels>>();
/** a picture's pixels (the last few are kept: a moving cursor asks for the same one) */
function pixels(url: string): Promise<Pixels> {
  let p = decoded.get(url);
  if (!p) {
    p = (async () => {
      const pic = await createImageBitmap(await file(url, new AbortController().signal), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      const { width: w, height: h } = pic;
      const c = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })!;
      c.drawImage(pic, 0, 0);
      pic.close();
      return { w, h, d: c.getImageData(0, 0, w, h).data };
    })();
    p.catch(() => decoded.delete(url));
  }
  decoded.delete(url);
  decoded.set(url, p);
  for (const k of decoded.keys()) {
    if (decoded.size <= 8) break;
    decoded.delete(k);
  }
  return p;
}
/** `legend`: the picture of the colours, for those without a table here; `at` comes back as how far along it (0…1) */
type Probe = { id: number; probe: [number, number]; url: string; kind: 'nws' | 'iem' | 'legend'; legend?: string };
async function probe(job: Probe) {
  try {
    const p = await pixels(job.url);
    const at = (v: number, n: number) => Math.min(n - 1, Math.floor(v * n));
    const i = (at(job.probe[1], p.h) * p.w + at(job.probe[0], p.w)) * 4;
    const [r, g, b, a] = p.d.subarray(i, i + 4);
    if (a < 8) return post({ id: job.id, out: null });
    let v = 0;
    if (job.kind !== 'legend') v = dbzOf(job.kind, r | (g << 8) | (b << 16));
    else if (job.legend) {
      const l = await pixels(job.legend);
      let best = Infinity;
      for (let x = 0; x < l.w; x++) {
        const k = (4 * l.w + x) * 4;
        const d = (r - l.d[k]) ** 2 + (g - l.d[k + 1]) ** 2 + (b - l.d[k + 2]) ** 2;
        if (d < best) (best = d), (v = (x + 0.5) / l.w);
      }
    }
    post({ id: job.id, out: { v, rgb: [r, g, b] } });
  } catch (e) {
    post({ id: job.id, error: String((e as Error).message ?? e) });
  }
}

type Job = { id: number; url: string; kind: 'nws' | 'iem'; lo: number; hi: number };
const running = new Map<number, AbortController>();
const post = (m: unknown, t: Transferable[] = []) => (self as unknown as Worker).postMessage(m, t);

self.onmessage = async (ev: MessageEvent<Job | Probe | { cancel: number }>) => {
  const job = ev.data;
  if ('cancel' in job) {
    running.get(job.cancel)?.abort();
    return;
  }
  if ('probe' in job) return void probe(job);
  const stop = new AbortController();
  running.set(job.id, stop);
  try {
    const blob = await file(job.url, stop.signal);
    stop.signal.throwIfAborted();
    const pic = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    const { width: w, height: h } = pic;
    const c = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })!;
    c.drawImage(pic, 0, 0);
    pic.close();
    const img = c.getImageData(0, 0, w, h);
    const px = new Uint32Array(img.data.buffer);
    let last = 0, hide = false;
    for (let i = 0; i < px.length; i++) {
      const p = px[i];
      if (!(p >>> 24)) continue;
      if (p !== last) {
        const v = dbzOf(job.kind, p & 0xffffff);
        hide = v < job.lo || v > job.hi;
        last = p;
      }
      if (hide) px[i] = 0;
    }
    const out = await createImageBitmap(img);
    post({ id: job.id, out }, [out]);
  } catch (e) {
    post({ id: job.id, error: String((e as Error).message ?? e) });
  }
  running.delete(job.id);
};
