// Which of the weather streamers are live on YouTube, for the page's stream buttons.
// YouTube's pages send no CORS headers and run to 1.5 MB, so the server side reads them
// and answers /streams.json with the few facts needed. Used by the desktop app's app://
// scheme (main.js) and by the Vite dev and preview servers (vite.config.ts).
const CHANNELS = [
  { id: 'ryan', name: "Ryan Hall, Y'all", handle: 'RyanHallYall' },
  { id: 'max', name: 'Max Velocity', handle: 'MaxVelocityWX' },
];
const FRESH = 60_000; // however many pages are open, YouTube is asked once a minute at most
const KEEP = 10 * 60_000; // a failed check keeps the last answer this long

/** channel id → { at: last good answer, stream: what it was (null: not live) } */
const known = new Map();
let checkedAt = 0;
let checking = null;

/** @youtube.com/@handle/live is the live video's own page, or the channel's when off air */
export function parseLive(html) {
  if (!/"isLiveNow":true/.test(html)) return null; // (also a stream only scheduled)
  const video = /<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/.exec(html)?.[1];
  if (!video) return null;
  const owner = html.indexOf('"videoOwnerRenderer":{');
  const logo = owner < 0 ? '' : (/https:\/\/yt3\.[\w.]+\/[^"\\]+/.exec(html.slice(owner, owner + 600))?.[0] ?? '');
  return { video, logo: logo.replace(/=s\d+-/, '=s176-') };
}

async function check(fetchFn) {
  await Promise.all(
    CHANNELS.map(async (c) => {
      try {
        const r = await fetchFn(`https://www.youtube.com/@${c.handle}/live`, {
          headers: { 'accept-language': 'en-US,en', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36' },
          signal: AbortSignal.timeout(15_000),
        });
        if (!r.ok) throw new Error(String(r.status));
        const live = parseLive(await r.text());
        known.set(c.id, { at: Date.now(), stream: live && { id: c.id, name: c.name, ...live } });
      } catch {
        if (Date.now() - (known.get(c.id)?.at ?? 0) > KEEP) known.delete(c.id);
      }
    }),
  );
  checkedAt = Date.now();
}

/** the channels live now: [{ id, name, video, logo }] */
export async function liveStreams(fetchFn = fetch) {
  if (Date.now() - checkedAt > FRESH) await (checking ??= check(fetchFn).finally(() => (checking = null)));
  return CHANNELS.map((c) => known.get(c.id)?.stream).filter(Boolean);
}
