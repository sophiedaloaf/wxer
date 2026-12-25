// Tornado warnings that say a tornado was OBSERVED (not only radar indicated), as they stood at
// a given moment, live or years back: from Iowa State's archive (IEM). The Clouds product uses
// them to keep a tornado down that radar alone can't vouch for (judge, src/level2/storms.ts).
//
// The tag is kept with each update of a warning, so it's asked for scan by scan: a warning
// often starts as radar indicated and is upgraded later. (Warnings before about 2013 have none.)

import type { Observed } from '../level2/storms.ts';

const kept = new Map<number, Promise<Observed[]>>();
let last: Promise<unknown> = Promise.resolve();

/** those in force at a time, to the minute; rejects if the archive can't be reached */
export function observedTornadoes(t: number): Promise<Observed[]> {
  const key = Math.floor(t / 60000);
  let p = kept.get(key);
  if (!p) {
    // (one at a time, and once more if it fails: the archive turns away a burst of them)
    p = last.then(() => ask(key * 60000).catch(() => new Promise((r) => setTimeout(r, 1500)).then(() => ask(key * 60000))));
    last = p.catch(() => {});
    kept.set(key, p);
    p.catch(() => kept.delete(key));
    if (kept.size > 200) kept.delete(kept.keys().next().value!);
  }
  return p;
}

async function ask(t: number): Promise<Observed[]> {
  const r = await fetch(`https://mesonet.agron.iastate.edu/geojson/sbw.geojson?ts=${new Date(t).toISOString().slice(0, 19)}Z`, { signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`warnings ${r.status}`);
  const j = (await r.json()) as GeoJSON.FeatureCollection;
  return j.features.flatMap(({ geometry: g, properties: p }): Observed[] => {
    if (p?.phenomena !== 'TO' || p.significance !== 'W' || !/OBSERVED/i.test(p.tornadotag ?? '')) return [];
    const polys = g?.type === 'MultiPolygon' ? g.coordinates : g?.type === 'Polygon' ? [g.coordinates] : [];
    return [{ rings: polys.map((q) => q[0] as [number, number][]), damage: p.is_emergency || /CATASTROPHIC/i.test(p.damagetag ?? '') ? 2 : /CONSIDERABLE/i.test(p.damagetag ?? '') ? 1 : 0 }];
  });
}
