// Motion estimation helpers shared by the 2D nowcast and the 3D volume interpolation.
//
// Block matching (sum of squared differences with sub-pixel parabolic refinement)
// between two gridded reflectivity fields, then a smooth dense field from the
// sparse vectors.

export function downsample(src: Float32Array, n: number, factor: number): Float32Array {
  const m = n / factor;
  const out = new Float32Array(m * m);
  for (let j = 0; j < m; j++)
    for (let i = 0; i < m; i++) {
      let s = 0;
      for (let b = 0; b < factor; b++) for (let a = 0; a < factor; a++) s += src[(j * factor + b) * n + i * factor + a];
      out[j * m + i] = s / (factor * factor);
    }
  return out;
}

export function boxBlur(src: Float32Array, n: number, radius: number): Float32Array {
  if (radius < 1) return src;
  const tmp = new Float32Array(n * n);
  const out = new Float32Array(n * n);
  const w = 2 * radius + 1;
  for (let j = 0; j < n; j++) {
    let acc = 0;
    for (let i = -radius; i <= radius; i++) acc += src[j * n + Math.min(n - 1, Math.max(0, i))];
    for (let i = 0; i < n; i++) {
      tmp[j * n + i] = acc / w;
      const add = src[j * n + Math.min(n - 1, i + radius + 1)];
      const sub = src[j * n + Math.max(0, i - radius)];
      acc += add - sub;
    }
  }
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let j = -radius; j <= radius; j++) acc += tmp[Math.min(n - 1, Math.max(0, j)) * n + i];
    for (let j = 0; j < n; j++) {
      out[j * n + i] = acc / w;
      const add = tmp[Math.min(n - 1, j + radius + 1) * n + i];
      const sub = tmp[Math.max(0, j - radius) * n + i];
      acc += add - sub;
    }
  }
  return out;
}

export interface Vec {
  x: number; // grid coords (coarse)
  y: number;
  u: number; // cells per scan interval (coarse grid)
  v: number;
  w: number;
}

/** Block matching between a (earlier) and b (later) on an m x m grid. */
export function blockMatch(a: Float32Array, b: Float32Array, m: number, block: number, step: number, search: number): Vec[] {
  const vecs: Vec[] = [];
  const half = block >> 1;
  for (let cy = half + search; cy < m - half - search; cy += step) {
    for (let cx = half + search; cx < m - half - search; cx += step) {
      // Echo content in the block of the later frame
      let energy = 0;
      let count = 0;
      for (let y = cy - half; y < cy + half; y++)
        for (let x = cx - half; x < cx + half; x++) {
          const v = b[y * m + x];
          if (v > 8) {
            energy += v;
            count++;
          }
        }
      if (count < block * block * 0.1) continue;
      let best = Infinity;
      let bu = 0;
      let bv = 0;
      const ssd = new Float32Array((2 * search + 1) * (2 * search + 1));
      for (let dv = -search; dv <= search; dv++) {
        for (let du = -search; du <= search; du++) {
          // later(x) ~ earlier(x - d)
          let s = 0;
          for (let y = cy - half; y < cy + half; y++) {
            const ro = y * m;
            const ra = (y - dv) * m;
            for (let x = cx - half; x < cx + half; x++) {
              const d = b[ro + x] - a[ra + x - du];
              s += d * d;
            }
          }
          ssd[(dv + search) * (2 * search + 1) + du + search] = s;
          if (s < best) {
            best = s;
            bu = du;
            bv = dv;
          }
        }
      }
      // Sub-pixel parabolic refinement
      const W = 2 * search + 1;
      const at = (du: number, dv: number) => ssd[(dv + search) * W + du + search];
      let fu = bu;
      let fv = bv;
      if (Math.abs(bu) < search) {
        const l = at(bu - 1, bv), c = at(bu, bv), r = at(bu + 1, bv);
        const den = l - 2 * c + r;
        if (den > 0) fu += (0.5 * (l - r)) / den;
      }
      if (Math.abs(bv) < search) {
        const l = at(bu, bv - 1), c = at(bu, bv), r = at(bu, bv + 1);
        const den = l - 2 * c + r;
        if (den > 0) fv += (0.5 * (l - r)) / den;
      }
      // Reject matches at the edge of the search window (aliasing / no match)
      if (Math.abs(bu) === search || Math.abs(bv) === search) continue;
      vecs.push({ x: cx, y: cy, u: fu, v: fv, w: energy });
    }
  }
  return vecs;
}

export function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1];
}

/** Dense motion field (fine-grid cells per minute) from sparse vectors. */
export function denseField(vecs: { x: number; y: number; u: number; v: number; w: number }[], n: number, coarse: number, reach = n / coarse / 6) {
  const U = new Float32Array(n * n);
  const V = new Float32Array(n * n);
  const mu = median(vecs.map((v) => v.u));
  const mv = median(vecs.map((v) => v.v));
  const m = n / coarse;
  const cu = new Float32Array(m * m);
  const cv = new Float32Array(m * m);
  const L = reach; // influence length (coarse cells)
  for (let j = 0; j < m; j++)
    for (let i = 0; i < m; i++) {
      // Gaussian-weighted average plus a weak prior toward the domain median
      let su = mu * 0.3;
      let sv = mv * 0.3;
      let sw = 0.3;
      for (const p of vecs) {
        const d2 = ((p.x - i) ** 2 + (p.y - j) ** 2) / (L * L);
        if (d2 > 9) continue;
        const w = p.w * Math.exp(-d2);
        su += w * p.u;
        sv += w * p.v;
        sw += w;
      }
      cu[j * m + i] = su / sw;
      cv[j * m + i] = sv / sw;
    }
  // bilinear upsample
  for (let j = 0; j < n; j++) {
    const fy = Math.min(m - 1.001, Math.max(0, (j + 0.5) / coarse - 0.5));
    const y0 = Math.floor(fy);
    const ty = fy - y0;
    for (let i = 0; i < n; i++) {
      const fx = Math.min(m - 1.001, Math.max(0, (i + 0.5) / coarse - 0.5));
      const x0 = Math.floor(fx);
      const tx = fx - x0;
      const k = y0 * m + x0;
      U[j * n + i] = (cu[k] * (1 - tx) + cu[k + 1] * tx) * (1 - ty) + (cu[k + m] * (1 - tx) + cu[k + m + 1] * tx) * ty;
      V[j * n + i] = (cv[k] * (1 - tx) + cv[k + 1] * tx) * (1 - ty) + (cv[k + m] * (1 - tx) + cv[k + m + 1] * tx) * ty;
    }
  }
  return { U, V, cu, cv, m };
}

export function bilinear(f: Float32Array, n: number, x: number, y: number, fill: number): number {
  if (x < 0 || y < 0 || x > n - 1 || y > n - 1) return fill;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(n - 1, x0 + 1);
  const y1 = Math.min(n - 1, y0 + 1);
  const tx = x - x0;
  const ty = y - y0;
  return (f[y0 * n + x0] * (1 - tx) + f[y0 * n + x1] * tx) * (1 - ty) + (f[y1 * n + x0] * (1 - tx) + f[y1 * n + x1] * tx) * ty;
}

