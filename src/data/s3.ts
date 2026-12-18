// Access to the Unidata NEXRAD Level III archive on AWS (public, CORS-enabled).
// Keys look like DMX_N0B_2026_12_18_01_23_08.

import { PRODUCTS } from '../level3/products.ts';

export const BUCKET = 'https://unidata-nexrad-level3.s3.amazonaws.com';

export interface Scan {
  key: string;
  time: number; // epoch ms (UTC)
  url: string;
}

function dayPrefix(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}_${p(d.getUTCMonth() + 1)}_${p(d.getUTCDate())}`;
}

function keyTime(key: string): number {
  const m = key.match(/_(\d{4})_(\d{2})_(\d{2})_(\d{2})_(\d{2})_(\d{2})$/);
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

async function listKeys(prefix: string, startAfter?: string, signal?: AbortSignal): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ 'list-type': '2', prefix });
    if (token) q.set('continuation-token', token);
    else if (startAfter) q.set('start-after', startAfter);
    const res = await fetch(`${BUCKET}/?${q}`, { signal });
    if (!res.ok) throw new Error(`S3 list failed: ${res.status}`);
    const xml = await res.text();
    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1]);
    const t = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
    if (!t) break;
    token = t[1];
  }
  return keys;
}

/** S3 uses 3-letter ids: KDMX -> DMX, TJUA -> JUA, PHKI -> HKI */
export function siteKey(icao: string): string {
  return icao.length === 4 ? icao.slice(1) : icao;
}

/** List scans for a site/product in [start, end]. */
export async function listScans(
  icao: string,
  product: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Scan[]> {
  const site = siteKey(icao);
  const days: Date[] = [];
  const d0 = new Date(start);
  d0.setUTCHours(0, 0, 0, 0);
  for (let t = d0.getTime(); t <= end; t += 86400000) days.push(new Date(t));
  const out: Scan[] = [];
  const lists = await Promise.all(
    days.map((d) => {
      const prefix = `${site}_${product}_${dayPrefix(d)}`;
      // Skip ahead within the day to the start hour to keep listings small.
      const startAfter =
        d.getTime() <= start && start - d.getTime() > 3600000
          ? `${prefix}_${String(new Date(start - 600000).getUTCHours()).padStart(2, '0')}`
          : undefined;
      return listKeys(prefix, startAfter, signal);
    }),
  );
  for (const keys of lists) {
    for (const key of keys) {
      const time = keyTime(key);
      if (time >= start && time <= end) out.push({ key, time, url: `${BUCKET}/${key}` });
    }
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

/** Which catalog products have scans for this site in the 3 hours before `at`. */
export async function availableProducts(icao: string, at: number, signal?: AbortSignal): Promise<Set<string>> {
  const site = siteKey(icao);
  const since = new Date(at - 3 * 3600000);
  const p2 = (n: number) => String(n).padStart(2, '0');
  const stamp = `${dayPrefix(since)}_${p2(since.getUTCHours())}_${p2(since.getUTCMinutes())}`;
  const found = new Set<string>();
  await Promise.all(
    PRODUCTS.map(async (p) => {
      const q = new URLSearchParams({
        'list-type': '2',
        prefix: `${site}_${p.id}_`,
        'start-after': `${site}_${p.id}_${stamp}`,
        'max-keys': '1',
      });
      try {
        const res = await fetch(`${BUCKET}/?${q}`, { signal });
        const xml = await res.text();
        const key = xml.match(/<Key>([^<]+)<\/Key>/)?.[1];
        if (key && keyTime(key) <= at + 600000) found.add(p.id);
      } catch {
        /* ignore */
      }
    }),
  );
  return found;
}
