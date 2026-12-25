// The reader for a warning's full NWS text, opened from the warning's popup.

/** the parts of an api.weather.gov alert the reader shows */
export interface WarningText {
  event: string;
  color: string;
  sender: string;
  area: string;
  sent: string;
  expires: string;
  /** the forecaster's own headline, where the product has one */
  headline: string;
  description: string;
  instruction: string;
  /** the machine-read tags that end a storm warning (hail size, wind, damage threat) */
  tags: [string, string][];
  /** the short version, for the popup: threat, hazard, hail, wind, movement */
  facts: [string, string][];
}

const TAGS: [string, string][] = [
  ['tornadoDetection', 'Tornado'],
  ['tornadoDamageThreat', 'Tornado damage threat'],
  ['thunderstormDamageThreat', 'Storm damage threat'],
  ['maxWindGust', 'Max wind gust'],
  ['windThreat', 'Wind threat'],
  ['maxHailSize', 'Max hail size'],
  ['hailThreat', 'Hail threat'],
  ['flashFloodDetection', 'Flash flood'],
  ['flashFloodDamageThreat', 'Flood damage threat'],
  ['waterspoutDetection', 'Waterspout'],
  ['snowSquallDetection', 'Snow squall'],
  ['snowSquallImpact', 'Snow squall impact'],
];

const COMPASS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];

/** "…storm...219DEG...37KT...38.51,-94.82" (the bearing it comes from) in words */
export function motionText(m: string): string {
  const g = /(\d+)DEG\.\.\.(\d+)KT/.exec(m);
  if (!g) return '';
  // (to the nearest 5 mph, as the warning's own text gives it)
  const mph = Math.round((+g[2] * 1.15078) / 5) * 5;
  if (!mph) return 'Nearly stationary';
  return `${COMPASS[Math.round(((+g[1] + 180) % 360) / 45) % 8]} at ${mph} mph`.replace(/^./, (c) => c.toUpperCase());
}

/** "RADAR INDICATED" → "Radar indicated" */
const plain = (s: string) => s.toLowerCase().replace(/^./, (c) => c.toUpperCase());

function readFacts(event: string, description: string, params: Record<string, string[] | undefined>): [string, string][] {
  const get = (k: string) => params[k]?.[0] ?? '';
  const facts: [string, string][] = [];
  const add = (k: string, v: string) => void (v && facts.push([k, v]));

  // the upgraded tiers, by the names NWS gives them
  const tor = get('tornadoDamageThreat'), flood = get('flashFloodDamageThreat'), storm = get('thunderstormDamageThreat');
  if (/CATASTROPHIC/i.test(tor)) add('Threat', 'Tornado emergency');
  else if (/CONSIDERABLE/i.test(tor)) add('Threat', 'Particularly dangerous situation');
  else if (/CATASTROPHIC/i.test(flood)) add('Threat', 'Flash flood emergency');
  else add('Threat', plain(flood || storm) && `${plain(flood || storm)} damage`);

  // impact-based products say HAZARD..., the rest * WHAT...
  const para = (re: RegExp) => (re.exec(description)?.[1] ?? '').replace(/\s+/g, ' ').trim();
  add('Hazard', para(/(?:HAZARD|WHAT)\.\.\.([\s\S]*?)(?:\n\s*\n|$)/));
  add('Source', para(/SOURCE\.\.\.([\s\S]*?)(?:\n\s*\n|$)/));
  add('Tornado', plain(get('tornadoDetection')));

  const hail = get('maxHailSize'), basis = (s: string) => (s ? ` (${s.toLowerCase()})` : '');
  if (hail) add('Hail', parseFloat(hail.replace(/[^\d.]/g, '')) === 0 ? 'None expected' : `${plain(hail)}${/\d$/.test(hail) ? ' in' : ''}${basis(get('hailThreat'))}`);
  // (small hail has no size tag, but the text names it: the hazard line covers that)
  else if (/^(Tornado|Severe Thunderstorm) Warning$/.test(event) && description && !/\bhail/i.test(description)) add('Hail', 'Not mentioned');
  const wind = get('maxWindGust');
  if (wind) add('Wind', parseFloat(wind.replace(/[^\d.]/g, '')) === 0 ? 'None expected' : `${plain(wind)}${basis(get('windThreat'))}`);
  add('Moving', motionText(get('eventMotionDescription')));
  return facts;
}

export function readWarning(p: Record<string, unknown>, color: string): WarningText {
  const str = (k: string) => (typeof p[k] === 'string' ? (p[k] as string) : '');
  const params = (p.parameters ?? {}) as Record<string, string[] | undefined>;
  const tags = TAGS.flatMap(([key, label]): [string, string][] => {
    const v = params[key]?.join(', ');
    if (!v) return [];
    return [[label, key === 'maxHailSize' && /\d$/.test(v) ? `${v} in` : v]];
  });
  return {
    event: str('event'),
    color,
    sender: str('senderName'),
    area: str('areaDesc'),
    sent: str('sent'),
    expires: str('ends') || str('expires'),
    headline: params.NWSheadline?.join('\n') ?? '',
    description: str('description'),
    instruction: str('instruction'),
    tags,
    facts: readFacts(str('event'), str('description'), params),
  };
}

/** An archived warning's text (IEM), read like a live one. p: as WarningHistory keeps it */
export async function readProduct(p: Record<string, string>): Promise<WarningText> {
  const r = await fetch(`https://mesonet.agron.iastate.edu/api/1/nwstext/${encodeURIComponent(p.id)}`, { signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`warning text ${r.status}`);
  const all = (await r.text()).replace(/\r/g, '').split('$$');
  // (an update can hold several warnings; the VTEC line says which is which)
  const raw = all.find((s) => s.includes(`.${p.tag}.`)) ?? all[0];
  const tag = (re: RegExp) => re.exec(raw)?.[1].trim();
  const params: Record<string, string[]> = {};
  const add = (k: string, v?: string) => void (v && (params[k] = [v]));
  add('tornadoDetection', tag(/^TORNADO\.\.\.(.+)$/m));
  add('tornadoDamageThreat', tag(/^TORNADO DAMAGE THREAT\.\.\.(.+)$/m));
  add('thunderstormDamageThreat', tag(/^THUNDERSTORM DAMAGE THREAT\.\.\.(.+)$/m));
  add('flashFloodDetection', tag(/^FLASH FLOOD\.\.\.(.+)$/m));
  add('flashFloodDamageThreat', tag(/^FLASH FLOOD DAMAGE THREAT\.\.\.(.+)$/m));
  add('maxHailSize', tag(/^(?:MAX )?HAIL(?: SIZE)?\.\.\.[<>]?(.+?)(?: ?IN)?$/m));
  add('hailThreat', tag(/^HAIL THREAT\.\.\.(.+)$/m));
  add('maxWindGust', tag(/^(?:MAX )?WIND(?: GUST)?\.\.\.[<>]?(.+)$/m));
  add('windThreat', tag(/^WIND THREAT\.\.\.(.+)$/m));
  const mot = /^TIME\.\.\.MOT\.\.\.LOC \S+ (\d+)DEG (\d+)KT/m.exec(raw);
  if (mot) add('eventMotionDescription', `${mot[1]}DEG...${mot[2]}KT`);
  // the words between the codes at the top and the coordinates at the end
  const body = raw.split(/^(?:&&|LAT\.\.\.LON)/m)[0].replace(/^[\s\S]*?\/O\.[^\n]*\n(?:\/[^\n]*\n)*/, '')
    // (the counties and the time are shown above it)
    .replace(/^(?:[^\n]*-\n)*\d{3,4} [AP]M [^\n]*\n/, '')
    .trim();
  const [description, instruction = ''] = body.split(/^PRECAUTIONARY\/PREPAREDNESS ACTIONS\.\.\.\s*/m);
  const sent = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)-/.exec(p.id);
  return readWarning({ event: p.event, senderName: p.sender, areaDesc: p.headline, sent: sent ? `${sent[1]}-${sent[2]}-${sent[3]}T${sent[4]}:${sent[5]}:00Z` : '', expires: p.expires, description: description.trim(), instruction: instruction.trim(), parameters: params }, p.color);
}

/**
 * NWS text is wrapped by hand at 60 to 70 columns, which breaks badly in a narrow panel.
 * Join a line to the next only where the next word would not have fitted, so that lists,
 * short lines and tables (columns set with spaces) keep their own breaks.
 */
export function unwrap(text: string): string {
  const lines = text.replace(/\r/g, '').split('\n');
  let out = lines[0] ?? '';
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i - 1], b = lines[i];
    const word = b.split(' ')[0];
    const table = /\S {3,}\S/.test(a) || /\S {3,}\S/.test(b);
    const wrapped = word && !table && !a.endsWith('...') && !/^([*.\-&$]|\s)/.test(b) && a.length + 1 + word.length > 60;
    out += (wrapped ? ' ' : '\n') + b;
  }
  return out.trim();
}

const when = (iso: string) =>
  iso ? new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) : '';

/** an element with text and children (text goes in as text nodes: a feed's words are never read as HTML) */
export function el(tag: string, cls: string, text = '', ...kids: Node[]): HTMLElement {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  e.append(...kids);
  return e;
}

/** A dialog with a title, lines under it, and a body that scrolls. */
export function openReader(name: string, lines: string[], content: HTMLElement, closed?: () => void): { title: HTMLElement; subs: HTMLElement[] } {
  const title = el('h2', '', name);
  title.id = 'warn-title';
  const close = el('button', 'warn-close', '×') as HTMLButtonElement;
  close.type = 'button';
  close.setAttribute('aria-label', 'Close');
  const body = el('div', 'warn-body', '', content);
  body.tabIndex = 0; // (arrow keys scroll it)
  const subs = lines.map((l) => el('div', 'popup-sub', l));
  const dlg = el('dialog', 'warn-dialog', '', el('div', 'warn-head', '', el('div', '', '', title, ...subs), close), body) as HTMLDialogElement;
  dlg.setAttribute('aria-labelledby', title.id);
  close.onclick = () => dlg.close();
  // a click on the backdrop lands on the dialog itself, outside its box
  dlg.addEventListener('pointerdown', (e) => {
    const r = dlg.getBoundingClientRect();
    if (e.target === dlg && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) dlg.close();
  });
  dlg.addEventListener('close', () => {
    dlg.remove();
    closed?.();
  });
  document.body.append(dlg);
  dlg.showModal();
  body.focus({ preventScroll: true });
  return { title, subs };
}

export function showWarning(w: WarningText): void {
  const text = el('div', '');
  if (w.area) text.append(el('p', 'warn-area', w.area));
  if (w.headline) text.append(el('p', 'warn-headline', unwrap(w.headline)));
  text.append(el('p', 'warn-text', unwrap(w.description) || 'NWS sent no text with this one.'));
  if (w.instruction) text.append(el('h3', '', 'What to do'), el('p', 'warn-text', unwrap(w.instruction)));
  if (w.tags.length) {
    const dl = el('dl', 'warn-tags');
    for (const [k, v] of w.tags) dl.append(el('dt', '', k), el('dd', '', v));
    text.append(dl);
  }
  const times = [w.sent && `Issued ${when(w.sent)}`, w.expires && `Until ${when(w.expires)}`].filter(Boolean).join(' · ');
  const { title } = openReader(w.event, [w.sender, times], text);
  title.className = 'popup-title'; // (with its colour dot)
  title.style.setProperty('--c', w.color);
}
