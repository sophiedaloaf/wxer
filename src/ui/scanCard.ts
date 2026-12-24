// The card at the top right: the scan on screen as a small radar scope. The picture is the
// scan's own data, the beam is the map's, the ring is the timeline (one mark per frame),
// and underneath are the tilts the radar steps through and how old the latest scan is.

import type { RadarLayer } from '../render/RadarLayer';

export interface ScanInfo {
  /** the frame on screen's time (null: nothing to show) */
  time: number | null;
  marks: { kind: 'obs' | 'nowcast' | 'hrrr'; status: string }[];
  index: number;
  /** a radar site's scan (else a national map) */
  site: boolean;
  /** where a national map comes from */
  source: string;
  /** a nowcast: minutes past the latest scan */
  ahead: number | null;
  vcp: number;
  /** the radar's mode: 1 clear air, 2 precipitation */
  mode: number;
  /** the tilt on screen (0: made from all of them) */
  elev: number;
  /** the tilts in a 3D volume, while one is on screen */
  tilts: number[] | null;
  /** live: the latest scan's time and the usual gap between scans (ms) */
  latest: number | null;
  every: number;
}

const LOW = [0.5, 0.9, 1.3, 1.8, 2.4, 3.1, 4, 5.1, 6.4];
const STORM = [...LOW, 8, 10, 12.5, 15.6, 19.5];
/** the tilts of each volume coverage pattern */
const TILTS: Record<number, number[]> = {
  12: STORM,
  112: STORM,
  212: STORM,
  215: [...LOW, 8, 10, 12, 14, 16.7, 19.5],
  121: [0.5, 1.5, 2.4, 3.4, 4.3, 6, 9.9, 14.6, 19.5],
  31: [0.5, 1.5, 2.5, 3.5, 4.5],
  32: [0.5, 1.5, 2.5, 3.5, 4.5],
  35: LOW,
};

const TAU = Math.PI * 2;
/** the scope, CSS px, and the radius of its picture */
const SIZE = 118;
const R = 50;
/** the picture is made at this size and scaled down */
const PIC = 220;
/** how far out it reaches (the radar sees twice as far, but mostly nothing out there) */
const RANGE_KM = 230;

/** for each pixel of the picture: how far out (0 to 1; past 1 is outside) and which way (turns) */
const [FAR, TURN] = (() => {
  const far = new Float32Array(PIC * PIC), turn = new Float32Array(PIC * PIC);
  for (let i = 0; i < far.length; i++) {
    const x = (((i % PIC) + 0.5) / PIC) * 2 - 1, y = 1 - ((Math.floor(i / PIC) + 0.5) / PIC) * 2;
    far[i] = Math.hypot(x, y);
    turn[i] = (Math.atan2(x, y) / TAU + 1) % 1;
  }
  return [far, turn];
})();

const age = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 3600) return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  return s < 86400 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} m` : `${Math.floor(s / 86400)} d`;
};

export class ScanCard {
  /** beam redraws a second */
  fps = 30;
  paused = false;
  private info: ScanInfo | null = null;
  private canvas: HTMLCanvasElement;
  private fan: SVGSVGElement;
  private el: Record<string, HTMLElement> = {};
  /** the last two scans' pictures, newest first (a new scan is painted in over the one before) */
  private pics = [0, 1].map(() => ({ canvas: document.createElement('canvas'), frame: null as unknown, lut: null as unknown }));
  private fanKey = '';
  private raf = 0;
  private last = 0;

  constructor(private host: HTMLElement, private radar: RadarLayer) {
    host.innerHTML = `<canvas class="sc-scope"></canvas>
      <div class="sc-site"><svg class="sc-fan" viewBox="0 0 52 30" aria-hidden="true"></svg>
        <div><div class="sc-elev"></div><div class="sc-vcp"></div></div></div>
      <div class="sc-mode"></div>
      <div class="sc-row"><span class="sc-time"></span><span class="sc-age"></span></div>
      <div class="sc-bar"><i></i></div>`;
    this.canvas = host.querySelector('canvas')!;
    this.fan = host.querySelector('svg')!;
    for (const k of ['site', 'elev', 'vcp', 'mode', 'time', 'age', 'bar']) this.el[k] = host.querySelector<HTMLElement>(`.sc-${k}`)!;
    for (const { canvas: c } of this.pics) c.width = c.height = PIC;
    setInterval(() => {
      if (document.hidden || this.paused || !this.info) return;
      this.clock();
      // (the scope's own clock on a national map, and frames still loading)
      if (!this.raf) this.draw();
    }, 1000);
  }

  update(info: ScanInfo) {
    this.info = info;
    this.host.classList.toggle('hidden', info.time === null);
    if (info.time === null) return;
    const { el } = this;
    const ok = info.marks.filter((m) => m.status === 'ok').length;
    // (a scan still loading keeps the rows, so the card doesn't change size)
    el.site.hidden = el.mode.hidden = !info.site;
    if (!el.site.hidden) {
      const t = info.tilts;
      const elev = t ? `${t[0].toFixed(1)}–${t[t.length - 1].toFixed(1)}°` : info.elev > 0 ? `${info.elev.toFixed(1)}°` : info.vcp ? 'All tilts' : '–';
      this.text('elev', info.ahead !== null ? `+${info.ahead} min` : elev);
      this.text('vcp', `VCP ${info.vcp || '–'}`);
      this.text('mode', info.ahead !== null ? 'Nowcast' : !info.vcp ? 'Loading' : info.mode === 1 ? 'Clear-air mode' : info.mode === 2 ? 'Storm mode' : 'Maintenance');
      el.mode.dataset.mode = info.ahead !== null ? 'ahead' : String(info.mode);
      this.drawFan();
    }
    this.text('time', `${new Date(info.time).toISOString().slice(11, 19)}Z`);
    this.host.title = [
      `Frame ${info.index + 1} of ${info.marks.length} (${ok} loaded)`,
      !info.site ? info.source : info.vcp ? `Scan pattern (VCP) ${info.vcp}` : '',
      info.site && info.elev > 0 ? `Beam tilted up ${info.elev.toFixed(1)}°` : '',
      info.latest !== null && info.every ? `A new scan about every ${Math.max(1, Math.round(info.every / 60000))} min` : '',
    ].filter(Boolean).join('\n');
    this.clock();
    this.draw();
    this.spin();
  }

  private text(k: string, s: string) {
    if (this.el[k].textContent !== s) this.el[k].textContent = s;
  }

  /** the latest scan's age, filling up to when the next is due */
  private clock() {
    const { latest, every, marks } = this.info!;
    const seen = marks.filter((m) => m.kind === 'obs');
    const done = seen.filter((m) => m.status !== 'pending').length;
    const loading = done < seen.length;
    const old = latest === null ? 0 : Date.now() - latest;
    this.text('age', loading ? `${done}/${seen.length}` : latest === null ? 'Archive' : age(old));
    const frac = loading ? done / seen.length : latest === null || !every ? 0 : Math.min(1, old / every);
    this.el.bar.classList.toggle('off', !loading && latest === null);
    this.el.bar.classList.toggle('due', !loading && frac >= 1);
    (this.el.bar.firstElementChild as HTMLElement).style.transform = `scaleX(${frac})`;
  }

  /** the tilts from the side: the beam leaves the radar at the left (steeper than life) */
  private drawFan() {
    const { vcp, elev, tilts } = this.info!;
    const key = `${vcp}|${elev}|${tilts}`;
    if (key === this.fanKey) return;
    this.fanKey = key;
    const all = tilts ?? TILTS[vcp] ?? (elev > 0 ? [elev] : []);
    const ray = (deg: number, cls: string) => {
      const a = ((deg * 2.1 + 1) * Math.PI) / 180;
      const d = Math.min(48 / Math.cos(a), 26 / Math.sin(a));
      return `<line class="${cls}" x1="2" y1="28" x2="${(2 + d * Math.cos(a)).toFixed(1)}" y2="${(28 - d * Math.sin(a)).toFixed(1)}"/>`;
    };
    const whole = !!tilts || !(elev > 0);
    this.fan.innerHTML = all.map((t) => ray(t, whole ? 'lit' : '')).join('') + (whole ? '' : ray(elev, 'now')) + '<circle cx="2" cy="28" r="2"/>';
  }

  /** a scan as it is on the map, seen from above */
  private picture(key: string | null): HTMLCanvasElement | null {
    const f = key ? this.radar.getFrame(key) : undefined;
    const lut = key ? this.radar.getLut(key) : undefined;
    if (!f || !lut || !this.info!.site) return null;
    const have = this.pics.find((p) => p.frame === f && p.lut === lut);
    if (have) return have.canvas;
    const pic = this.pics.pop()!;
    this.pics.unshift(pic);
    pic.frame = f;
    pic.lut = lut;
    const img = new ImageData(PIC, PIC);
    const colors = new Uint32Array(lut.buffer, lut.byteOffset, 256), out = new Uint32Array(img.data.buffer);
    for (let i = 0; i < out.length; i++) {
      if (FAR[i] >= 1) continue;
      let code = 0;
      if (f.kind === 'radial') {
        const bin = Math.floor((FAR[i] * RANGE_KM) / f.gateKm) - f.firstBin;
        if (bin >= 0 && bin < f.nBins) code = f.data[Math.floor(TURN[i] * f.nRadials) * f.nBins + bin];
      } else {
        const a = TURN[i] * TAU, d = FAR[i] * RANGE_KM;
        const c = Math.floor((Math.sin(a) * d - f.x0Km) / f.cellKm), r = Math.floor((f.yTopKm - Math.cos(a) * d) / f.cellKm);
        if (c >= 0 && r >= 0 && c < f.nCols && r < f.nRows) code = f.data[r * f.nCols + c];
      }
      out[i] = colors[code];
    }
    pic.canvas.getContext('2d')!.putImageData(img, 0, 0);
    return pic.canvas;
  }

  private draw() {
    const { info, canvas } = this;
    if (!info || info.time === null || !canvas.clientWidth) return;
    const px = Math.round(SIZE * Math.min(3, devicePixelRatio || 1));
    if (canvas.width !== px) canvas.width = canvas.height = px;
    const c = canvas.getContext('2d')!;
    c.setTransform(px / SIZE, 0, 0, px / SIZE, 0, 0);
    c.clearRect(0, 0, SIZE, SIZE);
    c.translate(SIZE / 2, SIZE / 2);

    // the frames, round the edge
    const n = info.marks.length, step = TAU / n, gap = Math.min(0.045, step * 0.3);
    info.marks.forEach((m, i) => {
      const cur = i === info.index;
      c.beginPath();
      c.arc(0, 0, 56, -Math.PI / 2 + i * step + gap / 2, -Math.PI / 2 + (i + 1) * step - gap / 2);
      c.lineWidth = cur ? 4 : 2.5;
      c.strokeStyle = cur
        ? '#fff'
        : m.status === 'err' ? 'rgba(240,86,95,.6)'
        : m.kind !== 'obs' ? `rgba(242,127,210,${m.status === 'ok' ? 0.8 : 0.25})`
        : `rgba(255,255,255,${m.status === 'ok' ? 0.36 : 0.1})`;
      c.stroke();
    });

    // the scope
    c.beginPath();
    c.arc(0, 0, R, 0, TAU);
    c.fillStyle = 'rgba(0,0,0,.34)';
    c.fill();
    const beam = this.radar.beam;
    const before = beam?.reveal && this.picture(beam.reveal.prevKey);
    const now = this.picture(this.radar.currentKey);
    if (now) {
      c.save();
      c.clip();
      c.imageSmoothingQuality = 'high';
      const put = (p: HTMLCanvasElement) => c.drawImage(p, -R, -R, R * 2, R * 2);
      if (beam?.reveal && before) {
        put(before);
        c.beginPath();
        c.moveTo(0, 0);
        c.arc(0, 0, R, beam.angle - beam.reveal.painted - Math.PI / 2, beam.angle - Math.PI / 2);
        c.closePath();
        c.clip();
        c.clearRect(-R, -R, R * 2, R * 2);
        c.fill();
      }
      put(now);
      c.restore();
      this.grid(c);
      if (beam) {
        const at = beam.angle - Math.PI / 2;
        const g = c.createConicGradient(at, 0, 0);
        g.addColorStop(0.8, 'rgba(120,240,190,0)');
        g.addColorStop(1, 'rgba(120,240,190,.4)');
        c.beginPath();
        c.arc(0, 0, R, 0, TAU);
        c.fillStyle = g;
        c.fill();
        c.beginPath();
        c.moveTo(0, 0);
        c.lineTo(Math.cos(at) * R, Math.sin(at) * R);
        c.strokeStyle = '#b6ffe0';
        c.lineWidth = 1.4;
        c.stroke();
      }
      c.beginPath();
      c.arc(0, 0, 1.8, 0, TAU);
      c.fillStyle = '#fff';
      c.fill();
    } else {
      this.grid(c);
      if (info.site) return;
      // a national map has no single radar: the time from now instead
      const ahead = info.time - Date.now();
      const m = Math.round(Math.abs(ahead) / 60000);
      const big = info.latest === null ? new Date(info.time).toISOString().slice(11, 16) : m < 60 ? `${m} min` : `${(m / 60).toFixed(m % 60 ? 1 : 0)} h`;
      c.textAlign = 'center';
      c.fillStyle = '#fff';
      c.font = '500 19px Inter, system-ui, sans-serif';
      c.fillText(big, 0, 4);
      c.fillStyle = 'rgba(255,255,255,.6)';
      c.font = '500 10px Inter, system-ui, sans-serif';
      c.fillText(info.latest === null ? 'UTC' : ahead > 0 ? 'ahead' : 'ago', 0, 18);
      c.fillText(info.source, 0, -17);
    }
  }

  private grid(c: CanvasRenderingContext2D) {
    c.strokeStyle = 'rgba(255,255,255,.13)';
    c.lineWidth = 0.75;
    c.beginPath();
    for (const r of this.info!.site ? [R / 3, (R * 2) / 3, R] : [R]) {
      c.moveTo(r, 0);
      c.arc(0, 0, r, 0, TAU);
    }
    c.stroke();
  }

  /** keep up with the map's beam while it turns */
  private spin() {
    if (this.raf || !this.radar.beam) return;
    const tick = (t: number) => {
      this.raf = 0;
      if (!this.radar.beam || this.paused || !this.canvas.clientWidth) return this.draw();
      this.raf = requestAnimationFrame(tick);
      if (t - this.last < 1000 / this.fps - 2) return;
      this.last = t;
      this.draw();
    };
    this.raf = requestAnimationFrame(tick);
  }
}
