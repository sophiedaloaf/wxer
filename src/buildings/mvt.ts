// A minimal Mapbox Vector Tile reader: just enough to pull one layer's polygons and
// properties out of a tile (protobuf wire format, MVT 2.x geometry commands).

type Value = string | number | boolean | null;

export interface MvtFeature {
  id: number | null;
  type: number; // 1 point, 2 line, 3 polygon
  props: Record<string, Value>;
  /** rings (or lines), each a flat [x0, y0, x1, y1, …] in tile units (not closed) */
  rings: number[][];
}
export interface MvtLayer {
  extent: number;
  features: MvtFeature[];
}

class Reader {
  pos = 0;
  readonly buf: Uint8Array;
  constructor(buf: Uint8Array) {
    this.buf = buf;
  }
  varint(): number {
    let r = 0, mul = 1, b: number;
    do {
      b = this.buf[this.pos++];
      r += (b & 0x7f) * mul; // (no bit ops: ids exceed 32 bits)
      mul *= 128;
    } while (b & 0x80);
    return r;
  }
  svarint(): number {
    const v = this.varint();
    return v % 2 === 1 ? (v + 1) / -2 : v / 2;
  }
  skip(wire: number) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.pos += this.varint();
    else if (wire === 5) this.pos += 4;
    else throw new Error(`mvt: wire type ${wire}`);
  }
  bytes(): Uint8Array {
    const n = this.varint();
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }
}
const td = new TextDecoder();

function readValue(b: Uint8Array): Value {
  const r = new Reader(b);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let v: Value = null;
  while (r.pos < b.length) {
    const tag = r.varint(), f = tag >> 3, w = tag & 7;
    if (f === 1) v = td.decode(r.bytes());
    else if (f === 2) { v = dv.getFloat32(r.pos, true); r.pos += 4; }
    else if (f === 3) { v = dv.getFloat64(r.pos, true); r.pos += 8; }
    else if (f === 4 || f === 5) v = r.varint();
    else if (f === 6) v = r.svarint();
    else if (f === 7) v = r.varint() !== 0;
    else r.skip(w);
  }
  return v;
}

/** One layer of a tile, by name; null when the tile hasn't got it. */
export function readLayer(tile: Uint8Array, name: string): MvtLayer | null {
  const r = new Reader(tile);
  while (r.pos < tile.length) {
    const tag = r.varint();
    if (tag >> 3 !== 3 || (tag & 7) !== 2) {
      r.skip(tag & 7);
      continue;
    }
    const layer = r.bytes();
    const out = parseLayer(layer, name);
    if (out) return out;
  }
  return null;
}

function parseLayer(b: Uint8Array, want: string): MvtLayer | null {
  const r = new Reader(b);
  let name = '';
  let extent = 4096;
  const keys: string[] = [];
  const values: Value[] = [];
  const feats: Uint8Array[] = [];
  while (r.pos < b.length) {
    const tag = r.varint(), f = tag >> 3, w = tag & 7;
    if (f === 1) name = td.decode(r.bytes());
    else if (f === 2) feats.push(r.bytes());
    else if (f === 3) keys.push(td.decode(r.bytes()));
    else if (f === 4) values.push(readValue(r.bytes()));
    else if (f === 5) extent = r.varint();
    else r.skip(w);
  }
  if (name !== want) return null;
  return { extent, features: feats.map((fb) => parseFeature(fb, keys, values)) };
}

function parseFeature(b: Uint8Array, keys: string[], values: Value[]): MvtFeature {
  const r = new Reader(b);
  let id: number | null = null, type = 0;
  const props: Record<string, Value> = {};
  let geom: Uint8Array | null = null;
  while (r.pos < b.length) {
    const tag = r.varint(), f = tag >> 3, w = tag & 7;
    if (f === 1) id = r.varint();
    else if (f === 2) {
      const end = r.varint() + r.pos;
      while (r.pos < end) {
        const k = r.varint(), v = r.varint();
        props[keys[k]] = values[v];
      }
    } else if (f === 3) type = r.varint();
    else if (f === 4) geom = r.bytes();
    else r.skip(w);
  }
  const rings: number[][] = [];
  if (geom) {
    const g = new Reader(geom);
    const least = type * 2; // (a point, a line, a ring)
    let x = 0, y = 0, ring: number[] | null = null;
    while (g.pos < geom.length) {
      const ci = g.varint(), cmd = ci & 7, n = ci >> 3;
      if (cmd === 1 || cmd === 2) {
        for (let i = 0; i < n; i++) {
          x += g.svarint();
          y += g.svarint();
          if (cmd === 1) {
            if (ring && ring.length >= least) rings.push(ring);
            ring = [];
          }
          ring!.push(x, y);
        }
      } else if (cmd === 7) {
        if (ring && ring.length >= least) rings.push(ring);
        ring = null;
      }
    }
    if (ring && ring.length >= least) rings.push(ring);
  }
  return { id, type, props, rings };
}

/** signed area (tile units, y down: positive for an MVT exterior ring) */
export function ringArea(r: number[]): number {
  let a = 0;
  for (let i = 0, n = r.length; i < n; i += 2) {
    const j = (i + 2) % n;
    a += r[i] * r[j + 1] - r[j] * r[i + 1];
  }
  return a / 2;
}
