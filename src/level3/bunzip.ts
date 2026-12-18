// Fast bzip2 decompressor.
//
// The reference algorithm (Seward's bzip2 1.0), written for throughput in JS:
// a 32-bit bit buffer, 10-bit Huffman lookup tables with a canonical-code
// fallback, typed-array MTF, and a counting-sort inverse BWT into a reused
// Uint32Array. Handles concatenated streams. Level II volumes are ~70 MB of
// bzip2 output each, so this is on the hot path.

const LOOKUP_BITS = 10;
const MAX_GROUPS = 6;
const MAX_ALPHA = 258;
const MAX_SELECTORS = 18002;

class BitReader {
  bits = 0;
  count = 0;
  pos: number;
  src: Uint8Array;
  constructor(src: Uint8Array, start: number) {
    this.src = src;
    this.pos = start;
  }
  /** Ensure at least 24 bits are buffered (pads with zeros past the end). */
  fill() {
    while (this.count <= 24) {
      this.bits = (this.bits << 8) | (this.pos < this.src.length ? this.src[this.pos] : 0);
      this.pos++;
      this.count += 8;
    }
  }
  read(n: number): number {
    // n ≤ 24
    if (this.count < n) this.fill();
    this.count -= n;
    return (this.bits >>> this.count) & ((1 << n) - 1);
  }
  bit(): number {
    if (this.count < 1) this.fill();
    this.count--;
    return (this.bits >>> this.count) & 1;
  }
  read32(): number {
    return ((this.read(16) << 16) | this.read(16)) >>> 0;
  }
  /** bytes consumed so far, rounded down to whole bytes */
  get bytePos() {
    return this.pos - (this.count >> 3);
  }
  alignToByte() {
    this.count -= this.count & 7;
  }
}

interface Table {
  lookup: Int32Array; // (sym << 5) | len, or -1 when the code is longer than LOOKUP_BITS
  limit: Int32Array; // per length: largest code value of that length
  base: Int32Array;
  perm: Int32Array;
  minLen: number;
  maxLen: number;
}

function makeTable(lengths: Uint8Array, alphaSize: number): Table {
  let minLen = 32;
  let maxLen = 0;
  for (let i = 0; i < alphaSize; i++) {
    if (lengths[i] > maxLen) maxLen = lengths[i];
    if (lengths[i] < minLen) minLen = lengths[i];
  }
  const perm = new Int32Array(MAX_ALPHA);
  let pp = 0;
  for (let len = minLen; len <= maxLen; len++) for (let s = 0; s < alphaSize; s++) if (lengths[s] === len) perm[pp++] = s;
  const count = new Int32Array(22);
  for (let s = 0; s < alphaSize; s++) count[lengths[s]]++;
  const limit = new Int32Array(22).fill(-1);
  const base = new Int32Array(22);
  // canonical codes: first code of each length, and index into perm
  let code = 0;
  let idx = 0;
  for (let len = minLen; len <= maxLen; len++) {
    base[len] = idx - code; // perm index = code + base[len]
    code += count[len];
    idx += count[len];
    limit[len] = code - 1;
    code <<= 1;
  }
  const lookup = new Int32Array(1 << LOOKUP_BITS).fill(-1);
  for (let len = minLen; len <= Math.min(maxLen, LOOKUP_BITS); len++) {
    for (let c = 0; c <= limit[len]; c++) {
      const pi = c + base[len];
      if (pi < 0 || pi >= idx || lengths[perm[pi]] !== len) continue;
      const shift = LOOKUP_BITS - len;
      const start = c << shift;
      const entry = (perm[pi] << 5) | len;
      for (let k = 0; k < 1 << shift; k++) lookup[start + k] = entry;
    }
  }
  return { lookup, limit, base, perm, minLen, maxLen };
}

let tt = new Uint32Array(0);

export function bunzip(src: Uint8Array, sizeHint = 0): Uint8Array {
  let out = new Uint8Array(Math.max(sizeHint, src.length * 6, 1 << 16));
  let outLen = 0;
  const ensure = (n: number) => {
    if (outLen + n <= out.length) return;
    let cap = out.length * 2;
    while (cap < outLen + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(out.subarray(0, outLen));
    out = next;
  };

  const br = new BitReader(src, 0);
  const seqToUnseq = new Uint8Array(256);
  const mtf = new Uint8Array(256);
  const selectorsMtf = new Uint8Array(MAX_SELECTORS);
  const selectors = new Uint8Array(MAX_SELECTORS);
  const lens = new Uint8Array(MAX_ALPHA);
  const byteCount = new Int32Array(256);

  while (br.bytePos + 4 <= src.length) {
    // stream header "BZh1".."BZh9"
    if (br.read(8) !== 0x42 || br.read(8) !== 0x5a || br.read(8) !== 0x68) {
      if (outLen) break; // trailing garbage after a valid stream
      throw new Error('bunzip: not a bzip2 stream');
    }
    const level = br.read(8) - 0x30;
    if (level < 1 || level > 9) throw new Error('bunzip: bad block size');
    const blockMax = level * 100000;
    if (tt.length < blockMax) tt = new Uint32Array(blockMax);

    for (;;) {
      const m1 = br.read(24);
      const m2 = br.read(24);
      if (m1 === 0x177245 && m2 === 0x385090) {
        br.read32(); // stream CRC
        br.alignToByte();
        break;
      }
      if (m1 !== 0x314159 || m2 !== 0x265359) throw new Error('bunzip: bad block magic');
      br.read32(); // block CRC
      if (br.bit()) throw new Error('bunzip: randomised blocks unsupported');
      const origPtr = br.read(24);

      // symbol map
      let nInUse = 0;
      const used16 = br.read(16);
      for (let i = 0; i < 16; i++) {
        if (used16 & (0x8000 >> i)) {
          const u = br.read(16);
          for (let j = 0; j < 16; j++) if (u & (0x8000 >> j)) seqToUnseq[nInUse++] = i * 16 + j;
        }
      }
      if (!nInUse) throw new Error('bunzip: empty symbol map');
      const alphaSize = nInUse + 2;
      const nGroups = br.read(3);
      if (nGroups < 2 || nGroups > MAX_GROUPS) throw new Error('bunzip: bad group count');
      const nSelectors = br.read(15);
      if (!nSelectors) throw new Error('bunzip: no selectors');
      for (let i = 0; i < nSelectors; i++) {
        let j = 0;
        while (br.bit()) if (++j >= nGroups) throw new Error('bunzip: bad selector');
        if (i < MAX_SELECTORS) selectorsMtf[i] = j;
      }
      // undo MTF on selectors
      const pos = [0, 1, 2, 3, 4, 5];
      for (let i = 0; i < Math.min(nSelectors, MAX_SELECTORS); i++) {
        let v = selectorsMtf[i];
        const tmp = pos[v];
        while (v > 0) {
          pos[v] = pos[v - 1];
          v--;
        }
        pos[0] = tmp;
        selectors[i] = tmp;
      }
      // coding tables
      const tables: Table[] = [];
      for (let g = 0; g < nGroups; g++) {
        let curr = br.read(5);
        for (let s = 0; s < alphaSize; s++) {
          for (;;) {
            if (curr < 1 || curr > 20) throw new Error('bunzip: bad code length');
            if (!br.bit()) break;
            curr += br.bit() ? -1 : 1;
          }
          lens[s] = curr;
        }
        tables.push(makeTable(lens, alphaSize));
      }

      // MTF/RLE2 decode of the symbol stream
      for (let i = 0; i < 256; i++) mtf[i] = i;
      byteCount.fill(0);
      const EOB = nInUse + 1;
      let groupIdx = 0;
      let groupLeft = 0;
      let table = tables[0];
      let count = 0;
      let runLen = 0;
      let runBit = 1;
      for (;;) {
        if (groupLeft === 0) {
          if (groupIdx >= nSelectors) throw new Error('bunzip: selector overflow');
          table = tables[selectors[groupIdx++]];
          groupLeft = 50;
        }
        groupLeft--;
        // decode one symbol
        if (br.count < 24) br.fill();
        let sym: number;
        const peek = (br.bits >>> (br.count - LOOKUP_BITS)) & ((1 << LOOKUP_BITS) - 1);
        const e = table.lookup[peek];
        if (e >= 0) {
          br.count -= e & 31;
          sym = e >>> 5;
        } else {
          let len = LOOKUP_BITS + 1;
          let code = (br.bits >>> (br.count - len)) & ((1 << len) - 1);
          while (len <= table.maxLen && code > table.limit[len]) {
            len++;
            code = (br.bits >>> (br.count - len)) & ((1 << len) - 1);
          }
          if (len > table.maxLen) throw new Error('bunzip: bad huffman code');
          br.count -= len;
          sym = table.perm[code + table.base[len]];
        }

        if (sym <= 1) {
          // RUNA / RUNB: bijective base-2 run length
          runLen += (sym + 1) * runBit;
          runBit <<= 1;
          continue;
        }
        if (runLen) {
          const b = seqToUnseq[mtf[0]];
          if (count + runLen > blockMax) throw new Error('bunzip: run overflow');
          byteCount[b] += runLen;
          tt.fill(b, count, count + runLen);
          count += runLen;
          runLen = 0;
          runBit = 1;
        }
        if (sym === EOB) break;
        // MTF index sym-1
        let k = sym - 1;
        const v = mtf[k];
        if (k < 16) {
          while (k > 0) {
            mtf[k] = mtf[k - 1];
            k--;
          }
        } else mtf.copyWithin(1, 0, k);
        mtf[0] = v;
        const b = seqToUnseq[v];
        if (count >= blockMax) throw new Error('bunzip: block overflow');
        byteCount[b]++;
        tt[count++] = b;
      }
      if (origPtr >= count) throw new Error('bunzip: bad origPtr');

      // inverse BWT: tt[i] low byte = symbol, high 24 bits = next index
      let sum = 0;
      const cftab = new Int32Array(256);
      for (let i = 0; i < 256; i++) {
        cftab[i] = sum;
        sum += byteCount[i];
      }
      for (let i = 0; i < count; i++) {
        const b = tt[i] & 0xff;
        tt[cftab[b]++] |= i << 8;
      }

      // walk the chain, undoing the initial RLE1 (4 equal bytes + count)
      ensure(count * 2);
      let p = tt[origPtr] >>> 8;
      let last = -1;
      let run = 0;
      for (let n = 0; n < count; n++) {
        const t = tt[p];
        const b = t & 0xff;
        p = t >>> 8;
        if (run === 4) {
          if (b) {
            ensure(b);
            out.fill(last, outLen, outLen + b);
            outLen += b;
          }
          run = 0;
          last = -1;
          continue;
        }
        if (b === last) run++;
        else {
          run = 1;
          last = b;
        }
        if (outLen >= out.length) ensure(1 << 16);
        out[outLen++] = b;
      }
    }
  }
  return out.subarray(0, outLen);
}
