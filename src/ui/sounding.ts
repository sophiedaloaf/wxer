// The sounding for a spot, in a dialog: a skew-T (temperature, dewpoint, a rising parcel,
// wind barbs), the hodograph, and the numbers forecasters read off them. Either the
// forecast model's column at the spot, hour by hour, or the nearest weather balloon.

import { el, openReader } from './warningText.ts';
import { atPressure, dryTemp, indices, moistTemp, type Indices, type Level, type ParcelKind } from '../sounding/calc.ts';
import { balloonSounding, modelSounding, stationsNear, type ModelRun, type Sounding, type Station } from '../sounding/data.ts';

const P_LO = 1050, P_HI = 100;
const T_LO = -30, T_HI = 45;
const SKEW = 75; // how far (°C) the isotherms lean over the chart's height
const C = { t: '#ff5d5d', td: '#57e08a', parcel: '#f6f6f6', grid: 'rgba(255,255,255,0.09)', faint: 'rgba(255,255,255,0.05)', ink: '#b9b9bb' };
const LAYERS: [number, number, string][] = [[0, 3000, '#ff5d5d'], [3000, 6000, '#57e08a'], [6000, 9000, '#5fa8ff']];
const PARCELS: [ParcelKind, string, string][] = [
  ['sb', 'Surface', 'A parcel lifted from the ground'],
  ['ml', 'Mixed layer', 'The lowest 100 hPa mixed together: what most daytime storms draw on'],
  ['mu', 'Most unstable', 'The most buoyant parcel in the lowest 300 hPa: matters at night, above a cool surface'],
];

const HOUR = 3600_000;
const num = (x: number, d = 0) => (Number.isFinite(x) ? (x.toFixed(d) === '-0' ? '0' : Number(x.toFixed(d)).toLocaleString([], { minimumFractionDigits: d })) : '–');
const clock = (t: number) => `${new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })} · ${String(new Date(t).getUTCHours()).padStart(2, '0')}Z`;
const windText = (u: number, v: number) => `${String(Math.round(((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360)).padStart(3, '0')}° ${Math.round(Math.hypot(u, v))} kt`;

/** a canvas's context sized to its box, in CSS pixels */
function sized(c: HTMLCanvasElement): [CanvasRenderingContext2D, number, number] {
  const w = c.clientWidth, h = c.clientHeight, d = Math.min(3, devicePixelRatio || 1);
  c.width = Math.round(w * d);
  c.height = Math.round(h * d);
  const x = c.getContext('2d')!;
  x.scale(d, d);
  x.font = '10px Inter, system-ui, sans-serif';
  return [x, w, h];
}

function barb(x: CanvasRenderingContext2D, px: number, py: number, u: number, v: number) {
  const kt = Math.round(Math.hypot(u, v) / 5) * 5;
  x.beginPath();
  if (!kt) {
    x.arc(px, py, 2.5, 0, 7);
    x.stroke();
    return;
  }
  const s = Math.hypot(u, v);
  const ax = -u / s, ay = v / s; // (the shaft points to where the wind comes from)
  const fx = -ay, fy = ax; // feathers on the clockwise side
  const L = 24;
  x.moveTo(px, py);
  x.lineTo(px + ax * L, py + ay * L);
  let at = L, left = kt;
  const tip = (len: number, lean: number): [number, number] => [px + ax * (at + lean) + fx * len, py + ay * (at + lean) + fy * len];
  for (; left >= 50; left -= 50, at -= 6) {
    x.moveTo(px + ax * at, py + ay * at);
    x.lineTo(...tip(8, -1));
    x.lineTo(px + ax * (at - 5), py + ay * (at - 5));
  }
  if (kt < 10) at -= 4;
  for (; left >= 10; left -= 10, at -= 3.5) {
    x.moveTo(px + ax * at, py + ay * at);
    x.lineTo(...tip(8, 3));
  }
  if (left) {
    x.moveTo(px + ax * at, py + ay * at);
    x.lineTo(...tip(4, 1.5));
  }
  x.stroke();
}

function drawSkewT(c: HTMLCanvasElement, s: Level[], ix: Indices, kind: ParcelKind, at: number | null) {
  const [x, W, H] = sized(c);
  const box = { l: 34, r: W - 44, t: 8, b: H - 20 };
  const frac = (p: number) => Math.log(P_LO / p) / Math.log(P_LO / P_HI);
  const Y = (p: number) => box.b - (box.b - box.t) * frac(p);
  const X = (t: number, p: number) => box.l + ((box.r - box.l) * (t + SKEW * frac(p) - T_LO)) / (T_HI - T_LO);
  const line = (pts: [number, number][], style: string, width = 1, dash: number[] = []) => {
    x.beginPath();
    pts.forEach(([t, p], i) => (i ? x.lineTo(X(t, p), Y(p)) : x.moveTo(X(t, p), Y(p))));
    x.strokeStyle = style;
    x.lineWidth = width;
    x.setLineDash(dash);
    x.stroke();
    x.setLineDash([]);
  };

  x.save();
  x.beginPath();
  x.rect(box.l, box.t, box.r - box.l, box.b - box.t);
  x.clip();
  for (let t = -110; t <= 50; t += 10) line([[t, P_LO], [t, P_HI]], t ? C.grid : 'rgba(95,168,255,0.55)');
  const ps = Array.from({ length: 39 }, (_, i) => P_LO - i * 25);
  for (let th = 250; th <= 430; th += 20) line(ps.map((p) => [dryTemp(th, p), p]), C.faint);
  for (let t0 = -10; t0 <= 30; t0 += 10) {
    let t = t0;
    line(ps.map((p, i) => [(t = i ? moistTemp(t, ps[i - 1], p) : t0), p]), C.faint, 1, [3, 4]);
  }
  // CAPE: where the parcel is warmer than the air around it
  const pc = ix.parcels[kind];
  if (pc.cape > 0) {
    x.beginPath();
    const up = pc.path.filter((q) => q.p <= pc.lfcP + 3 && q.p >= pc.elP - 3);
    up.forEach((q, i) => (i ? x.lineTo(X(q.tv, q.p), Y(q.p)) : x.moveTo(X(q.tv, q.p), Y(q.p))));
    for (const q of up.reverse()) x.lineTo(X(Math.min(q.env, q.tv), q.p), Y(q.p));
    x.fillStyle = 'rgba(255,93,93,0.2)';
    x.fill();
  }
  line(pc.path.map((q) => [q.tv, q.p]), C.parcel, 1.5, [5, 4]);
  line(s.map((l) => [l.td, l.p]), C.td, 2);
  line(s.map((l) => [l.t, l.p]), C.t, 2);
  x.restore();

  x.fillStyle = C.ink;
  x.strokeStyle = C.grid;
  x.lineWidth = 1;
  x.textBaseline = 'middle';
  x.textAlign = 'right';
  for (const p of [1000, 850, 700, 500, 400, 300, 200, 100]) {
    x.beginPath();
    x.moveTo(box.l, Y(p));
    x.lineTo(box.r, Y(p));
    x.stroke();
    x.fillText(String(p), box.l - 6, Y(p));
  }
  x.textAlign = 'center';
  for (let t = T_LO; t <= 40; t += 10) x.fillText(`${t}°`, X(t, P_LO), H - 8);
  // where the parcel's cloud base, free rise and top are
  x.textAlign = 'right';
  let last = Infinity;
  for (const [name, p] of [['LCL', pc.lclP], ['LFC', pc.lfcP], ['EL', pc.elP]] as [string, number][]) {
    if (!(p >= P_HI) || (name === 'LCL' && Math.abs(Y(p) - Y(pc.lfcP)) < 12)) continue;
    if (Math.abs(Y(p) - last) < 12) continue;
    last = Y(p);
    x.beginPath();
    x.moveTo(box.r - 12, Y(p));
    x.lineTo(box.r, Y(p));
    x.strokeStyle = C.ink;
    x.stroke();
    x.fillText(name, box.r - 16, Y(p));
  }
  // wind barbs, thinned to what fits
  x.strokeStyle = C.ink;
  x.lineWidth = 1.1;
  let y = Infinity;
  for (const l of s) {
    if (l.p < P_HI || y - Y(l.p) < 17) continue;
    y = Y(l.p);
    barb(x, W - 20, y, l.u, l.v);
  }
  const here = at === null ? null : atPressure(s, at);
  if (here) {
    x.strokeStyle = 'rgba(255,255,255,0.4)';
    x.lineWidth = 1;
    x.beginPath();
    x.moveTo(box.l, Y(here.p));
    x.lineTo(box.r, Y(here.p));
    x.stroke();
    for (const [t, col] of [[here.td, C.td], [here.t, C.t]] as [number, string][]) {
      const px = X(t, here.p);
      if (px < box.l || px > box.r) continue;
      x.beginPath();
      x.arc(px, Y(here.p), 4, 0, 7);
      x.fillStyle = col;
      x.fill();
      x.strokeStyle = '#1a1b1f';
      x.lineWidth = 2;
      x.stroke();
    }
  }
  /** the pressure at a height on the chart */
  return (py: number) => P_LO * (P_HI / P_LO) ** ((box.b - py) / (box.b - box.t));
}

function drawHodograph(c: HTMLCanvasElement, s: Level[], ix: Indices) {
  const [x, W, H] = sized(c);
  const low = s.filter((l) => l.z - s[0].z <= 9000);
  // the ground's calm point and every wind, in view
  const us = [0, ix.right[0], ix.left[0], ...low.map((l) => l.u)].filter(Number.isFinite), vs = [0, ix.right[1], ix.left[1], ...low.map((l) => l.v)].filter(Number.isFinite);
  const mid = (a: number[]) => (Math.min(...a) + Math.max(...a)) / 2;
  const span = (a: number[]) => Math.max(...a) - Math.min(...a);
  const k = Math.min((W - 44) / Math.max(40, span(us)), (H - 44) / Math.max(40, span(vs)));
  const cu = mid(us), cv = mid(vs);
  const X = (u: number) => W / 2 + (u - cu) * k, Y = (v: number) => H / 2 - (v - cv) * k;
  x.strokeStyle = C.grid;
  x.fillStyle = '#8b8b91';
  x.textBaseline = 'middle';
  for (let r = 20; r <= 200; r += 20) {
    x.beginPath();
    x.arc(X(0), Y(0), r * k, 0, 7);
    x.stroke();
    if (X(r) < W - 14) x.fillText(String(r), X(r) + 2, Y(0) - 6);
  }
  x.beginPath();
  x.moveTo(0, Y(0));
  x.lineTo(W, Y(0));
  x.moveTo(X(0), 0);
  x.lineTo(X(0), H);
  x.stroke();
  const at = (m: number) => {
    const i = s.findIndex((l) => l.z - s[0].z >= m);
    if (i < 0) return null;
    if (!i) return s[0];
    const a = s[i - 1], b = s[i], f = (m + s[0].z - a.z) / (b.z - a.z);
    return { u: a.u + (b.u - a.u) * f, v: a.v + (b.v - a.v) * f };
  };
  x.lineWidth = 2;
  x.lineJoin = 'round';
  for (const [lo, hi, col] of LAYERS) {
    const pts = [at(lo), ...low.filter((l) => l.z - s[0].z > lo && l.z - s[0].z < hi), at(hi)].filter((q) => q !== null);
    x.beginPath();
    pts.forEach((q, i) => (i ? x.lineTo(X(q.u), Y(q.v)) : x.moveTo(X(q.u), Y(q.v))));
    x.strokeStyle = col;
    x.stroke();
  }
  x.fillStyle = '#ececec';
  for (const km of [1, 3, 6, 9]) {
    const q = at(km * 1000);
    if (!q) continue;
    x.beginPath();
    x.arc(X(q.u), Y(q.v), 2.5, 0, 7);
    x.fill();
    x.fillText(`${km} km`, X(q.u) + 6, Y(q.v) - 7);
  }
  x.strokeStyle = '#ececec';
  x.lineWidth = 1.3;
  for (const [name, [u, v]] of [['RM', ix.right], ['LM', ix.left]] as [string, [number, number]][]) {
    if (!Number.isFinite(u)) continue;
    x.beginPath();
    x.arc(X(u), Y(v), 4, 0, 7);
    x.stroke();
    x.fillText(name, X(u) + 7, Y(v) + 1);
  }
}

const button = (cls: string, text: string, label = '') => {
  const b = el('button', cls, text) as HTMLButtonElement;
  b.type = 'button';
  if (label) b.setAttribute('aria-label', label);
  return b;
};

export function showSounding(lat: number, lon: number): void {
  const gone = new AbortController();
  const stations = stationsNear(lat, lon).slice(0, 3);
  const miles = (s: { km: number }) => `${Math.round(s.km / 1.609344).toLocaleString()} mi away`;
  let tab: 'model' | 'balloon' = 'model';
  let kind: ParcelKind = 'mu';
  let times: number[] = [];
  let index = 0;
  let model: ModelRun | null = null;
  let station: (Station & { km: number }) | null = null;
  const balloons = new Map<number, Sounding | null>();
  let shown: { s: Level[]; ix: Indices } | null = null;
  let hover: number | null = null;
  let pressureAt = (_: number) => 0;
  let turn = 0;

  // ---- the parts
  const tabs = el('div', 'mini-seg snd-tabs');
  const tabM = button('', 'Forecast here'), tabB = button('', 'Nearest balloon');
  tabs.append(tabM, tabB);
  const prev = button('snd-step', '‹', 'Earlier'), next = button('snd-step', '›', 'Later');
  const slide = el('input', 'snd-slide') as HTMLInputElement;
  slide.type = 'range';
  slide.min = '0';
  slide.setAttribute('aria-label', 'Hour');
  const time = el('span', 'snd-time');
  const bar = el('div', 'snd-bar', '', tabs, el('div', 'snd-when', '', prev, slide, next, time));
  const chart = el('canvas', 'snd-chart') as HTMLCanvasElement;
  chart.setAttribute('role', 'img');
  const read = el('div', 'snd-read');
  const hodo = el('canvas', 'snd-hodo') as HTMLCanvasElement;
  hodo.setAttribute('role', 'img');
  hodo.setAttribute('aria-label', 'Hodograph: wind from the ground to 9 km');
  const table = el('table', 'snd-parcels');
  const tiles = el('dl', 'snd-tiles');
  const key = el('div', 'snd-key');
  for (const [cls, text] of [['t', 'Temperature'], ['td', 'Dewpoint'], ['parcel', 'Rising parcel']]) key.append(el('span', `snd-k-${cls}`, text));
  const view = el('div', 'snd-view', '', el('div', 'snd-left', '', key, chart, read), el('div', 'snd-right', '', el('h3', '', 'Hodograph (kt)'), hodo, table, tiles));
  const note = el('div', 'snd-note');
  note.setAttribute('role', 'status');
  const all = el('div', 'snd', '', bar, note, view);

  const draw = () => {
    if (!shown || !chart.clientWidth) return;
    pressureAt = drawSkewT(chart, shown.s, shown.ix, kind, hover);
    const l = (hover !== null && atPressure(shown.s, hover)) || shown.s[0];
    const agl = l.z - shown.s[0].z;
    read.textContent = `${agl < 1 ? 'Ground' : `${num(agl)} m up`} · ${Math.round(l.p)} hPa · ${num(l.t, 1)}° / dewpoint ${num(l.td, 1)}° · ${windText(l.u, l.v)}`;
  };
  const show = (snd: Sounding) => {
    const ix = indices(snd.levels);
    shown = { s: snd.levels, ix };
    const pc = ix.parcels.mu;
    chart.setAttribute('aria-label', `Skew-T chart. Most unstable CAPE ${num(pc.cape)} joules per kilogram, 0 to 6 km shear ${num(ix.shear6)} knots.`);
    const head = el('tr', '');
    for (const [h, tip] of [['Parcel', ''], ['CAPE', 'Energy for updraughts, J/kg'], ['CIN', 'The cap to break first, J/kg'], ['LCL', 'Cloud base, m above ground'], ['LFC', 'Where it rises on its own, m above ground'], ['EL', 'Storm-top level, m above ground']]) {
      const th = el('th', '', h);
      if (tip) th.title = tip;
      head.append(th);
    }
    table.replaceChildren(
      head,
      ...PARCELS.map(([k, name, tip]) => {
        const p = ix.parcels[k];
        const b = button('', name);
        b.title = `${tip}. Click to draw it.`;
        b.setAttribute('aria-pressed', String(k === kind));
        b.onclick = () => {
          kind = k;
          for (const o of table.querySelectorAll('button')) o.setAttribute('aria-pressed', String(o === b));
          draw();
        };
        return el('tr', '', '', el('td', '', '', b), ...[p.cape, p.cin, p.lcl, p.lfc, p.el].map((v) => el('td', '', num(v))));
      }),
    );
    const rows: [string, string, string][] = [
      ['Shear 0–6 km', `${num(ix.shear6)} kt`, '40 kt and up favours supercells'],
      ['Shear 0–1 km', `${num(ix.shear1)} kt`, '20 kt and up favours tornadoes'],
      ['SRH 0–1 km', `${num(ix.srh1)} m²/s²`, 'Low-level spin; over 100 favours tornadoes with supercells'],
      ['SRH 0–3 km', `${num(ix.srh3)} m²/s²`, 'Spin a storm can take in; over 250 favours strong mesocyclones'],
      ['Tornado parameter', num(ix.stp, 1), 'Significant tornado parameter (fixed layer): over 1 is a setup where strong tornadoes happen'],
      ['Lapse rate 0–3 km', `${num(ix.lapse03, 1)} °C/km`, 'How fast it cools with height'],
      ['Lapse 700–500', `${num(ix.lapse75, 1)} °C/km`, 'Over 7 is steep: stronger updraughts and hail'],
      ['Precip. water', `${num(ix.pwat / 25.4, 2)} in`, 'All the moisture in the column, rained out'],
      ['Freezing level', ix.freezing ? `${num(ix.freezing)} m` : '–', 'Height above ground'],
    ];
    tiles.replaceChildren(
      ...rows.map(([k, v, tip]) => {
        const d = el('div', '', '', el('dt', '', k), el('dd', '', v));
        d.title = tip;
        return d;
      }),
    );
    draw();
    drawHodograph(hodo, snd.levels, ix);
  };

  const { title, subs } = openReader('Sounding', [''], all, () => {
    gone.abort();
    watch.disconnect();
  });
  title.closest('dialog')!.classList.add('snd-dialog');
  // (resized, or first given a size)
  const watch = new ResizeObserver(() => {
    draw();
    if (shown) drawHodograph(hodo, shown.s, shown.ix);
  });
  watch.observe(chart);
  watch.observe(hodo);

  const state = (s: 'loading' | 'ready' | 'none', text = '', again?: () => void) => {
    all.classList.toggle('loading', s === 'loading');
    all.classList.toggle('none', s === 'none');
    all.setAttribute('aria-busy', String(s === 'loading'));
    note.replaceChildren(...(text ? [el('p', '', text)] : []));
    if (again) {
      const b = button('fc-again', 'Try again');
      b.onclick = again;
      note.append(b);
    }
  };
  const place = () => {
    const here = `${Math.abs(lat).toFixed(2)}°${lat < 0 ? 'S' : 'N'} ${Math.abs(lon).toFixed(2)}°${lon < 0 ? 'W' : 'E'}`;
    subs[0].textContent = tab === 'model' ? `${model ? `${model.model} forecast` : 'Forecast'} at ${here}` : station ? `Weather balloon from ${station.id}, ${miles(station)}` : 'Weather balloon';
  };
  const controls = () => {
    tabM.className = tab === 'model' ? 'active' : '';
    tabB.className = tab === 'balloon' ? 'active' : '';
    tabM.setAttribute('aria-pressed', String(tab === 'model'));
    tabB.setAttribute('aria-pressed', String(tab === 'balloon'));
    slide.max = String(Math.max(0, times.length - 1));
    slide.value = String(index);
    time.textContent = times.length ? clock(times[index]) : '';
    slide.setAttribute('aria-valuetext', time.textContent);
    prev.disabled = !index;
    next.disabled = index >= times.length - 1;
    place();
  };

  const load = async () => {
    const mine = ++turn;
    const mode = tab;
    times = [];
    index = 0;
    controls();
    state('loading');
    try {
      if (mode === 'model') {
        const got = (model ??= await modelSounding(lat, lon, gone.signal));
        if (mine !== turn) return;
        times = got.hours.map((h) => h.time);
        // the hour we're in
        index = Math.max(0, times.filter((t) => t <= Date.now()).length - 1);
      } else {
        // the balloons of the last two days, at 00Z and 12Z; the newest that is in, from
        // the nearest station that has one
        const newest = Math.floor((Date.now() - 0.75 * HOUR) / (12 * HOUR)) * 12 * HOUR;
        const back = [3, 2, 1, 0].map((n) => newest - n * 12 * HOUR);
        let found = -1;
        for (const st of station ? [station] : stations) {
          for (const i of [3, 2]) {
            if (!balloons.get(back[i])) balloons.set(back[i], await balloonSounding(st.id, back[i], gone.signal));
            if (mine !== turn) return;
            if (balloons.get(back[i])) {
              found = i;
              break;
            }
          }
          if (found >= 0) {
            station = st;
            break;
          }
          balloons.clear();
        }
        if (found < 0) {
          state('none', 'No recent balloon from the stations nearest here.');
          return;
        }
        times = back.slice(0, found + 1);
        index = found;
      }
      controls();
      await pick();
    } catch (e) {
      if (gone.signal.aborted || mine !== turn) return;
      console.warn('sounding', e);
      state('none', mode === 'model' ? "The forecast sounding didn't load." : "The balloon's data didn't load.", load);
    }
  };
  /** draw the chosen time */
  const pick = async () => {
    const mine = ++turn;
    const at = times[index];
    let snd: Sounding | null | undefined = tab === 'model' ? model!.hours[index] : balloons.get(at);
    if (snd === undefined) {
      state('loading');
      try {
        snd = await balloonSounding(station!.id, at, gone.signal);
        balloons.set(at, snd);
      } catch {
        if (!gone.signal.aborted && mine === turn) state('none', "That balloon's data didn't load.", pick);
        return;
      }
    }
    if (mine !== turn) return;
    if (!snd) return state('none', `${station!.id} has no balloon for that time.`);
    state('ready');
    show(snd);
  };
  const go = (i: number) => {
    if (i < 0 || i >= times.length || i === index) return;
    index = i;
    controls();
    pick();
  };
  slide.oninput = () => go(+slide.value);
  prev.onclick = () => go(index - 1);
  next.onclick = () => go(index + 1);
  const swap = (t: typeof tab) => {
    if (t === tab) return;
    tab = t;
    hover = null;
    load();
  };
  tabM.onclick = () => swap('model');
  tabB.onclick = () => swap('balloon');
  const point = (e: PointerEvent) => {
    if (!shown) return;
    const p = pressureAt(e.clientY - chart.getBoundingClientRect().top);
    hover = Math.min(shown.s[0].p, Math.max(P_HI, p));
    draw();
  };
  chart.addEventListener('pointermove', point);
  chart.addEventListener('pointerdown', point);
  chart.addEventListener('pointerleave', () => {
    hover = null;
    draw();
  });
  load();
}
