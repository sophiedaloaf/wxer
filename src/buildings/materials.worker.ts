// The photographed surfaces buildings are clad in: each file holds, side by side, a
// material's colour, how it faces (x, y), its roughness, crevices and metalness. Packed here
// into two pictures the graphics card can sample.
export interface MaterialRequest {
  i: number;
  url: string;
  size: number;
}
export interface MaterialResult {
  i: number;
  /** colour (sRGB) · metalness, and facing x, y · roughness · crevices; bottom row first */
  a?: Uint8Array;
  b?: Uint8Array;
}
self.onmessage = async (e: MessageEvent<MaterialRequest>) => {
  const { i, url, size: S } = e.data, post = self as unknown as Worker;
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const img = await createImageBitmap(await r.blob(), { colorSpaceConversion: 'none' });
    const x = new OffscreenCanvas(S * 6, S).getContext('2d', { willReadFrequently: true })!;
    x.imageSmoothingQuality = 'high';
    x.drawImage(img, 0, 0, S * 6, S);
    img.close();
    const d = x.getImageData(0, 0, S * 6, S).data;
    const a = new Uint8Array(S * S * 4), b = new Uint8Array(S * S * 4);
    for (let y = 0; y < S; y++)
      for (let c = 0; c < S; c++) {
        const o = ((S - 1 - y) * S + c) * 4, at = (k: number) => (y * S * 6 + k * S + c) * 4;
        a.set([d[at(0)], d[at(0) + 1], d[at(0) + 2], d[at(5)]], o);
        b.set([d[at(1)], d[at(2)], d[at(3)], d[at(4)]], o);
      }
    post.postMessage({ i, a, b } satisfies MaterialResult, [a.buffer, b.buffer]);
  } catch {
    post.postMessage({ i } satisfies MaterialResult);
  }
};
