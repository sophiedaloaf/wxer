// The NWS posts panel. National: the National Weather Service's own Bluesky account, whose
// posts are open to read, drawn here. Local office: its headlines (api.weather.gov) and its
// Facebook page, in Facebook's own embed (the offices post there and on X, which shows
// nothing without an account). The embed loads only when that tab is opened.

import OFFICES from '../data/offices.json';
import { el } from './warningText.ts';

/** name, Facebook page, and 1 where Facebook's embed leaves the page's posts out */
const offices = OFFICES as unknown as Record<string, [string, string, number?]>;
const ACCOUNT = 'nws.noaa.gov';
const FEED = `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${ACCOUNT}&filter=posts_no_replies&limit=20`;
const POLL = 5 * 60_000;
const KEY = 'wxer.feed';

interface Facet {
  index: { byteStart: number; byteEnd: number };
  features: { $type: string; uri?: string }[];
}
interface Embed {
  $type: string;
  images?: { thumb: string; alt: string; aspectRatio?: { width: number; height: number } }[];
  external?: { uri: string; title: string; description: string; thumb?: string };
  thumbnail?: string;
  alt?: string;
  media?: Embed;
}
interface Post {
  uri: string;
  author: { handle: string; displayName?: string; avatar?: string };
  record: { text: string; createdAt: string; facets?: Facet[] };
  embed?: Embed;
}

const web = (u: string) => /^https?:\/\//i.test(u);
function link(href: string, cls: string, text = '', ...kids: Node[]): HTMLElement {
  const a = el('a', cls, text, ...kids) as HTMLAnchorElement;
  if (web(href)) a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}
function ago(iso: string): string {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (m < 60) return `${m} min ago`;
  if (m < 24 * 60) return `${Math.round(m / 60)} hr ago`;
  return new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' });
}
/** the text with its links (their places are given in UTF-8 bytes) */
function words(r: Post['record']): HTMLElement {
  const p = el('p', 'post-text');
  const bytes = new TextEncoder().encode(r.text);
  const cut = (a: number, b?: number) => new TextDecoder().decode(bytes.slice(a, b));
  let at = 0;
  for (const f of [...(r.facets ?? [])].sort((a, b) => a.index.byteStart - b.index.byteStart)) {
    const uri = f.features.find((x) => x.uri)?.uri;
    if (!uri || f.index.byteStart < at) continue;
    p.append(cut(at, f.index.byteStart), link(uri, '', cut(f.index.byteStart, f.index.byteEnd)));
    at = f.index.byteEnd;
  }
  p.append(cut(at));
  return p;
}
function picture(src: string, alt: string, ratio?: { width: number; height: number }): HTMLImageElement {
  const i = new Image();
  i.loading = 'lazy';
  i.alt = alt;
  if (ratio) i.style.aspectRatio = `${ratio.width} / ${ratio.height}`;
  i.src = src;
  return i;
}
function drawPost(p: Post): HTMLElement {
  const url = `https://bsky.app/profile/${p.author.handle}/post/${p.uri.split('/').pop()}`;
  const when = el('time', '', ago(p.record.createdAt)) as HTMLTimeElement;
  when.dateTime = p.record.createdAt;
  when.title = new Date(p.record.createdAt).toLocaleString();
  const head = el('div', 'post-head', '', el('b', '', p.author.displayName || p.author.handle), when);
  if (p.author.avatar) head.prepend(picture(p.author.avatar, ''));
  const box = el('article', 'post', '', head, words(p.record));
  const e = p.embed?.media ?? p.embed;
  if (e?.images?.length) {
    const pics = el('div', e.images.length > 1 ? 'post-pics many' : 'post-pics');
    for (const i of e.images) pics.append(link(url, '', '', picture(i.thumb, i.alt, e.images.length > 1 ? undefined : i.aspectRatio)));
    box.append(pics);
  } else if (e?.external) {
    const card = link(e.external.uri, 'post-card', '', el('b', '', e.external.title || e.external.uri), el('span', '', e.external.description));
    if (e.external.thumb) card.prepend(picture(e.external.thumb, ''));
    box.append(card);
  } else if (e?.thumbnail) box.append(el('div', 'post-pics', '', link(url, 'post-video', '', picture(e.thumbnail, e.alt || 'Video'))));
  box.append(link(url, 'post-open', 'Open on Bluesky'));
  return box;
}

interface Saved {
  tab?: 'national' | 'local';
  office?: string;
  seen?: string;
}

export function initFeed(pane: HTMLElement, dot: HTMLElement, centre: () => { lat: number; lng: number }): { shown(on: boolean): void } {
  let keep: Saved = {};
  try {
    keep = JSON.parse(localStorage.getItem(KEY) ?? '{}') ?? {};
  } catch {
    /* start afresh */
  }
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(keep));
    } catch {
      /* private mode */
    }
  };
  const $ = (s: string) => pane.querySelector<HTMLElement>(s)!;
  const body = $('.feed-body'), tabs = $('.feed-tabs'), pick = $('.feed-office') as HTMLSelectElement, again = $('.feed-refresh');
  let on = false;
  let posts: Post[] | null = null;
  let turn = 0;

  pick.append(new Option('Office nearest the map', ''));
  for (const [id, [name]] of Object.entries(offices).sort((a, b) => a[1][0].localeCompare(b[1][0]))) pick.append(new Option(name, id));
  if (keep.office && offices[keep.office]) pick.value = keep.office;

  const say = (text: string) => body.replaceChildren(el('p', 'feed-note', text));
  const local = () => keep.tab === 'local';

  /** the newest posts; the dot on the button marks ones not seen yet */
  const poll = async () => {
    try {
      const r = await fetch(FEED);
      if (!r.ok) throw new Error(`Bluesky answered ${r.status}`);
      const got = ((await r.json()) as { feed: { post: Post }[] }).feed.map((x) => x.post);
      const changed = !posts || got[0]?.uri !== posts[0]?.uri;
      posts = got;
      if (on && !local() && changed) national();
      mark();
    } catch (e) {
      console.warn('NWS posts', e);
      if (on && !local() && !posts) say("The posts didn't load. Refresh to try again.");
    }
  };
  const newest = () => posts?.reduce((m, p) => (p.record.createdAt > m ? p.record.createdAt : m), '') ?? '';
  const mark = () => {
    const n = newest();
    if (n && (!keep.seen || (on && !local()))) {
      keep.seen = n;
      save();
    }
    dot.classList.toggle('hidden', !n || n <= (keep.seen ?? ''));
  };
  const national = () => {
    if (!posts) return say('Loading posts…');
    body.replaceChildren(...posts.map(drawPost));
  };

  const office = async () => {
    const mine = ++turn;
    let id = pick.value;
    if (!id) {
      say('Finding the office…');
      const { lat, lng } = centre();
      try {
        const r = await fetch(`https://api.weather.gov/points/${lat.toFixed(4)},${lng.toFixed(4)}`);
        if (r.ok) id = ((await r.json()) as { properties: { cwa: string } }).properties.cwa;
      } catch {
        /* below */
      }
      if (mine !== turn || !on || !local()) return;
      if (!offices[id]) return say('No NWS office covers the middle of the map. Pick one above, or move the map and refresh.');
    }
    const [name, page, bare] = offices[id];
    const url = `https://www.facebook.com/${page}`;
    const news = el('div', 'feed-news');
    const w = Math.max(180, Math.min(500, Math.floor(body.clientWidth)));
    const h = bare ? 71 : 620;
    const frame = el('iframe', 'feed-fb') as HTMLIFrameElement;
    frame.title = `NWS ${name} on Facebook`;
    frame.width = String(w);
    frame.height = String(h);
    frame.src = `https://www.facebook.com/plugins/page.php?${new URLSearchParams({ href: url, tabs: 'timeline', width: String(w), height: String(h), small_header: 'true', adapt_container_width: 'true', hide_cover: 'true' })}`;
    body.replaceChildren(el('h3', 'feed-name', `NWS ${name}`), news, frame);
    if (bare) body.append(el('p', 'feed-note', "This office's page doesn't show its posts outside Facebook."));
    body.append(link(url, 'post-open', 'Open on Facebook'));
    try {
      const r = await fetch(`https://api.weather.gov/offices/${id}/headlines`);
      const list = ((await r.json()) as { '@graph'?: { title: string; link: string }[] })['@graph'] ?? [];
      if (mine === turn) news.replaceChildren(...list.slice(0, 5).map((x) => link(x.link, '', x.title)));
    } catch {
      /* the page is the main thing */
    }
  };

  const draw = () => {
    turn++;
    for (const b of tabs.querySelectorAll<HTMLElement>('button')) {
      const active = (b.dataset.v === 'local') === local();
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    }
    pick.classList.toggle('hidden', !local());
    if (!on) return;
    if (local()) office();
    else {
      national();
      if (!posts) poll();
    }
    mark();
  };
  tabs.addEventListener('click', (e) => {
    const v = (e.target as HTMLElement).closest<HTMLElement>('button')?.dataset.v as Saved['tab'];
    if (!v || v === (keep.tab ?? 'national')) return;
    keep.tab = v;
    save();
    draw();
  });
  pick.addEventListener('change', () => {
    keep.office = pick.value || undefined;
    save();
    draw();
  });
  again.addEventListener('click', () => {
    if (!local()) posts = null;
    draw();
  });
  poll();
  setInterval(() => document.hidden || poll(), POLL);

  return {
    shown(v) {
      if (v === on) return;
      on = v;
      if (on) draw();
      else {
        turn++;
        // (Facebook's page isn't left running behind a closed panel)
        if (local()) body.replaceChildren();
      }
    },
  };
}
