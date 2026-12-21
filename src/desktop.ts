// The desktop (Electron) title bar. In a browser this does nothing.
//
// The window has no system frame, so this draws a slim glass strip across the top: the
// map runs on underneath it, frosted like the floating islands. It is the window's drag
// handle (double-click zooms/maximises, as the system's does), carries the window title
// and a UTC clock, and on Windows and Linux its own minimise / maximise / close buttons.
// On macOS the real traffic lights sit inset at its left (placed by electron/main.js).
// It hides in full screen, and the islands move up into its place.

interface DesktopBridge {
  platform: string;
  minimize(): void;
  toggleMaximize(): void;
  toggleFullscreen(): void;
  close(): void;
  getState(): Promise<WinState>;
  onState(fn: (s: WinState) => void): () => void;
}
interface WinState {
  maximized: boolean;
  fullscreen: boolean;
  focused: boolean;
}

const bridge = (window as unknown as { wxerDesktop?: DesktopBridge }).wxerDesktop;

export const isDesktop = !!bridge;

const ICONS = {
  min: '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0.5 5h9" /></svg>',
  max: '<svg viewBox="0 0 10 10" aria-hidden="true"><rect x="0.5" y="0.5" width="9" height="9" rx="1.2" /></svg>',
  restore:
    '<svg viewBox="0 0 10 10" aria-hidden="true"><rect x="0.5" y="2.5" width="7" height="7" rx="1.1" /><path d="M2.5 2.5V1.6c0-.6.5-1.1 1.1-1.1h4.8c.6 0 1.1.5 1.1 1.1v4.8c0 .6-.5 1.1-1.1 1.1h-.9" /></svg>',
  close: '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0.8 0.8l8.4 8.4M9.2 0.8l-8.4 8.4" /></svg>',
};

function mount(b: DesktopBridge) {
  const root = document.documentElement;
  const mac = b.platform === 'darwin';
  root.classList.add('desktop', mac ? 'desktop-mac' : 'desktop-win');

  const bar = document.createElement('div');
  bar.className = 'titlebar';
  bar.innerHTML = `
    <div class="tbar-left">
      <span class="tbar-name">WXER</span>
    </div>
    <div class="tbar-title" id="tbar-title"></div>
    <div class="tbar-right">
      <span class="tbar-clock" id="tbar-clock" title="Coordinated Universal Time"></span>
      ${
        mac
          ? ''
          : `<div class="tbar-ctl">
        <button type="button" data-a="min" title="Minimize">${ICONS.min}</button>
        <button type="button" data-a="max" title="Maximize">${ICONS.max}</button>
        <button type="button" data-a="close" class="close" title="Close">${ICONS.close}</button>
      </div>`
      }
    </div>`;
  document.body.prepend(bar);

  // window title: the document's, minus the app name the bar already shows
  const titleEl = bar.querySelector<HTMLElement>('#tbar-title')!;
  const syncTitle = () => {
    titleEl.textContent = document.title.replace(/^WXER\s*[—–-]\s*/, '');
  };
  syncTitle();
  const titleNode = document.querySelector('title');
  if (titleNode) new MutationObserver(syncTitle).observe(titleNode, { childList: true, characterData: true, subtree: true });

  // UTC clock, ticking on the second
  const clock = bar.querySelector<HTMLElement>('#tbar-clock')!;
  const tick = () => {
    const d = new Date();
    clock.textContent = `${d.toISOString().slice(11, 19)}Z`;
    setTimeout(tick, 1000 - (Date.now() % 1000) + 5);
  };
  tick();

  // window controls
  const maxBtn = bar.querySelector<HTMLButtonElement>('[data-a="max"]');
  bar.querySelector('.tbar-ctl')?.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a;
    if (a === 'min') b.minimize();
    else if (a === 'max') b.toggleMaximize();
    else if (a === 'close') b.close();
  });

  const apply = (s: WinState) => {
    root.classList.toggle('win-max', s.maximized);
    root.classList.toggle('win-full', s.fullscreen);
    root.classList.toggle('win-blur', !s.focused);
    if (maxBtn) {
      maxBtn.innerHTML = s.maximized ? ICONS.restore : ICONS.max;
      maxBtn.title = s.maximized ? 'Restore' : 'Maximize';
    }
  };
  b.onState(apply);
  b.getState().then(apply, () => {});

  // F11 toggles full screen on Windows/Linux, as browsers do (macOS has ⌃⌘F built in)
  if (!mac)
    window.addEventListener('keydown', (e) => {
      if (e.key === 'F11') {
        e.preventDefault();
        b.toggleFullscreen();
      }
    });
}

if (bridge) {
  if (document.body) mount(bridge);
  else document.addEventListener('DOMContentLoaded', () => mount(bridge), { once: true });
}
