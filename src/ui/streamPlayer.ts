// Our own controls for a YouTube live stream: a bar under the picture, driving YouTube's
// player (its controls hidden) through the IFrame API. The bar sits beside the picture,
// never over it, as YouTube's terms ask.

/** the parts of YouTube's player used here */
interface YTPlayer {
  playVideo(): void;
  pauseVideo(): void;
  seekTo(s: number, allowSeekAhead: boolean): void;
  mute(): void;
  unMute(): void;
  setVolume(v: number): void;
  getCurrentTime(): number;
  getDuration(): number;
  destroy(): void;
  /** what the player last reported. (undocumented: read with fallbacks) */
  playerInfo?: { muted?: boolean; volume?: number; progressState?: { isAtLiveHead?: boolean; seekableStart?: number; seekableEnd?: number } };
}
interface YTApi {
  Player: new (el: HTMLIFrameElement, o: { events: { onReady(): void; onStateChange(e: { data: number }): void } }) => YTPlayer;
}
const PLAYING = 1, BUFFERING = 3;
const VOL_KEY = 'wxer.streamVolume';
const AT_LIVE = 15; // s behind the newest picture that still counts as live

let api: Promise<YTApi> | null = null;
function loadApi(): Promise<YTApi> {
  const w = window as unknown as { YT?: YTApi; onYouTubeIframeAPIReady?: () => void };
  return (api ??= new Promise<YTApi>((ok, fail) => {
    w.onYouTubeIframeAPIReady = () => ok(w.YT!);
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => {
      s.remove();
      api = null; // (the next window tries again)
      fail(new Error('YouTube API'));
    };
    document.head.append(s);
  }));
}

const svg = (d: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const ICON = {
  play: svg('<path class="fill" d="M8 5.5v13l10.5-6.5z" />'),
  pause: svg('<path d="M9 6v12M15 6v12" stroke-width="3" />'),
  back: svg('<path d="M5 12a7 7 0 1 0 2.2-5.1L4.5 9.5M4.5 5v4.5H9" />'),
  sound: svg('<path d="M4.5 9.5v5H8l4.5 4v-13L8 9.5zM16 9a4.2 4.2 0 0 1 0 6M18.5 6.5a7.8 7.8 0 0 1 0 11" />'),
  muted: svg('<path d="M4.5 9.5v5H8l4.5 4v-13L8 9.5zM16.5 9.5l5 5M21.5 9.5l-5 5" />'),
  full: svg('<path d="M4.5 9V4.5H9M15 4.5h4.5V9M19.5 15v4.5H15M9 19.5H4.5V15" />'),
};

const clock = (s: number) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};

export interface StreamPlayer {
  frame: HTMLIFrameElement;
  bar: HTMLElement;
  /** call once the frame is in the page */
  start(): void;
  stop(): void;
}

export function streamPlayer(video: string, name: string, win: HTMLElement): StreamPlayer {
  const src = (controls: 0 | 1) =>
    `https://www.youtube.com/embed/${video}?autoplay=1&playsinline=1&controls=${controls}&rel=0&iv_load_policy=3&enablejsapi=1&origin=${encodeURIComponent(location.origin)}`;
  const frame = document.createElement('iframe');
  frame.src = src(0);
  frame.title = `${name} live stream`;
  frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  frame.allowFullscreen = true;
  frame.referrerPolicy = 'strict-origin-when-cross-origin'; // (YouTube refuses players that send none)

  const bar = document.createElement('div');
  bar.className = 'stream-bar';
  const button = (cls: string, title: string, html: string, fn: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.innerHTML = html;
    b.onclick = fn;
    return b;
  };
  const relabel = (b: HTMLElement, title: string, html: string) => {
    if (b.title === title) return;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.innerHTML = html;
  };
  const range = (cls: string, label: string) => {
    const r = document.createElement('input');
    r.type = 'range';
    r.className = cls;
    r.setAttribute('aria-label', label);
    return r;
  };

  let player: YTPlayer | null = null;
  let playing = false;
  let muted = false;
  let volume = 100;
  let scrubbing = false;
  let timer = 0;
  try {
    volume = Math.min(100, Math.max(0, +(localStorage.getItem(VOL_KEY) ?? 100) || 0)) || 100;
  } catch {
    /* private mode */
  }

  const span = () => {
    const s = player?.playerInfo?.progressState;
    const now = player?.getCurrentTime() ?? 0;
    return { now, start: s?.seekableStart ?? 0, end: Math.max(now, s?.seekableEnd ?? player?.getDuration() ?? 0), head: s?.isAtLiveHead ?? false };
  };
  // The controls show what was asked for at once; the player's own report follows.
  const setPlaying = (on: boolean) => {
    playing = on;
    if (on) player?.playVideo();
    else player?.pauseVideo();
    show();
  };
  /** until when the position shown is the one asked for */
  let held = 0;
  const seek = (t: number) => {
    player?.seekTo(t, true);
    setPlaying(true);
    line.value = String(t);
    fill(line);
    showLive(+line.max - t, false);
    held = performance.now() + 1500;
  };

  const play = button('', 'Play', ICON.play, () => setPlaying(!playing));
  const back = button('', 'Back 10 seconds', ICON.back, () => {
    const s = span();
    seek(Math.max(s.start, s.now - 10));
  });
  const line = range('stream-seek', 'Position in the stream');
  const live = button('stream-live', '', 'LIVE', () => seek(span().end));
  const mute = button('', 'Mute', ICON.sound, () => {
    muted = !muted;
    if (muted) player?.mute();
    else player?.unMute();
    show();
  });
  const vol = range('stream-vol', 'Volume');
  vol.max = '100';
  const full = button('', 'Full screen', ICON.full, () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void win.requestFullscreen().catch(() => {});
  });
  full.hidden = !document.fullscreenEnabled; // (iPhones only let a video itself go full screen)
  bar.append(play, back, line, live, mute, vol, full);
  bar.inert = true; // until the player answers

  const fill = (r: HTMLInputElement) => r.style.setProperty('--at', `${((+r.value - +r.min) / (+r.max - +r.min || 1)) * 100}%`);
  const showLive = (behind: number, head: boolean) => {
    const on = head || behind < AT_LIVE;
    live.classList.toggle('on', on);
    live.textContent = on ? 'LIVE' : `−${clock(behind)}`;
    live.title = on ? 'Live' : 'Jump to live';
    live.setAttribute('aria-label', on ? 'Live' : `${clock(behind)} behind: jump to live`);
  };
  const show = () => {
    relabel(play, playing ? 'Pause' : 'Play', playing ? ICON.pause : ICON.play);
    relabel(mute, muted ? 'Unmute' : 'Mute', muted ? ICON.muted : ICON.sound);
    vol.value = String(muted ? 0 : volume);
    fill(vol);
    if (scrubbing || !player || performance.now() < held) return;
    const s = span();
    line.min = String(Math.floor(s.start));
    line.max = String(Math.ceil(s.end));
    const on = s.head || s.end - s.now < AT_LIVE;
    line.value = String(on ? Math.ceil(s.end) : s.now);
    fill(line);
    showLive(s.end - s.now, s.head);
  };

  // dragging the line shows how far back that is; letting go goes there
  line.addEventListener('input', () => {
    scrubbing = true;
    fill(line);
    showLive(+line.max - +line.value, false);
  });
  line.addEventListener('change', () => {
    scrubbing = false;
    seek(+line.value);
  });
  vol.addEventListener('input', () => {
    const v = +vol.value;
    muted = v === 0;
    if (muted) player?.mute();
    else {
      volume = v;
      player?.unMute();
      player?.setVolume(v);
      try {
        localStorage.setItem(VOL_KEY, String(v));
      } catch {
        /* private mode */
      }
    }
    show();
  });
  // (the map's shortcuts shouldn't also act on keys meant for these buttons)
  bar.addEventListener('keydown', (e) => e.stopPropagation());

  let stopped = false;
  return {
    frame,
    bar,
    start() {
      loadApi().then(
        (YT) => {
          if (stopped) return;
          const p = new YT.Player(frame, {
            events: {
              onReady: () => {
                if (stopped) return;
                player = p;
                p.setVolume(volume);
                muted = p.playerInfo?.muted ?? false;
                bar.inert = false;
                show();
                timer = window.setInterval(show, 500);
              },
              onStateChange: (e) => {
                playing = e.data === PLAYING || e.data === BUFFERING;
                show();
              },
            },
          });
        },
        () => {
          // the API is blocked: YouTube's own controls instead
          if (stopped) return;
          win.classList.add('plain');
          frame.src = src(1);
        },
      );
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
