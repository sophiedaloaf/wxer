// Video files from encoded frames (WebCodecs): MP4 for H.264 and H.265, WebM for VP9 and
// AV1. One video track at a constant frame rate, everything held in memory.

export interface Sample {
  data: Uint8Array;
  key: boolean;
  /** when it's shown, in frames */
  at: number;
}
export interface Track {
  codec: string;
  width: number;
  height: number;
  fps: number;
  samples: Sample[];
  /** the decoder's setup record (avcC, hvcC or av1C) */
  config?: Uint8Array;
  color?: { primaries: number; transfer: number; matrix: number; full: boolean };
}

const cat = (parts: (Uint8Array | number[])[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const be = (v: number, n: number) => Array.from({ length: n }, (_, i) => Math.floor(v / 2 ** (8 * (n - 1 - i))) % 256);
const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));

// ---------- MP4 (ISO base media) ----------

const u16 = (v: number) => be(v, 2);
const u32 = (v: number) => be(v, 4);
const box = (type: string, ...parts: (Uint8Array | number[])[]) => {
  const body = cat(parts);
  return cat([u32(body.length + 8), ascii(type), body]);
};
const full = (type: string, version: number, flags: number, ...parts: (Uint8Array | number[])[]) => box(type, [version, ...be(flags, 3)], ...parts);
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].flatMap(u32);
/** ticks per frame */
const TICK = 1000;

export function mp4(t: Track): Blob {
  const n = t.samples.length;
  const hevc = t.codec.startsWith('hvc1');
  const scale = t.fps * TICK;
  const dur = n * TICK;
  const ms = Math.round((n / t.fps) * 1000);
  const c = t.color;
  const entry = box(
    hevc ? 'hvc1' : 'avc1',
    [0, 0, 0, 0, 0, 0, 0, 1],
    new Array(16).fill(0),
    u16(t.width),
    u16(t.height),
    u32(0x480000),
    u32(0x480000),
    u32(0),
    u16(1),
    new Array(32).fill(0),
    u16(24),
    u16(0xffff),
    box(hevc ? 'hvcC' : 'avcC', t.config!),
    c ? box('colr', ascii('nclx'), u16(c.primaries), u16(c.transfer), u16(c.matrix), [c.full ? 0x80 : 0]) : [],
  );
  // frames stored out of the order they're shown in need their offsets listed
  const shift = t.samples.map((s, i) => (s.at - i) * TICK);
  const keys = t.samples.flatMap((s, i) => (s.key ? [i + 1] : []));
  const moov = (offset: number) => {
    const wide = offset > 0xffffffff;
    const stbl = box(
      'stbl',
      full('stsd', 0, 0, u32(1), entry),
      full('stts', 0, 0, u32(1), u32(n), u32(TICK)),
      shift.some((v) => v) ? full('ctts', 1, 0, u32(n), shift.flatMap((v) => [...u32(1), ...u32(v < 0 ? v + 2 ** 32 : v)])) : [],
      full('stss', 0, 0, u32(keys.length), keys.flatMap(u32)),
      full('stsc', 0, 0, u32(1), u32(1), u32(n), u32(1)),
      full('stsz', 0, 0, u32(0), u32(n), t.samples.flatMap((s) => u32(s.data.length))),
      full(wide ? 'co64' : 'stco', 0, 0, u32(1), be(offset, wide ? 8 : 4)),
    );
    return box(
      'moov',
      full('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(ms), u32(0x10000), u16(0x100), new Array(10).fill(0), MATRIX, new Array(24).fill(0), u32(2)),
      box(
        'trak',
        full('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(ms), new Array(16).fill(0), MATRIX, u32(t.width * 65536), u32(t.height * 65536)),
        box(
          'mdia',
          full('mdhd', 0, 0, u32(0), u32(0), u32(scale), u32(dur), u16(0x55c4), u16(0)),
          full('hdlr', 0, 0, u32(0), ascii('vide'), new Array(12).fill(0), ascii('WXER\0')),
          box('minf', full('vmhd', 0, 1, new Array(8).fill(0)), box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))), stbl),
        ),
      ),
    );
  };
  const ftyp = box('ftyp', ascii('isom'), u32(0x200), ascii('isomiso2mp41'));
  // the index goes first, so a player (or a web page) can start before it has the whole file
  const head = ftyp.length + moov(0).length;
  const size = t.samples.reduce((a, s) => a + s.data.length, 0);
  return new Blob([ftyp, moov(head + 16), u32bytes(1), new Uint8Array(ascii('mdat')), new Uint8Array(be(size + 16, 8)), ...(t.samples.map((s) => s.data) as BlobPart[])], { type: 'video/mp4' });
}
const u32bytes = (v: number) => new Uint8Array(u32(v));

// ---------- WebM (Matroska) ----------

const idBytes = (id: number) => {
  const b = be(id, 4);
  while (b[0] === 0) b.shift();
  return b;
};
const vint = (v: number) => [0x01, ...be(v, 7)]; // (always 8 bytes: allowed, and simple)
const el = (id: number, ...parts: (Uint8Array | number[])[]) => {
  const body = cat(parts);
  return cat([idBytes(id), vint(body.length), body]);
};
const uint = (id: number, v: number) => {
  const b = be(v, 6);
  while (b.length > 1 && b[0] === 0) b.shift();
  return el(id, b);
};
const float = (id: number, v: number) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, v);
  return el(id, b);
};
const str = (id: number, s: string) => el(id, ascii(s));

/** av1C from a codec string such as av01.0.13M.08 */
function av1Config(codec: string): number[] {
  const [, profile, level] = codec.split('.');
  const tier = level.endsWith('H') ? 0x80 : 0;
  return [0x81, (+profile << 5) | parseInt(level, 10), tier | 0x0c, 0]; // (8 bit, 4:2:0)
}

export function webm(t: Track): Blob {
  const av1 = t.codec.startsWith('av01');
  const time = (at: number) => Math.round((at * 1000) / t.fps);
  const c = t.color;
  const info = el(0x1549a966, uint(0x2ad7b1, 1e6), float(0x4489, time(t.samples.length)), str(0x4d80, 'WXER'), str(0x5741, 'WXER'));
  const tracks = el(
    0x1654ae6b,
    el(
      0xae,
      uint(0xd7, 1),
      uint(0x73c5, 1),
      uint(0x9c, 0),
      uint(0x83, 1),
      str(0x86, av1 ? 'V_AV1' : 'V_VP9'),
      av1 ? el(0x63a2, t.config ?? av1Config(t.codec)) : [],
      uint(0x23e383, Math.round(1e9 / t.fps)),
      el(
        0xe0,
        uint(0xb0, t.width),
        uint(0xba, t.height),
        c ? el(0x55b0, uint(0x55b1, c.matrix), uint(0x55b9, c.full ? 2 : 1), uint(0x55ba, c.transfer), uint(0x55bb, c.primaries)) : [],
      ),
    ),
  );
  const parts: Uint8Array[] = [];
  const cues: Uint8Array[] = [];
  let body = 0;
  for (let i = 0; i < t.samples.length; ) {
    // a cluster starts at each key frame (and before its 16-bit times run out)
    const t0 = time(t.samples[i].at);
    const blocks: Uint8Array[] = [];
    if (t.samples[i].key) cues.push(el(0xbb, uint(0xb3, t0), el(0xb7, uint(0xf7, 1), uint(0xf1, info.length + tracks.length + body))));
    do {
      const s = t.samples[i];
      blocks.push(el(0xa3, [0x81, ...u16(time(s.at) - t0), s.key ? 0x80 : 0], s.data));
      i++;
    } while (i < t.samples.length && !t.samples[i].key && time(t.samples[i].at) - t0 < 30000);
    const cl = el(0x1f43b675, uint(0xe7, t0), ...blocks);
    parts.push(cl);
    body += cl.length;
  }
  const cue = el(0x1c53bb6b, ...cues);
  const head = el(0x1a45dfa3, uint(0x4286, 1), uint(0x42f7, 1), uint(0x42f2, 4), uint(0x42f3, 8), str(0x4282, 'webm'), uint(0x4287, 4), uint(0x4285, 2));
  const seg = cat([idBytes(0x18538067), vint(info.length + tracks.length + body + cue.length)]);
  return new Blob([head, seg, info, tracks, ...(parts as BlobPart[]), cue], { type: 'video/webm' });
}
