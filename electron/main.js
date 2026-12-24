// WXER desktop shell. The window has no system frame: the page draws its own glass
// title bar (src/desktop.ts), with the macOS traffic lights inset into it and custom
// window controls on Windows and Linux.
//
// Production loads the built app from dist/ over a private app:// scheme rather than
// file://, so absolute paths (/amtrak/…, /textures/…) resolve, localStorage persists,
// and the page has a real origin for CORS. The scheme also stands in for the Vite proxy:
// /adsb/* is forwarded to adsb.fi, whose API sends no CORS headers.
import { app, BrowserWindow, ipcMain, net, protocol, session, shell, screen } from 'electron';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { liveStreams } from './streams.js';
import { startStats, stopStats, readStats } from './stats.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, '..', 'dist');
const DEV_URL = process.env.VITE_DEV_SERVER_URL;
const isMac = process.platform === 'darwin';
// height of the page's title bar; the traffic lights are centred in it
const BAR = 34;

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

// ---------- window state (size, position, maximised) survives restarts ----------
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    // only reuse a position that is still on a connected display
    const onScreen = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return s.x >= a.x - 50 && s.y >= a.y - 50 && s.x < a.x + a.width - 100 && s.y < a.y + a.height - 100;
    });
    return onScreen ? s : { width: s.width, height: s.height, maximized: s.maximized };
  } catch {
    return { width: 1440, height: 900 };
  }
}
function saveState(win) {
  try {
    const b = win.getNormalBounds();
    fs.writeFileSync(stateFile(), JSON.stringify({ ...b, maximized: win.isMaximized() }));
  } catch {
    /* not worth failing over */
  }
}

function createWindow() {
  const st = loadState();
  const win = new BrowserWindow({
    x: st.x,
    y: st.y,
    width: st.width ?? 1440,
    height: st.height ?? 900,
    minWidth: 760,
    minHeight: 520,
    show: false,
    backgroundColor: '#121212',
    title: 'WXER',
    // (the packaged app has the icon built in)
    ...(app.isPackaged ? {} : { icon: path.join(here, '..', 'build', 'icon.png') }),
    ...(isMac
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: Math.round(BAR / 2 - 7) } }
      : { frame: false }),
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // the radar keeps animating while the window is in the background
      backgroundThrottling: false,
    },
  });
  if (st.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());

  // tell the title bar about state it can't see from inside the page
  const send = () => {
    if (win.isDestroyed()) return;
    win.webContents.send('win:state', {
      maximized: win.isMaximized(),
      fullscreen: win.isFullScreen(),
      focused: win.isFocused(),
    });
  };
  for (const ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'focus', 'blur', 'restore'])
    win.on(ev, send);
  win.webContents.on('did-finish-load', send);
  let saveT;
  for (const ev of ['resize', 'move']) win.on(ev, () => {
    clearTimeout(saveT);
    saveT = setTimeout(() => saveState(win), 400);
  });
  win.on('close', () => saveState(win));

  // links to other sites (attribution, NWS pages…) open in the system browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    const own = DEV_URL ? url.startsWith(DEV_URL) : url.startsWith('app://');
    if (!own) {
      e.preventDefault();
      if (/^https?:/.test(url)) shell.openExternal(url);
    }
  });

  win.loadURL(DEV_URL ?? 'app://wxer/index.html');
  return win;
}

// ---------- title bar controls ----------
const winOf = (e) => BrowserWindow.fromWebContents(e.sender);
ipcMain.on('win:minimize', (e) => winOf(e)?.minimize());
ipcMain.on('win:toggle-maximize', (e) => {
  const w = winOf(e);
  if (!w) return;
  if (w.isFullScreen()) w.setFullScreen(false);
  else if (w.isMaximized()) w.unmaximize();
  else w.maximize();
});
ipcMain.on('win:close', (e) => winOf(e)?.close());
ipcMain.on('win:fullscreen', (e) => {
  const w = winOf(e);
  if (w) w.setFullScreen(!w.isFullScreen());
});
ipcMain.handle('win:state', (e) => {
  const w = winOf(e);
  return { maximized: !!w?.isMaximized(), fullscreen: !!w?.isFullScreen(), focused: !!w?.isFocused() };
});

// ---------- the render dialog's graphs ----------
ipcMain.on('stats:start', startStats);
ipcMain.on('stats:stop', stopStats);
ipcMain.handle('stats:read', readStats);
app.on('will-quit', stopStats);

// ---------- app:// — the built app, plus the adsb.fi forward ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};
function serveApp() {
  protocol.handle('app', async (req) => {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/adsb/')) {
      const target = 'https://opendata.adsb.fi' + url.pathname.slice(5) + url.search;
      const r = await net.fetch(target, { headers: { accept: 'application/json' } });
      const h = new Headers(r.headers);
      h.set('access-control-allow-origin', '*');
      return new Response(r.body, { status: r.status, headers: h });
    }
    if (url.pathname === '/streams.json') return Response.json(await liveStreams((u, o) => net.fetch(u, o)));
    let p = decodeURIComponent(url.pathname);
    if (p === '/' || p === '') p = '/index.html';
    const file = path.normalize(path.join(DIST, p));
    // nothing outside dist/
    if (!file.startsWith(DIST + path.sep)) return new Response('Forbidden', { status: 403 });
    try {
      const body = await fs.promises.readFile(file);
      return new Response(body, {
        headers: { 'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream' },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

// YouTube's player refuses to run without a Referer, and Chromium sends none from app://
// pages. YouTube asks desktop apps to send their app id as one.
function identifyToYouTube() {
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['https://www.youtube.com/embed/*'] }, (d, done) => {
    done({ requestHeaders: { ...d.requestHeaders, Referer: 'https://app.wxer.radar/' } });
  });
}

app.whenReady().then(() => {
  if (!DEV_URL) {
    serveApp();
    identifyToYouTube();
  }
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});

