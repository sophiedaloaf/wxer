import { defineConfig, type Connect, type Plugin } from 'vite';
import { execFileSync } from 'node:child_process';
import { liveStreams } from './electron/streams.js';

// Live flights: adsb.fi's open data API doesn't send CORS headers, so the browser can't
// call it directly. The dev and preview servers forward /adsb to it; a static
// deployment needs the same forward (see the README).
const adsb = {
  '/adsb': {
    target: 'https://opendata.adsb.fi',
    changeOrigin: true,
    rewrite: (p: string) => p.replace(/^\/adsb/, ''),
  },
};

// Which streamers are live: read from YouTube on the server side (electron/streams.js).
const streams = (): Plugin => {
  const use = (s: { middlewares: Connect.Server }) => {
    s.middlewares.use('/streams.json', async (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(await liveStreams()));
    });
  };
  return { name: 'wxer-streams', configureServer: use, configurePreviewServer: use };
};

// Which version this is (Help shows it): the last commit, and a + if there's more on top of it
const git = (...args: string[]) => {
  try {
    return execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
};
const version = `${git('log', '-1', '--format=%h, %cs') || 'unknown'}${git('status', '--porcelain', '-uno') ? ' +' : ''}`;

export default defineConfig({
  define: { __VERSION__: JSON.stringify(version) },
  plugins: [streams()],
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['maplibre-gl'] },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
  // hosts besides localhost the dev and preview servers answer to
  server: { proxy: adsb, allowedHosts: ['radar.thelts.net'] },
  preview: { proxy: adsb, allowedHosts: ['radar.thelts.net'] },
});
