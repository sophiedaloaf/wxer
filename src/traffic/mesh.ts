// Procedural low-poly meshes for the traffic layer, built at real dimensions (metres).
//
// Model frame: x to the right (starboard), y forward, z up; the origin is the centre of
// the vehicle (aircraft: the fuselage axis at mid-length; rail vehicles: top of rail
// under the middle of the car). Vertices carry a material id; the colours come per
// instance (a livery), so one mesh serves every airline or railroad.

/** material ids (see the traffic shader) */
export const M = {
  BODY: 0, // instance colour 0: fuselage / carbody
  BELLY: 1, // instance colour 1: belly, stripe band
  TAIL: 2, // instance colour 2: tail fin, accent
  ENGINE: 3, // nacelles (grey metal)
  WING: 4, // wings, roofs (light grey)
  DARK: 5, // windows, tyres, bogies
  ROTOR: 6, // rotor blur
  BALLAST: 7,
  TIE: 8,
  RAIL: 9, // rail heads (polished steel)
  RUST: 10, // rail web and foot
  EMBANK: 11, // the embankment under the ballast
  /** propeller blades and spinner, spinning about hub k of the mesh (12 + k, k < 4) */
  PROP: 12,
  PROPBLUR: 16, // the faint disc of the spinning blades
  FRAME: 17, // bogies, underframes: grimy dark paint
  WHEEL: 18, // wheels: worn steel
  LAMP: 19, // headlights, lit
  RED: 20, // marker lamps, lit
} as const;

export interface Mesh {
  /** interleaved x y z nx ny nz mat, non-indexed triangles */
  data: Float32Array;
  count: number;
  /** extent in the model frame */
  min: [number, number, number];
  max: [number, number, number];
  /** propeller hubs (model frame): PROP + k vertices spin about hub k, around y */
  hubs?: [number, number, number][];
  /** texture coordinates, 2 per vertex (below 0: none), for a painted skin */
  uv?: Float32Array;
}

type V3 = [number, number, number];

export class MeshBuilder {
  private v: number[] = [];

  tri(a: V3, b: V3, c: V3, m: number, n?: V3, outward?: V3) {
    let nn = n ?? normal(a, b, c);
    if (outward) {
      const cx = (a[0] + b[0] + c[0]) / 3 - outward[0], cy = (a[1] + b[1] + c[1]) / 3 - outward[1], cz = (a[2] + b[2] + c[2]) / 3 - outward[2];
      if (nn[0] * cx + nn[1] * cy + nn[2] * cz < 0) {
        nn = [-nn[0], -nn[1], -nn[2]];
        [b, c] = [c, b];
      }
    }
    for (const p of [a, b, c]) this.v.push(p[0], p[1], p[2], nn[0], nn[1], nn[2], m);
  }

  /** a smooth-shaded triangle (per-vertex normals) */
  triN(a: V3, b: V3, c: V3, na: V3, nb: V3, nc: V3, m: number) {
    // wind it the way the normals face
    const f = normal(a, b, c);
    const s = f[0] * (na[0] + nb[0] + nc[0]) + f[1] * (na[1] + nb[1] + nc[1]) + f[2] * (na[2] + nb[2] + nc[2]);
    if (s < 0) {
      [b, c] = [c, b];
      [nb, nc] = [nc, nb];
    }
    for (const [p, n] of [[a, na], [b, nb], [c, nc]] as [V3, V3][]) this.v.push(p[0], p[1], p[2], n[0], n[1], n[2], m);
  }

  quad(a: V3, b: V3, c: V3, d: V3, m: number, outward?: V3) {
    this.tri(a, b, c, m, undefined, outward);
    this.tri(a, c, d, m, undefined, outward);
  }

  /** a convex hexahedron from its 8 corners (bottom 4 then top 4, same winding) */
  hexa(c: V3[], m: number | number[]) {
    const mid: V3 = [0, 0, 0];
    for (const p of c) for (let k = 0; k < 3; k++) mid[k] += p[k] / 8;
    const mm = (i: number) => (Array.isArray(m) ? m[i] : m);
    this.quad(c[0], c[1], c[2], c[3], mm(0), mid); // bottom
    this.quad(c[4], c[5], c[6], c[7], mm(1), mid); // top
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      this.quad(c[i], c[j], c[j + 4], c[i + 4], mm(2 + i), mid);
    }
  }

  box(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, m: number) {
    const x0 = cx - sx / 2, x1 = cx + sx / 2, y0 = cy - sy / 2, y1 = cy + sy / 2, z0 = cz - sz / 2, z1 = cz + sz / 2;
    this.hexa(
      [
        [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
        [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
      ],
      m,
    );
  }

  /**
   * A thin lifting surface (wing, stabiliser, fin): the planform's leading and trailing
   * edges at the root and tip, and a thickness at each; `up` is the surface's normal
   * direction (z for wings, x for a fin).
   */
  surface(rootLE: V3, rootTE: V3, tipTE: V3, tipLE: V3, tRoot: number, tTip: number, up: V3, m: number) {
    const off = (p: V3, t: number, s: number): V3 => [p[0] + up[0] * t * s, p[1] + up[1] * t * s, p[2] + up[2] * t * s];
    // airfoil-ish: thickest a third of the way back
    const at = (le: V3, te: V3, f: number): V3 => [le[0] + (te[0] - le[0]) * f, le[1] + (te[1] - le[1]) * f, le[2] + (te[2] - le[2]) * f];
    const rM = at(rootLE, rootTE, 0.33), tM = at(tipLE, tipTE, 0.33);
    const mid: V3 = [(rM[0] + tM[0]) / 2, (rM[1] + tM[1]) / 2, (rM[2] + tM[2]) / 2];
    // top and bottom: LE → max thickness → TE, root to tip
    for (const s of [1, -1]) {
      this.quad(rootLE, off(rM, tRoot / 2, s), off(tM, tTip / 2, s), tipLE, m, mid);
      this.quad(off(rM, tRoot / 2, s), rootTE, tipTE, off(tM, tTip / 2, s), m, mid);
    }
    // the tip and root faces
    this.tri(tipLE, off(tM, tTip / 2, 1), off(tM, tTip / 2, -1), m, undefined, mid);
    this.tri(tipTE, off(tM, tTip / 2, 1), off(tM, tTip / 2, -1), m, undefined, mid);
    this.tri(rootLE, off(rM, tRoot / 2, 1), off(rM, tRoot / 2, -1), m, undefined, mid);
    this.tri(rootTE, off(rM, tRoot / 2, 1), off(rM, tRoot / 2, -1), m, undefined, mid);
  }

  /**
   * A body lofted through stations along y: the closed profile (x, z, in units of the
   * station's half-width / half-height) placed at each station. Smooth or flat shaded;
   * matAt picks each face's material (profile edge i, station gap j).
   */
  loft(
    profile: [number, number][],
    stations: { y: number; sx: number; sz: number; z: number }[],
    matAt: (i: number, j: number, x: number, z: number) => number,
    opts: { smooth?: boolean; capStart?: number; capEnd?: number } = {},
  ) {
    const P = profile.length, S = stations.length;
    const pt = (i: number, j: number): V3 => {
      const s = stations[j], p = profile[i % P];
      return [p[0] * s.sx, s.y, s.z + p[1] * s.sz];
    };
    const axis = (j: number): V3 => [0, stations[j].y, stations[j].z];
    // vertex normals: the profile's own normal (from its neighbours) tilted by the taper
    const vn = (i: number, j: number): V3 => {
      const a = pt(i - 1 + P, j), b = pt(i + 1, j);
      // in-plane outward normal of the profile at i
      let nx = b[2] - a[2], nz = -(b[0] - a[0]);
      const p = pt(i, j), c = axis(j);
      if (nx * (p[0] - c[0]) + nz * (p[2] - c[2]) < 0) (nx = -nx), (nz = -nz);
      // the taper: how fast the section grows along y
      const j0 = Math.max(0, j - 1), j1 = Math.min(S - 1, j + 1);
      const q0 = pt(i, j0), q1 = pt(i, j1);
      const dy = q1[1] - q0[1] || 1e-6;
      const dr = ((q1[0] - q0[0]) * nx + (q1[2] - q0[2]) * nz) / Math.hypot(nx, nz);
      const l = Math.hypot(nx, nz) || 1;
      const ny = -dr / dy;
      const L = Math.hypot(nx / l, ny, nz / l) || 1;
      return [nx / l / L, ny / L, nz / l / L];
    };
    for (let j = 0; j < S - 1; j++)
      for (let i = 0; i < P; i++) {
        const a = pt(i, j), b = pt(i + 1, j), c = pt(i + 1, j + 1), d = pt(i, j + 1);
        const pm = profile[i], pn = profile[(i + 1) % P];
        const m = matAt(i, j, (pm[0] + pn[0]) / 2, (pm[1] + pn[1]) / 2);
        if (opts.smooth) {
          const na = vn(i, j), nb = vn(i + 1, j), nc = vn(i + 1, j + 1), nd = vn(i, j + 1);
          this.triN(a, b, c, na, nb, nc, m);
          this.triN(a, c, d, na, nc, nd, m);
        } else {
          const mid: V3 = [0, (a[1] + c[1]) / 2, (stations[j].z + stations[j + 1].z) / 2];
          this.quad(a, b, c, d, m, mid);
        }
      }
    const cap = (j: number, m: number, dir: number) => {
      const c = axis(j);
      const n: V3 = [0, dir, 0];
      for (let i = 0; i < P; i++) {
        const a = pt(i, j), b = pt(i + 1, j);
        this.tri(c, a, b, m, n, [c[0], c[1] - dir, c[2]]);
      }
    };
    if (opts.capStart !== undefined) cap(0, opts.capStart, -1);
    if (opts.capEnd !== undefined) cap(S - 1, opts.capEnd, 1);
  }

  /** a disc (rotor, propeller blur) in the plane normal to `axis` */
  disc(c: V3, r: number, t: number, axis: 'x' | 'y' | 'z', m: number) {
    const N = 20;
    const k = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
    const u = (k + 1) % 3, w = (k + 2) % 3;
    for (let i = 0; i < N; i++) {
      const a0 = (i / N) * Math.PI * 2, a1 = ((i + 1) / N) * Math.PI * 2;
      for (const s of [1, -1]) {
        const at = (a: number | null): V3 => {
          const p: V3 = [c[0], c[1], c[2]];
          p[k] += (s * t) / 2;
          if (a !== null) {
            p[u] += Math.cos(a) * r;
            p[w] += Math.sin(a) * r;
          }
          return p;
        };
        const n: V3 = [0, 0, 0];
        n[k] = s;
        this.tri(at(null), at(a0), at(a1), m, n, [c[0] - n[0], c[1] - n[1], c[2] - n[2]]);
      }
    }
  }

  /** a closed cylinder: length t along the axis */
  cylinder(c: V3, r: number, t: number, axis: 'x' | 'y' | 'z', m: number, N = 16) {
    const k = axis === 'x' ? 0 : axis === 'y' ? 1 : 2, u = (k + 1) % 3, w = (k + 2) % 3;
    const at = (a: number, s: number, rr: number): V3 => {
      const p: V3 = [c[0], c[1], c[2]];
      p[k] += (s * t) / 2;
      p[u] += Math.cos(a) * rr;
      p[w] += Math.sin(a) * rr;
      return p;
    };
    const dir = (a: number): V3 => {
      const n: V3 = [0, 0, 0];
      n[u] = Math.cos(a);
      n[w] = Math.sin(a);
      return n;
    };
    for (let i = 0; i < N; i++) {
      const a0 = (i / N) * Math.PI * 2, a1 = ((i + 1) / N) * Math.PI * 2, n0 = dir(a0), n1 = dir(a1);
      this.triN(at(a0, -1, r), at(a1, -1, r), at(a1, 1, r), n0, n1, n1, m);
      this.triN(at(a0, -1, r), at(a1, 1, r), at(a0, 1, r), n0, n1, n0, m);
      for (const s of [1, -1]) {
        const n: V3 = [0, 0, 0];
        n[k] = s;
        this.triN(at(0, s, 0), at(a0, s, r), at(a1, s, r), n, n, n, m);
      }
    }
  }

  /** a bar from a to b, r thick each way */
  prism(a: V3, b: V3, r: number, m: number) {
    const d: V3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], l = Math.hypot(d[0], d[1], d[2]) || 1;
    const h: V3 = Math.abs(d[2]) / l < 0.9 ? [0, 0, 1] : [1, 0, 0];
    let u: V3 = [d[1] * h[2] - d[2] * h[1], d[2] * h[0] - d[0] * h[2], d[0] * h[1] - d[1] * h[0]];
    const lu = Math.hypot(u[0], u[1], u[2]);
    u = [(u[0] / lu) * r, (u[1] / lu) * r, (u[2] / lu) * r];
    const w: V3 = [(d[1] * u[2] - d[2] * u[1]) / l, (d[2] * u[0] - d[0] * u[2]) / l, (d[0] * u[1] - d[1] * u[0]) / l];
    const at = (p: V3, i: number, j: number): V3 => [p[0] + u[0] * i + w[0] * j, p[1] + u[1] * i + w[1] * j, p[2] + u[2] * i + w[2] * j];
    this.hexa([at(a, -1, -1), at(a, 1, -1), at(a, 1, 1), at(a, -1, 1), at(b, -1, -1), at(b, 1, -1), at(b, 1, 1), at(b, -1, 1)], m);
  }

  build(): Mesh {
    const data = new Float32Array(this.v);
    const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < data.length; i += 7)
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], data[i + k]);
        max[k] = Math.max(max[k], data[i + k]);
      }
    return { data, count: data.length / 7, min, max };
  }
}

function normal(a: V3, b: V3, c: V3): V3 {
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  const n: V3 = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
  const l = Math.hypot(n[0], n[1], n[2]) || 1;
  return [n[0] / l, n[1] / l, n[2] / l];
}

/** a circle profile of n points (unit radius), starting at the top */
export function circle(n: number): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push([Math.sin(a), Math.cos(a)]);
  }
  return out;
}

/** a superellipse profile (boxy for e > 2): rail carbodies */
export function superellipse(n: number, e: number): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const s = Math.sin(a), c = Math.cos(a);
    out.push([Math.sign(s) * Math.abs(s) ** (2 / e), Math.sign(c) * Math.abs(c) ** (2 / e)]);
  }
  return out;
}
