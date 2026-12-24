// Weather streamers' buttons beside the search box, shown only while they are live, and the
// floating window their stream plays in. Who is live comes from /streams.json
// (electron/streams.js); without that endpoint there are simply no buttons.
import type { LiveStream } from '../../electron/streams.js';
import { streamPlayer, type StreamPlayer } from './streamPlayer.ts';

const POLL = 2 * 60_000;
const FRAME = 36 + 40; // the window's title bar and controls, px (as in style.css)
const MIN_W = 260;
const KEY = 'wxer.streams';

interface Place {
  x: number;
  y: number;
  w: number;
}
const places: Record<string, Place> = (() => {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}');
  } catch {
    return {};
  }
})();
const savePlaces = () => {
  try {
    localStorage.setItem(KEY, JSON.stringify(places));
  } catch {
    /* private mode: the window just opens at its usual spot */
  }
};

const heightFor = (w: number) => FRAME + (w * 9) / 16;
/** under the desktop app's own title bar, which stays reachable */
const topEdge = () => {
  const s = getComputedStyle(document.documentElement);
  return parseFloat(s.getPropertyValue('--tbar-off')) > 0 ? parseFloat(s.getPropertyValue('--tbar-h')) : 0;
};
function fit(p: Place): Place {
  const top = topEdge();
  const w = Math.max(MIN_W, Math.min(p.w, innerWidth, ((innerHeight - top - FRAME) * 16) / 9));
  return { w, x: Math.max(0, Math.min(p.x, innerWidth - w)), y: Math.max(top, Math.min(p.y, innerHeight - heightFor(w))) };
}

const open = new Map<string, StreamWindow>();
let front = 40; // (above the panels, below the right-click menu)

class StreamWindow {
  readonly el = document.createElement('section');
  private place: Place;
  private player: StreamPlayer;

  constructor(
    private s: LiveStream,
    private onClose: () => void,
  ) {
    const w = Math.min(480, innerWidth - 24);
    this.place = fit(places[s.id] ?? { w, x: innerWidth > 640 ? 92 + open.size * 32 : 12, y: (innerWidth > 640 ? 120 : 70) + open.size * 44 });

    const el = this.el;
    el.className = 'stream-win';
    el.setAttribute('aria-label', `${s.name} live stream`);
    const head = document.createElement('div');
    head.className = 'stream-head';
    const name = document.createElement('span');
    name.className = 'stream-name';
    name.textContent = s.name;
    const link = document.createElement('a');
    link.href = `https://www.youtube.com/watch?v=${s.video}`;
    link.target = '_blank';
    link.rel = 'noopener';
    link.title = 'Open on YouTube';
    link.setAttribute('aria-label', link.title);
    link.innerHTML = '<svg viewBox="0 0 24 24"><path d="M14 5h5v5M19 5l-8 8M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4" /></svg>';
    const close = document.createElement('button');
    close.type = 'button';
    close.title = 'Close';
    close.setAttribute('aria-label', `Close ${s.name}`);
    close.innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7 7 17" /></svg>';
    close.onclick = () => this.close();
    head.append(name, link, close);

    this.player = streamPlayer(s.video, s.name, el);
    el.append(head, this.player.frame, this.player.bar);

    this.drag(head, (p, dx, dy) => ({ ...p, x: p.x + dx, y: p.y + dy }));
    // every corner resizes; the picture keeps its 16:9, and the opposite corner stays put
    for (const c of ['nw', 'ne', 'sw', 'se']) {
      const grip = document.createElement('div');
      grip.className = `stream-grip at-${c}`;
      const west = c[1] === 'w', north = c[0] === 'n';
      this.drag(grip, (p, dx, dy) => {
        const byX = west ? -dx : dx, byY = ((north ? -dy : dy) * 16) / 9;
        const right = p.x + p.w, bottom = p.y + heightFor(p.w);
        const maxW = Math.min(west ? right : innerWidth - p.x, (((north ? bottom - topEdge() : innerHeight - p.y) - FRAME) * 16) / 9);
        const w = Math.max(MIN_W, Math.min(maxW, p.w + (Math.abs(byX) > Math.abs(byY) ? byX : byY)));
        return { w, x: west ? right - w : p.x, y: north ? bottom - heightFor(w) : p.y };
      });
      el.append(grip);
    }
    el.addEventListener('pointerdown', () => this.raise());
    this.raise();
    this.layout();
    document.body.append(el);
    this.player.start();
  }

  private raise() {
    if (+this.el.style.zIndex === front) return;
    // (kept under 50, the right-click menu's level)
    if (front >= 48) {
      front = 40;
      for (const w of open.values()) w.el.style.zIndex = '40';
    }
    this.el.style.zIndex = String(++front);
  }

  layout() {
    this.place = fit(this.place);
    const { x, y, w } = this.place;
    Object.assign(this.el.style, { left: `${x}px`, top: `${y}px`, width: `${w}px` });
  }

  private drag(handle: HTMLElement, move: (from: Place, dx: number, dy: number) => Place) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button || (e.target as HTMLElement).closest('a, button')) return;
      e.preventDefault();
      const from = this.place, x0 = e.clientX, y0 = e.clientY;
      handle.setPointerCapture(e.pointerId);
      document.body.classList.add('stream-moving');
      const onMove = (m: PointerEvent) => {
        this.place = move(from, m.clientX - x0, m.clientY - y0);
        this.layout();
      };
      const end = () => {
        handle.removeEventListener('pointermove', onMove);
        document.body.classList.remove('stream-moving');
        places[this.s.id] = this.place;
        savePlaces();
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('lostpointercapture', end, { once: true });
    });
  }

  close() {
    this.player.stop();
    this.el.remove();
    this.onClose();
  }
}

/** `now()`: who's live, for the menu strip */
export function initStreams(bar: HTMLElement) {
  let live: LiveStream[] = [];

  const mark = () => {
    for (const b of bar.querySelectorAll<HTMLElement>('button')) b.setAttribute('aria-pressed', String(open.has(b.dataset.id!)));
  };
  const toggle = (s: LiveStream) => {
    const w = open.get(s.id);
    if (w) return w.close();
    open.set(
      s.id,
      new StreamWindow(s, () => {
        open.delete(s.id);
        mark();
      }),
    );
    mark();
  };
  const render = () => {
    bar.replaceChildren(
      ...live.map((s) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'stream-btn';
        b.dataset.id = s.id;
        b.title = `${s.name} is live`;
        b.setAttribute('aria-label', b.title);
        // (initials until, or unless, the picture loads)
        b.textContent = s.name.split(' ').slice(0, 2).map((x) => x[0]).join('');
        if (s.logo) {
          const img = new Image();
          img.alt = '';
          img.referrerPolicy = 'no-referrer';
          img.onload = () => b.replaceChildren(img);
          img.src = s.logo;
        }
        b.onclick = () => toggle(s);
        return b;
      }),
    );
    mark();
  };

  const poll = async () => {
    if (document.hidden) return;
    try {
      const r = await fetch('/streams.json');
      if (!r.ok) return;
      const next = (await r.json()) as LiveStream[];
      if (JSON.stringify(next) === JSON.stringify(live)) return;
      live = next;
      render();
    } catch {
      /* no endpoint (a static host) or a hiccup: leave the buttons as they are */
    }
  };
  poll();
  setInterval(poll, POLL);
  document.addEventListener('visibilitychange', poll);
  addEventListener('resize', () => open.forEach((w) => w.layout()));
  return { now: () => live.map((s) => ({ name: s.name, on: open.has(s.id), toggle: () => toggle(s) })) };
}
