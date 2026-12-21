import { defineConfig } from 'vite';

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

export default defineConfig({
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['maplibre-gl'] },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
  server: { proxy: adsb },
  preview: { proxy: adsb },
});
