// Vertical cross-section through a Level II volume along a great-circle line.
import { sampleVolume, tiltLookup, type Volume } from '../level2/parse.ts';
import { displayLut, type FieldDef } from '../level2/style.ts';

const DEG = Math.PI / 180;
const RE = 6371;

function inverse(lat1: number, lon1: number, lat2: number, lon2: number): [km: number, azDeg: number] {
  const p1 = lat1 * DEG;
  const p2 = lat2 * DEG;
  const dl = (lon2 - lon1) * DEG;
  const a = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  const s = 2 * RE * Math.asin(Math.min(1, Math.sqrt(a)));
  const az = Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl)) / DEG;
  return [s, (az + 360) % 360];
}

export interface SectionResult {
  lengthKm: number;
  topKm: number;
  cols: number;
  rows: number;
  codes: Uint8Array;
}

export function computeSection(vol: Volume, field: FieldDef, a: [number, number], b: [number, number], cols = 640, rows = 200, topKm = 16): SectionResult {
  const lk = tiltLookup(vol.tilts);
  const codes = new Uint8Array(cols * rows);
  const [len] = inverse(a[1], a[0], b[1], b[0]);
  for (let i = 0; i < cols; i++) {
    const f = (i + 0.5) / cols;
    // linear interpolation in lon/lat is plenty for section lengths of a few hundred km
    const lon = a[0] + (b[0] - a[0]) * f;
    const lat = a[1] + (b[1] - a[1]) * f;
    const [s, az] = inverse(vol.lat, vol.lon, lat, lon);
    for (let j = 0; j < rows; j++) {
      const z = ((rows - 1 - j + 0.5) / rows) * topKm;
      codes[j * cols + i] = sampleVolume(vol, field.moment, lk, az, s, z);
    }
  }
  return { lengthKm: len, topKm, cols, rows, codes };
}

export function drawSection(canvas: HTMLCanvasElement, sec: SectionResult, field: FieldDef, dbz?: [number, number]) {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth;
  const H = canvas.clientHeight;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const padL = 34;
  const padB = 20;
  const pw = W - padL - 8;
  const ph = H - padB - 6;

  const lut = displayLut(field, dbz);
  const img = new ImageData(sec.cols, sec.rows);
  for (let k = 0; k < sec.codes.length; k++) {
    const c = sec.codes[k];
    if (c < 1) continue;
    img.data.set(lut.subarray(c * 4, c * 4 + 4), k * 4);
  }
  const off = new OffscreenCanvas(sec.cols, sec.rows);
  off.getContext('2d')!.putImageData(img, 0, 0);

  // grid
  ctx.fillStyle = 'rgba(255,255,255,0.025)';
  ctx.fillRect(padL, 6, pw, ph);
  ctx.strokeStyle = 'rgba(255,255,255,0.07)';
  ctx.fillStyle = '#8a8a90';
  ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.lineWidth = 1;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let z = 0; z <= sec.topKm; z += 2) {
    const y = 6 + ph - (z / sec.topKm) * ph;
    ctx.beginPath();
    ctx.moveTo(padL, Math.round(y) + 0.5);
    ctx.lineTo(padL + pw, Math.round(y) + 0.5);
    ctx.stroke();
    ctx.fillText(`${z}`, padL - 6, y);
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const stepKm = sec.lengthKm > 250 ? 50 : sec.lengthKm > 100 ? 25 : 10;
  for (let d = 0; d <= sec.lengthKm; d += stepKm) {
    const x = padL + (d / sec.lengthKm) * pw;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, 6);
    ctx.lineTo(Math.round(x) + 0.5, 6 + ph);
    ctx.stroke();
    ctx.fillText(`${d}`, x, 6 + ph + 5);
  }
  ctx.textAlign = 'left';
  ctx.fillText('km', padL + pw - 14, 6 + ph + 5);
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, padL, 6, pw, ph);
  ctx.restore();
  return { padL, padT: 6, pw, ph };
}
