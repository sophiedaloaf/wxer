// The NWS forecast for a spot, in a dialog: the next 24 hours, then the week, a row per
// day and night that opens to the forecaster's full text. From api.weather.gov, whose
// forecasts are on a 2.5 km grid over the US and its territories.

import { el, openReader } from './warningText.ts';

interface Period {
  name: string;
  startTime: string;
  endTime: string;
  isDaytime: boolean;
  temperature: number;
  temperatureUnit: string;
  probabilityOfPrecipitation?: { value: number | null };
  windSpeed: string;
  windDirection: string;
  icon: string | null;
  shortForecast: string;
  detailedForecast: string;
}
interface Point {
  forecast: string | null;
  forecastHourly: string | null;
  timeZone: string;
  relativeLocation?: { properties: { city: string; state: string; distance: { value: number } } };
}

const API = 'https://api.weather.gov';
/** the spot has no NWS forecast (as opposed to the service not answering) */
class NoForecast extends Error {}

/** The service fails now and then on a first ask: try a second time. */
async function getJson<T>(url: string, signal: AbortSignal): Promise<T> {
  for (let go = 1; ; go++) {
    let status = 0;
    try {
      const r = await fetch(url, { signal, headers: { Accept: 'application/geo+json' } });
      if (r.ok) return ((await r.json()) as { properties: T }).properties;
      status = r.status;
    } catch (e) {
      if (signal.aborted || go > 1) throw e;
    }
    if (status === 404) throw new NoForecast();
    if (go > 1) throw new Error(`NWS answered ${status}`);
    await new Promise((r) => setTimeout(r, 900));
  }
}

// ---------- icons, by the NWS's condition codes ----------

const CLOUD = 'M7 17.5h9.5a3.7 3.7 0 0 0 .5-7.4A5.3 5.3 0 0 0 7 9.6a4 4 0 0 0 0 7.9z';
const CLOUD_UP = 'M7 14h9.5a3.5 3.5 0 0 0 .5-7A5.2 5.2 0 0 0 7 6.5 3.8 3.8 0 0 0 7 14z';
const SUN = '<g class="fc-sun"><circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"/></g>';
const MOON = '<path class="fc-moon" d="M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z"/>';
const PARTS: Record<string, string> = {
  cloud: `<path d="${CLOUD}"/>`,
  rain: `<path d="${CLOUD_UP}"/><path class="fc-rain" d="M8.5 17l-1 3M12.5 17l-1 3M16.5 17l-1 3"/>`,
  storm: `<path d="${CLOUD_UP}"/><path class="fc-bolt" d="M12.5 13.5 10 17.5h3.5L11.5 21"/>`,
  snow: `<path d="${CLOUD_UP}"/><path class="fc-snow" d="M8 17.5v.01M12 17.5v.01M16 17.5v.01M10 20.5v.01M14 20.5v.01"/>`,
  mix: `<path d="${CLOUD_UP}"/><path class="fc-rain" d="M8.5 17l-1 3M15.5 17l-1 3"/><path class="fc-snow" d="M12 18.5v.01"/>`,
  fog: '<path d="M5 8h14M3.5 12h17M5 16h14M8 20h8"/>',
  wind: '<path d="M3 9h10.5a2.5 2.5 0 1 0-2.4-3.2M3 13h15a2.5 2.5 0 1 1-2.4 3.2M3 17h7.5a2 2 0 1 1-1.9 2.6"/>',
};
function iconFor(p: Period): string {
  // …/icons/land/day/rain_showers,80/sct: the first condition is the main one
  const code = /\/(?:day|night)\/([a-z_]+)/.exec(p.icon ?? '')?.[1] ?? '';
  const sky = p.isDaytime ? SUN : MOON;
  let g: string;
  if (/tsra|tornado|hurricane|tropical/.test(code)) g = PARTS.storm;
  else if (/rain_snow|rain_sleet|snow_sleet|snow_fzra|rain_fzra|fzra|sleet/.test(code)) g = PARTS.mix;
  else if (/snow|blizzard/.test(code)) g = PARTS.snow;
  else if (/rain/.test(code)) g = PARTS.rain;
  else if (/fog|haze|smoke|dust/.test(code)) g = PARTS.fog;
  else if (/bkn|ovc/.test(code)) g = PARTS.cloud;
  else if (/sct/.test(code)) g = `<g transform="translate(4.5 -3) scale(.8)">${sky}</g><path class="fc-front" d="${CLOUD}"/>`;
  else if (/^wind/.test(code)) g = PARTS.wind;
  else g = sky;
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${g}</svg>`;
}
const icon = (p: Period) => {
  const e = el('span', 'fc-icon');
  e.innerHTML = iconFor(p); // (our own markup only)
  return e;
};

// ---------- the dialog ----------

const chance = (p: Period) => p.probabilityOfPrecipitation?.value ?? 0;
const wind = (p: Period) => [p.windDirection, p.windSpeed].filter(Boolean).join(' ');

function hours(list: Period[], timeZone: string): HTMLElement {
  const strip = el('div', 'fc-hours');
  strip.tabIndex = 0; // (arrow keys scroll it)
  strip.setAttribute('aria-label', 'Next 24 hours');
  const at = new Intl.DateTimeFormat([], { hour: 'numeric', timeZone });
  list.forEach((p, i) => {
    const h = el('div', 'fc-hour', '', el('span', 'fc-when', i ? at.format(new Date(p.startTime)) : 'Now'), icon(p), el('b', '', `${p.temperature}°`), el('span', 'fc-pop', chance(p) ? `${chance(p)}%` : ''));
    h.title = `${p.shortForecast} · wind ${wind(p)}`;
    strip.append(h);
  });
  return strip;
}

function days(list: Period[]): HTMLElement {
  const box = el('div', 'fc-days');
  list.forEach((p, i) => {
    const row = el(
      'summary',
      '',
      '',
      icon(p),
      el('span', 'fc-day', '', el('span', 'fc-name', p.name), el('span', 'fc-short', p.shortForecast)),
      el('span', 'fc-pop', chance(p) ? `${chance(p)}%` : ''),
      el('span', `fc-temp ${p.isDaytime ? 'hi' : 'lo'}`, `${p.temperature}°`),
    );
    const d = el('details', '', '', row, el('p', '', p.detailedForecast || p.shortForecast)) as HTMLDetailsElement;
    d.open = i === 0;
    box.append(d);
  });
  return box;
}

/** The forecast's own layout with grey bars for the words, so nothing jumps when it lands. */
function skeleton(): HTMLElement {
  const bar = (width: number, cls = '') => {
    const b = el('span', `fc-bar ${cls}`);
    b.style.width = `${width}px`;
    return b;
  };
  const dot = () => el('span', 'fc-icon fc-bar');
  const hrs = el('div', 'fc-hours');
  for (let i = 0; i < 12; i++) hrs.append(el('div', 'fc-hour', '', el('span', 'fc-when', '', bar(30)), dot(), el('b', '', '', bar(22)), el('span', 'fc-pop', '', bar(24))));
  const week = el('div', 'fc-days');
  const row = (i: number) =>
    el('summary', '', '', dot(), el('span', 'fc-day', '', el('span', 'fc-name', '', bar([64, 82, 118, 70, 108][i % 5])), el('span', 'fc-short', '', bar([170, 130, 150, 90, 120][i % 5]))), el('span', 'fc-temp', '', bar(30)));
  for (let i = 0; i < 8; i++) {
    const d = el('details', '', '', row(i)) as HTMLDetailsElement;
    if (!i) {
      const text = el('p', '');
      for (const w of ['100%', '94%', '97%', '45%']) {
        const line = el('span', 'fc-line', '', bar(0));
        (line.firstChild as HTMLElement).style.width = w;
        text.append(line);
      }
      d.append(text);
      d.open = true;
    }
    week.append(d);
  }
  const all = el('div', 'fc-skeleton', '', el('div', 'fc-now', '', dot(), el('span', 'fc-big', '', bar(76)), el('span', 'fc-day', '', el('span', 'fc-name', '', bar(150)), el('span', 'fc-short', '', bar(90)))), hrs, week);
  all.inert = true; // (nothing in it to click or read out)
  return all;
}

export function showForecast(lat: number, lon: number): void {
  const stop = new AbortController();
  const at = `${lat.toFixed(4)},${lon.toFixed(4)}`;
  const body = el('div', 'fc');
  const ui = openReader('NWS forecast', [at.replace(',', ', ')], body, () => stop.abort());

  const load = async () => {
    body.replaceChildren(skeleton());
    body.setAttribute('aria-busy', 'true');
    try {
      const pt = await getJson<Point>(`${API}/points/${at}`, stop.signal);
      if (!pt.forecast) throw new NoForecast();
      const [week, hourly] = await Promise.all([
        getJson<{ periods: Period[]; updateTime: string }>(pt.forecast, stop.signal),
        // (the week is still worth showing without the hours)
        pt.forecastHourly ? getJson<{ periods: Period[] }>(pt.forecastHourly, stop.signal).catch(() => null) : null,
      ]);
      const ahead = (p: Period) => Date.parse(p.endTime) > Date.now();
      const next = (hourly?.periods ?? []).filter(ahead).slice(0, 24);
      const place = pt.relativeLocation?.properties;
      if (place) ui.title.textContent = `${place.distance.value > 5000 ? 'Near ' : ''}${place.city}, ${place.state}`;
      const updated = new Date(week.updateTime).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      ui.subs[0].textContent = `NWS forecast · updated ${updated}`;
      body.replaceChildren();
      const now = next[0];
      if (now)
        body.append(
          el('div', 'fc-now', '', icon(now), el('span', 'fc-big', `${now.temperature}°${now.temperatureUnit}`), el('span', 'fc-day', '', el('span', 'fc-name', now.shortForecast), el('span', 'fc-short', `Wind ${wind(now)}`))),
          hours(next, pt.timeZone),
        );
      body.append(days(week.periods.filter(ahead)));
    } catch (e) {
      if (stop.signal.aborted) return;
      if (e instanceof NoForecast) {
        body.replaceChildren(el('p', 'fc-note', 'The NWS has no forecast for this spot. It covers land in the US and its territories.'));
        return;
      }
      console.warn('forecast failed', e);
      const again = el('button', 'fc-again', 'Try again');
      again.onclick = () => void load();
      body.replaceChildren(el('p', 'fc-note', 'The NWS forecast didn’t load.'), again);
    } finally {
      body.removeAttribute('aria-busy');
    }
  };
  void load();
}
