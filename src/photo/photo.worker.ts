// One of Google's Photorealistic 3D Tiles (a binary glTF) → what the graphics card takes:
// places as metres on the flat map from the tile's own corner, heights above the ellipsoid,
// smoothed facings, and its photograph.

export interface PhotoRequest {
  id: number;
  url: string;
}
export interface PhotoPart {
  /** x east, y south (mercator metres from `origin`), z height (m) */
  pos: Float32Array<ArrayBuffer>;
  nrm: Int8Array<ArrayBuffer>;
  uv: Float32Array<ArrayBuffer>;
  idx: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;
  image: ImageBitmap | null;
}
export interface PhotoResult {
  id: number;
  /** HTTP status, or 0 */
  status: number;
  error?: string;
  parts?: PhotoPart[];
  /** mercator 0…1 */
  origin?: [number, number];
  /** x0, y0, x1, y1 in the parts' metres, lowest and highest */
  bounds?: [number, number, number, number, number, number];
  /** how much of it lies level at each height: a metre, m² */
  level?: [number, number][];
  /** the height of what's on top, GRID × GRID over the bounds (NaN: nothing there) */
  tops?: Float32Array;
  credit?: string;
}

export const GRID = 48;
const AROUND = 2 * Math.PI * 6371008.8; // (metres round the flat map, as the layers' own)
const A = 6378137, E2 = 0.00669437999014, B = A * Math.sqrt(1 - E2), EP2 = E2 / (1 - E2);

type Mat = number[];
const mul = (a: Mat, b: Mat): Mat => {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
};
const ONE: Mat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** glTF's up is y, the Earth's frame's is z */
const UP: Mat = [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1];

interface Gltf {
  asset?: { copyright?: string };
  extensionsRequired?: string[];
  scene?: number;
  scenes?: { nodes?: number[] }[];
  nodes?: { matrix?: Mat; translation?: number[]; rotation?: number[]; scale?: number[]; mesh?: number; children?: number[] }[];
  meshes?: { primitives: { attributes: Record<string, number>; indices?: number; material?: number; mode?: number }[] }[];
  accessors?: { bufferView?: number; byteOffset?: number; componentType: number; count: number }[];
  bufferViews?: { byteOffset?: number; byteLength: number; byteStride?: number }[];
  materials?: { pbrMetallicRoughness?: { baseColorTexture?: { index: number } } }[];
  textures?: { source?: number }[];
  images?: { bufferView?: number; mimeType?: string }[];
}

function local(n: NonNullable<Gltf['nodes']>[number]): Mat {
  if (n.matrix) return n.matrix;
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1], [a, b, c] = n.scale ?? [1, 1, 1], t = n.translation ?? [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * a, 2 * (x * y + z * w) * a, 2 * (x * z - y * w) * a, 0,
    2 * (x * y - z * w) * b, (1 - 2 * (x * x + z * z)) * b, 2 * (y * z + x * w) * b, 0,
    2 * (x * z + y * w) * c, 2 * (y * z - x * w) * c, (1 - 2 * (x * x + y * y)) * c, 0,
    t[0], t[1], t[2], 1,
  ];
}

async function build(id: number, buf: ArrayBuffer): Promise<PhotoResult> {
  const head = new DataView(buf);
  if (head.getUint32(0, true) !== 0x46546c67) throw new Error('not a glTF');
  const jl = head.getUint32(12, true);
  const g = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jl))) as Gltf;
  const odd = g.extensionsRequired?.filter((e) => e !== 'KHR_materials_unlit');
  if (odd?.length) throw new Error(`needs ${odd.join()}`);
  const bin = 28 + jl;
  const view = (i: number) => g.bufferViews![i];
  /** an accessor's numbers, n to a point */
  const read = (i: number, n: number): Float32Array | Uint32Array | Uint16Array | Uint8Array => {
    const a = g.accessors![i], v = view(a.bufferView!);
    const T = { 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array }[a.componentType];
    if (!T) throw new Error(`component ${a.componentType}`);
    const size = T.BYTES_PER_ELEMENT * n, step = v.byteStride || size, at = bin + (v.byteOffset ?? 0) + (a.byteOffset ?? 0);
    if (step === size) return new T(buf.slice(at, at + a.count * size));
    const out = new Uint8Array(a.count * size), src = new Uint8Array(buf);
    for (let k = 0; k < a.count; k++) out.set(src.subarray(at + k * step, at + k * step + size), k * size);
    return new T(out.buffer);
  };

  let origin: [number, number] | null = null;
  const parts: PhotoPart[] = [];
  const bounds: [number, number, number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity, Infinity, -Infinity];
  const level = new Map<number, number>();

  const mesh = async (m: Mat, prim: NonNullable<Gltf['meshes']>[number]['primitives'][number]) => {
    if ((prim.mode ?? 4) !== 4) return;
    const p = read(prim.attributes.POSITION, 3), n = p.length / 3;
    const pos = new Float32Array(n * 3);
    let k = 1;
    for (let i = 0; i < n; i++) {
      const a = p[i * 3], b = p[i * 3 + 1], c = p[i * 3 + 2];
      const x = m[0] * a + m[4] * b + m[8] * c + m[12], y = m[1] * a + m[5] * b + m[9] * c + m[13], z = m[2] * a + m[6] * b + m[10] * c + m[14];
      // the Earth's frame → longitude, latitude, height (Bowring)
      const r = Math.hypot(x, y), th = Math.atan2(z * A, r * B), st = Math.sin(th), ct = Math.cos(th);
      const la = Math.atan2(z + EP2 * B * st ** 3, r - E2 * A * ct ** 3), s = Math.sin(la), co = Math.cos(la);
      const N = A / Math.sqrt(1 - E2 * s * s), h = co > 0.1 ? r / co - N : z / s - N * (1 - E2);
      const mx = Math.atan2(y, x) / (2 * Math.PI) + 0.5, my = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
      if (!origin) origin = [mx, my];
      if (!i) k = co;
      const e = (mx - origin[0]) * AROUND, f = (my - origin[1]) * AROUND;
      pos[i * 3] = e; pos[i * 3 + 1] = f; pos[i * 3 + 2] = h;
      if (e < bounds[0]) bounds[0] = e;
      if (f < bounds[1]) bounds[1] = f;
      if (e > bounds[2]) bounds[2] = e;
      if (f > bounds[3]) bounds[3] = f;
      if (h < bounds[4]) bounds[4] = h;
      if (h > bounds[5]) bounds[5] = h;
    }
    const given = prim.indices === undefined ? Uint32Array.from({ length: n }, (_, i) => i) : read(prim.indices, 1);
    // (the smallest ones count in bytes)
    const idx = given instanceof Uint8Array ? Uint16Array.from(given) : (given as Uint16Array | Uint32Array);

    // facings: each corner's, over all the triangles that meet at that place (the mesh is
    // split where its photograph is, which mustn't show in the light)
    const same = new Map<string, number>(), first = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      const key = `${Math.round(pos[i * 3] * 50)},${Math.round(pos[i * 3 + 1] * 50)},${Math.round(pos[i * 3 + 2] * 50)}`;
      let j = same.get(key);
      if (j === undefined) same.set(key, (j = i));
      first[i] = j;
    }
    // (each tile's edge has a skirt hanging from it, against gaps: half its triangles. It takes
    // its light from the edge above, or every tile would show its outline.) A skirt is steep,
    // and its lower end is where the mesh stops: an edge with one triangle.
    const steep = (t: number) => {
      const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
      const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2], vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
      const nz = ux * vy - uy * vx;
      return Math.abs(nz) < 0.2 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, nz);
    };
    const sides = new Map<number, number>();
    const side = (i: number, j: number) => (i < j ? i * n + j : j * n + i);
    for (let t = 0; t + 2 < idx.length; t += 3)
      for (let e = 0; e < 3; e++) {
        const i = first[idx[t + e]], j = first[idx[t + ((e + 1) % 3)]];
        if (i !== j) sides.set(side(i, j), (sides.get(side(i, j)) ?? 0) + 1);
      }
    const low = new Uint8Array(n), hangs = new Uint32Array(n);
    for (let t = 0; t + 2 < idx.length; t += 3)
      for (let e = 0; e < 3; e++) {
        const i = first[idx[t + e]], j = first[idx[t + ((e + 1) % 3)]];
        if (i !== j && sides.get(side(i, j)) === 1 && steep(t)) low[i] = low[j] = 1;
      }
    const sum = new Float32Array(n * 3);
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const at = [first[idx[t]], first[idx[t + 1]], first[idx[t + 2]]];
      if ((low[at[0]] || low[at[1]] || low[at[2]]) && steep(t)) {
        for (const i of at) if (low[i])
          for (const j of at) if (!low[j]) {
            const off = (q: number) => Math.hypot(pos[q * 3] - pos[i * 3], pos[q * 3 + 1] - pos[i * 3 + 1]);
            if (!hangs[i] || off(j) < off(hangs[i] - 1)) hangs[i] = j + 1;
          }
        continue;
      }
      const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
      // (east, north, up)
      const ux = (pos[b] - pos[a]) * k, uy = -(pos[b + 1] - pos[a + 1]) * k, uz = pos[b + 2] - pos[a + 2];
      const vx = (pos[c] - pos[a]) * k, vy = -(pos[c + 1] - pos[a + 1]) * k, vz = pos[c + 2] - pos[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      if (nz > 0.95 * Math.hypot(nx, ny, nz)) {
        const m = Math.round((pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3);
        level.set(m, (level.get(m) ?? 0) + nz / 2);
      }
      for (const i of [idx[t], idx[t + 1], idx[t + 2]]) {
        const q = first[i] * 3;
        sum[q] += nx; sum[q + 1] += ny; sum[q + 2] += nz;
      }
    }
    const nrm = new Int8Array(n * 4);
    for (let i = 0; i < n; i++) {
      const f = first[i], q = (hangs[f] ? hangs[f] - 1 : f) * 3, l = Math.hypot(sum[q], sum[q + 1], sum[q + 2]) || 1;
      nrm[i * 4] = (sum[q] / l) * 127;
      nrm[i * 4 + 1] = (sum[q + 1] / l) * 127;
      nrm[i * 4 + 2] = l === 1 && !sum[q + 2] ? 127 : (sum[q + 2] / l) * 127;
    }

    const src = g.textures?.[g.materials?.[prim.material ?? -1]?.pbrMetallicRoughness?.baseColorTexture?.index ?? -1]?.source;
    const im = src === undefined ? undefined : g.images?.[src];
    let image: ImageBitmap | null = null;
    if (im?.bufferView !== undefined) {
      const v = view(im.bufferView);
      image = await createImageBitmap(new Blob([new Uint8Array(buf, bin + (v.byteOffset ?? 0), v.byteLength)], { type: im.mimeType }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    }
    const uvAt = prim.attributes.TEXCOORD_0;
    parts.push({ pos, nrm, uv: uvAt === undefined ? new Float32Array(n * 2) : (read(uvAt, 2) as Float32Array<ArrayBuffer>), idx: idx as PhotoPart['idx'], image });
  };
  const visit = async (i: number, m: Mat) => {
    const n = g.nodes![i], at = mul(m, local(n));
    if (n.mesh !== undefined) for (const p of g.meshes![n.mesh].primitives) await mesh(at, p);
    for (const c of n.children ?? []) await visit(c, at);
  };
  for (const i of g.scenes?.[g.scene ?? 0]?.nodes ?? []) await visit(i, mul(UP, ONE));
  const tops = new Float32Array(GRID * GRID).fill(NaN), sx = GRID / (bounds[2] - bounds[0] || 1), sy = GRID / (bounds[3] - bounds[1] || 1);
  for (const { pos, idx } of parts)
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const [ax, ay, az, bx, by, bz, cx, cy, cz] = [idx[t], idx[t + 1], idx[t + 2]].flatMap((i) => [(pos[i * 3] - bounds[0]) * sx - 0.5, (pos[i * 3 + 1] - bounds[1]) * sy - 0.5, pos[i * 3 + 2]]);
      const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (Math.abs(area) < 1e-9) continue;
      const x1 = Math.min(GRID - 1, Math.floor(Math.max(ax, bx, cx))), y1 = Math.min(GRID - 1, Math.floor(Math.max(ay, by, cy)));
      for (let y = Math.max(0, Math.ceil(Math.min(ay, by, cy))); y <= y1; y++)
        for (let x = Math.max(0, Math.ceil(Math.min(ax, bx, cx))); x <= x1; x++) {
          const u = ((x - ax) * (cy - ay) - (y - ay) * (cx - ax)) / area, v = ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / area;
          if (u < 0 || v < 0 || u + v > 1) continue;
          const h = az + u * (bz - az) + v * (cz - az), k = y * GRID + x;
          if (!(tops[k] >= h)) tops[k] = h;
        }
    }
  return { id, status: 200, parts, origin: origin ?? [0, 0], bounds, level: [...level], tops, credit: g.asset?.copyright };
}

self.onmessage = async (e: MessageEvent<PhotoRequest>) => {
  const { id, url } = e.data;
  let status = 0;
  try {
    const r = await fetch(url);
    status = r.status;
    if (!r.ok) throw new Error(`HTTP ${status}`);
    const out = await build(id, await r.arrayBuffer());
    const give: Transferable[] = [out.tops!.buffer];
    for (const p of out.parts!) {
      give.push(p.pos.buffer, p.nrm.buffer, p.uv.buffer, p.idx.buffer);
      if (p.image) give.push(p.image);
    }
    (self as unknown as Worker).postMessage(out, give);
  } catch (err) {
    // (never the address: it has the key in it)
    (self as unknown as Worker).postMessage({ id, status, error: err instanceof Error ? err.message : 'failed' } satisfies PhotoResult);
  }
};
