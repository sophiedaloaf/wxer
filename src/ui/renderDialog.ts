// The render dialog: the shot on the left, how to save it on the right, then progress and
// the finished file. The work is in src/export/render.ts.

import { loadGraphs } from './loadGraphs.ts';
import { Cancelled, encoderFor, PROMO_SECONDS, renderTimeline, still, type Encoding, type RenderHost, type RenderOptions } from '../export/render.ts';

export interface RenderInfo {
  /** what the file is called */
  name: string;
  /** the 3D clouds are on */
  clouds: boolean;
  /** any 3D volume is on */
  volume: boolean;
  /** of the frame on the map */
  time: number;
  /** ray-traced clouds: '' can, a reason why not, or null: not the clouds, so not offered */
  rayTracing: string | null;
  /** Google's map is on, so it's a promo clip: a short video marked as one. Called to render on Satellite instead */
  promo: (() => void) | null;
}

const VIDEO: [Exclude<Encoding, 'gif'>, string][] = [
  ['h264', 'MP4 · H.264 (plays everywhere)'],
  ['h265', 'MP4 · H.265 (smaller)'],
  ['vp9', 'WebM · VP9'],
  ['av1', 'WebM · AV1 (smallest)'],
];
const SHAPES: Record<string, [string, number]> = { screen: ['As on screen', 0], wide: ['Wide 16:9', 16 / 9], square: ['Square', 1], tall: ['Tall 9:16', 9 / 16] };
const KEY = 'wxer.render';
const MAX_SIDE = 4096;
// Scans prepared side by side for the graphics card, when the processor joins in. Each takes
// a core and up to ~600 MB; past five or so the card is never kept waiting.
const CORES = Math.max(2, Math.min(5, Math.floor((navigator.hardwareConcurrency || 4) / 3)));

type Settings = { type: 'video' | 'gif'; codec: Exclude<Encoding, 'gif'>; shape: string; size: number; gifSize: number; fps: number; gifFps: number; quality: number; hold: boolean; labels: boolean; ray: boolean; samples: number; time: boolean; place: boolean; legend: boolean; warnings: boolean; cpu: string };
const settings: Settings = { type: 'video', codec: 'h264', shape: 'screen', size: 1080, gifSize: 480, fps: 30, gifFps: 10, quality: 0.16, hold: true, labels: false, ray: false, samples: 32, time: true, place: true, legend: false, warnings: false, cpu: 'all' };
try {
  const s = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
  for (const [k, v] of Object.entries(settings)) if (typeof s[k] === typeof v) (settings as Record<string, unknown>)[k] = s[k];
} catch {
  /* the defaults */
}

const time = (s: number) => {
  s = Math.max(1, Math.round(s));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
};
const bytes = (n: number) => (n < 1e6 ? `${Math.round(n / 1e3)} KB` : `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`);

let isOpen = false;

export function openRenderDialog(host: RenderHost, info: RenderInfo) {
  if (isOpen) return;
  isOpen = true;
  const count = host.frames().length;
  // a volume glides through its hour; anything else steps, six frames a second
  let seconds = info.volume ? 12 : Math.min(30, Math.max(3, Math.round(count / 6)));

  const HOLD = 1.5;
  const longest = () => (info.promo ? Math.floor(PROMO_SECONDS - (settings.hold ? HOLD : 0)) : 60);
  const isGif = () => settings.type === 'gif' && !info.promo;
  const title = info.promo ? 'Render promo clip' : 'Render timeline';

  const el = document.createElement('dialog');
  el.className = 'render-dialog';
  el.setAttribute('aria-label', title);
  const seg = (name: string, items: [string, string][]) => `<div class="mini-seg" data-seg="${name}">${items.map(([v, t]) => `<button type="button" data-v="${v}">${t}</button>`).join('')}</div>`;
  const pick = (name: string, label: string) => `<label class="row" data-row="${name}"><span class="label">${label}</span><select data-pick="${name}"></select></label>`;
  const check = (name: string, label: string) => `<label class="row check" data-row="${name}"><span class="label">${label}</span><input type="checkbox" data-check="${name}" /><span class="sw"></span></label>`;
  el.innerHTML = `
    <div class="rd-stage"><canvas></canvas><video controls loop playsinline hidden></video><img alt="The finished GIF" hidden /></div>
    <div class="rd-side">
      <div class="rd-head"><h2>${title}</h2><button type="button" class="warn-close" aria-label="Close">×</button></div>
      <div class="rd-form">
        ${info.promo ? `<p class="rd-note">Google only allows its map in short clips that show what an app can do. This one is ${PROMO_SECONDS} seconds at most, with Google’s credits and “For promotional purposes only” in the picture. It can’t be sold. <button type="button" class="rd-link" data-satellite>Use Satellite for any other video</button></p>` : ''}
        ${info.clouds ? '<p class="rd-note">The clouds are heavy to draw: this can take several minutes. You can keep using other apps meanwhile.</p>' : ''}
        ${info.promo ? '' : `<div class="row"><span class="label">Save as</span>${seg('type', [['video', 'Video'], ['gif', 'GIF']])}</div>`}
        ${pick('codec', 'Encoding')}
        ${pick('shape', 'Shape')}
        ${pick('size', 'Resolution')}
        ${pick('fps', 'Frame rate')}
        <div class="row"><span class="label">Length</span><span class="slide-val"><input type="range" min="2" max="60" step="1" data-length aria-label="Length" /><output></output></span></div>
        ${pick('quality', 'Quality')}
        ${check('hold', 'Pause on the last frame')}
        <div class="rd-group">In the picture</div>
        ${check('time', 'Time &amp; date')}
        ${check('place', 'Location &amp; product')}
        ${check('legend', 'Color legend')}
        ${check('warnings', 'NWS warnings')}
        ${check('labels', 'Place names &amp; borders')}
        ${
          info.rayTracing === null
            ? ''
            : `<div class="rd-group">Clouds</div><div class="rd-ray">${check('ray', 'Ray-traced clouds')}
        <p class="rd-sub">${info.rayTracing || 'Light followed through the storm as it really scatters, in clouds with far finer detail. Much slower.'}</p>
        ${pick('samples', 'Light samples')}</div>`
        }
        ${info.volume ? pick('cpu', 'Work with') : ''}
      </div>
      <div class="rd-busy" hidden>
        <div class="rd-pct"></div>
        <div class="progress"><div></div></div>
        <div class="rd-sub rd-state"></div>
        <div class="rd-load"></div>
      </div>
      <div class="rd-done" hidden></div>
      <div class="rd-foot"><span class="rd-sub rd-sum"></span><button type="button" class="rd-second" hidden></button><button type="button" class="rd-go"></button></div>
    </div>`;
  document.body.append(el);
  const q = <T extends Element = HTMLElement>(s: string) => el.querySelector<T>(s)!;
  const canvas = q<HTMLCanvasElement>('canvas'), video = q<HTMLVideoElement>('video'), img = q<HTMLImageElement>('img');
  const form = q('.rd-form'), busy = q('.rd-busy'), done = q('.rd-done'), sum = q('.rd-sum');
  const go = q<HTMLButtonElement>('.rd-go'), second = q<HTMLButtonElement>('.rd-second');

  let abort: AbortController | null = null;
  let url = '';
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(settings));
    } catch {
      /* not kept */
    }
  };

  /** the picture's size, and how much of the map it takes in: at least what's on screen */
  const frame = (): { view: [number, number]; width: number; height: number } => {
    const W = innerWidth, H = innerHeight;
    const a = SHAPES[settings.shape]?.[1] || W / H;
    const view: [number, number] = a >= W / H ? [Math.round(H * a), H] : [W, Math.round(W / a)];
    // (the resolution is the short side, as video sizes go; encoders want even numbers)
    const short = isGif() ? settings.gifSize : settings.size;
    const k = Math.min(1, MAX_SIDE / (short * Math.max(a, 1 / a)));
    const even = (v: number) => Math.round((v * k) / 2) * 2;
    return { view, width: even(a >= 1 ? short * a : short), height: even(a >= 1 ? short : short / a) };
  };
  const options = (): RenderOptions => {
    const gif = isGif();
    return {
      ...frame(),
      encoding: gif ? 'gif' : settings.codec,
      fps: gif ? settings.gifFps : settings.fps,
      seconds,
      hold: settings.hold ? HOLD : 0,
      bpp: settings.quality,
      labels: settings.labels,
      stamp: { time: settings.time, place: settings.place, legend: settings.legend },
      warnings: settings.warnings,
      cpu: settings.cpu === 'all' ? CORES : 2,
      samples: info.rayTracing === '' && settings.ray ? settings.samples : 0,
      promo: !!info.promo,
    };
  };

  const fill = (name: string, items: [string | number, string, boolean?][], value: string | number) => {
    const s = q<HTMLSelectElement>(`[data-pick="${name}"]`);
    s.replaceChildren(...items.map(([v, t, off]) => Object.assign(document.createElement('option'), { value: String(v), text: t, disabled: !!off })));
    s.value = String(value);
  };
  let probe = 0;
  const canEncode = new Map<string, boolean>();
  const sync = () => {
    const gif = isGif();
    for (const b of el.querySelectorAll<HTMLButtonElement>('[data-seg] button')) b.classList.toggle('active', b.dataset.v === settings.type);
    for (const r of ['codec', 'quality']) q(`[data-row="${r}"]`).hidden = gif;
    fill('codec', VIDEO.map(([v, t]) => [v, canEncode.get(v) === false ? `${t} — not on this computer` : t, canEncode.get(v) === false]), settings.codec);
    fill('shape', Object.entries(SHAPES).map(([v, [t]]) => [v, t]), settings.shape);
    fill('size', gif ? [360, 480, 720, 1080].map((v) => [v, `${v}p`]) : [[720, '720p'], [1080, '1080p'], [1440, '1440p'], [2160, '4K']], gif ? settings.gifSize : settings.size);
    fill('fps', (gif ? [10, 20, 25] : [24, 30, 60]).map((v) => [v, `${v} fps`]), gif ? settings.gifFps : settings.fps);
    fill('quality', [[0.08, 'Standard'], [0.16, 'High'], [0.3, 'Best']], settings.quality);
    const len = q<HTMLInputElement>('[data-length]');
    len.max = String(longest());
    seconds = Math.min(seconds, longest());
    len.value = String(seconds);
    (len.nextElementSibling as HTMLOutputElement).value = `${seconds} s`;
    for (const c of el.querySelectorAll<HTMLInputElement>('[data-check]')) c.checked = !!settings[c.dataset.check as keyof Settings];
    if (info.rayTracing !== null) {
      const ray = q<HTMLInputElement>('[data-check="ray"]');
      ray.disabled = !!info.rayTracing;
      if (ray.disabled) ray.checked = false;
      q('.rd-ray').classList.toggle('off', ray.disabled);
      fill('samples', [[32, '32 · fastest'], [64, '64'], [128, '128'], [256, '256 · cleanest']], settings.samples);
      q('[data-row="samples"]').hidden = !ray.checked;
    }
    if (info.volume) fill('cpu', [['all', 'GPU + CPU (fastest)'], ['light', 'GPU, light on CPU']], settings.cpu);
    const o = options();
    sum.textContent = `${o.width} × ${o.height} · ${Math.round(o.seconds * o.fps)} frames`;
    // which encoders there are depends on the size
    const run = ++probe;
    if (!gif)
      void Promise.all(VIDEO.map(async ([v]) => [v, !!(await encoderFor(o, v))] as const)).then((all) => {
        if (run !== probe) return;
        const changed = all.some(([v, ok]) => canEncode.get(v) !== ok);
        for (const [v, ok] of all) canEncode.set(v, ok);
        const first = all.find(([, ok]) => ok)?.[0];
        if (first && !canEncode.get(settings.codec)) settings.codec = first;
        go.disabled = !first && !abort;
        if (!first) sum.textContent = window.isSecureContext ? 'This browser can’t make videos at this size: try a smaller one, or a GIF' : 'Videos need a secure (https) page: a GIF works here';
        if (changed && !abort) sync();
      });
    else go.disabled = false;
  };
  let stillTimer = 0;
  const preview = () => {
    clearTimeout(stillTimer);
    // (after the control has redrawn)
    stillTimer = window.setTimeout(() => {
      if (!isOpen || abort || url) return;
      try {
        still(host, options(), info.time, canvas);
      } catch (e) {
        console.warn('render preview', e);
      }
    }, 30);
  };

  /** the warnings go on the map (behind this dialog) once they're in, then in the preview */
  const warnings = async () => {
    try {
      await host.warnings(settings.warnings);
      if (!isOpen) return void host.warnings(false);
      if (!settings.warnings) return;
      for (let i = 0; i < 40 && !host.loaded(); i++) await new Promise((r) => setTimeout(r, 100));
      preview();
    } catch (e) {
      sum.textContent = (e as Error).message;
    }
  };

  const stage = (s: 'form' | 'busy' | 'done') => {
    form.hidden = s !== 'form';
    busy.hidden = s !== 'busy';
    done.hidden = s !== 'done';
    sum.hidden = s !== 'form';
    go.textContent = s === 'form' ? 'Render' : s === 'busy' ? 'Cancel' : 'Save';
    go.classList.toggle('stop', s === 'busy');
    second.hidden = s !== 'done';
    second.textContent = 'Render again';
    canvas.hidden = s === 'done';
    if (s !== 'done') {
      if (url) URL.revokeObjectURL(url);
      url = '';
      video.removeAttribute('src');
      video.load();
      img.removeAttribute('src');
      video.hidden = img.hidden = true;
    }
  };

  let ext = '';
  const run = async () => {
    const o = options();
    save();
    abort = new AbortController();
    stage('busy');
    const bar = q('.rd-busy .progress div'), pct = q('.rd-pct'), state = q('.rd-state');
    const t0 = performance.now();
    let start: { at: number; f: number } | null = null;
    pct.textContent = '0%';
    state.textContent = 'Getting ready…';
    bar.style.width = '0';
    let fail = '';
    const graphs = loadGraphs();
    q('.rd-load').replaceChildren(graphs.el);
    try {
      const r = await renderTimeline(host, o, canvas, abort.signal, (p) => {
        const f = (p.frame + p.part) / p.total;
        pct.textContent = `${Math.floor(f * 100)}%`;
        bar.style.width = `${f * 100}%`;
        if (p.took) graphs.frame(p.took);
        // (timed from the first frame done: loading the first says nothing about the rest)
        if (!start && p.frame > 0) start = { at: performance.now(), f };
        const left = start && f > start.f + 1e-3 && performance.now() - start.at > 3000 ? ((performance.now() - start.at) / 1000 / (f - start.f)) * (1 - f) : 0;
        state.textContent = p.note ?? `Frame ${Math.min(p.total, p.frame + 1)} of ${p.total}${left ? ` · about ${time(left)} left` : ''}`;
      });
      if (!el.isConnected) return;
      stage('done');
      url = URL.createObjectURL(r.blob);
      ext = r.ext;
      if (r.ext === 'gif') (img.src = url), (img.hidden = false);
      else {
        video.src = url;
        video.hidden = false;
        video.muted = true;
        void video.play().catch(() => {});
      }
      const p = (t: string) => Object.assign(document.createElement('p'), { textContent: t });
      done.replaceChildren(
        p(`${r.ext === 'gif' ? 'GIF' : 'Video'} ready: ${o.width} × ${o.height}, ${bytes(r.blob.size)}, rendered in ${time((performance.now() - t0) / 1000)}.`),
        ...(r.missed ? [p(`${r.missed} of its frames may be missing some map or radar tiles, which didn’t load in time.`)] : []),
        p('The map’s credits are in the picture: leave them in if you share it.'),
      );
    } catch (e) {
      if (!(e instanceof Cancelled)) {
        console.error(e);
        fail = (e as Error).message;
      }
    } finally {
      graphs.stop();
      abort = null;
    }
    if (url || !el.isConnected) return;
    stage('form');
    sync();
    preview();
    if (fail) sum.textContent = `Couldn’t render it: ${fail}`;
  };

  const close = () => {
    if (abort) return abort.abort();
    stage('form');
    clearTimeout(stillTimer);
    void host.warnings(false);
    el.remove();
    isOpen = false;
    removeEventListener('keydown', onKey);
    removeEventListener('beforeunload', onLeave);
    removeEventListener('resize', preview);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !abort) close();
  };
  // (a stray reload or back button shouldn't cost an hour's work)
  const onLeave = (e: BeforeUnloadEvent) => {
    if (abort) e.preventDefault();
  };
  addEventListener('keydown', onKey);
  addEventListener('beforeunload', onLeave);
  addEventListener('resize', preview);

  q('.warn-close').addEventListener('click', close);
  el.querySelector('[data-satellite]')?.addEventListener('click', () => {
    close();
    info.promo?.();
  });
  go.addEventListener('click', () => {
    if (abort) abort.abort();
    else if (url) {
      const a = document.createElement('a');
      a.href = url;
      a.download = `${info.name}.${ext}`;
      a.click();
    } else void run();
  });
  second.addEventListener('click', () => {
    stage('form');
    sync();
    preview();
  });
  form.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-seg] button');
    if (!b) return;
    settings.type = b.dataset.v as Settings['type'];
    sync();
  });
  form.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    const gif = isGif();
    if (t.dataset.length !== undefined) seconds = +t.value;
    else if (t.dataset.check) (settings as Record<string, unknown>)[t.dataset.check] = (t as HTMLInputElement).checked;
    else if (t.dataset.pick) {
      const k = t.dataset.pick === 'size' && gif ? 'gifSize' : t.dataset.pick === 'fps' && gif ? 'gifFps' : t.dataset.pick;
      const all = settings as Record<string, unknown>;
      all[k] = typeof all[k] === 'number' ? +t.value : t.value;
    }
    sync();
    if (t.dataset.check === 'warnings') void warnings();
    if (t.dataset.pick === 'shape' || (t.dataset.check && t.dataset.check !== 'ray')) preview();
  });

  // (not modal, so the desktop window's own buttons keep working)
  el.show();
  stage('form');
  sync();
  preview();
  if (settings.warnings) void warnings();
  // (a map still coming in, as when it has just switched from Photoreal: shown again once it's there)
  if (!host.loaded())
    void (async () => {
      for (let i = 0; i < 80 && isOpen && !host.loaded(); i++) await new Promise((r) => setTimeout(r, 250));
      preview();
    })();
}
