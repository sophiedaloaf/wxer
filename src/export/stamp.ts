// What a render can have written on it: the time, the place and product, the colour legend
// and what the warnings' colours mean. Drawn on the finished frame, sized to it.

export interface StampLegend {
  /** colours along the strip, 0…1 */
  stops?: [number, string][];
  /** …or a picture of them (its top `rows` pixels) */
  picture?: { image: ImageBitmap; rows: number };
  /** …or kinds of things, in equal blocks */
  kinds?: { color: string; label: string; short: string }[];
  ticks: [number, string][];
  units: string;
  /** the parts outside the dBZ range, 0…1 */
  cuts: [number, number][];
}
export interface Stamp {
  time?: { clock: string; date: string; tag?: string };
  place?: { name: string; what: string };
  legend?: StampLegend | null;
  warnings?: { event: string; color: string }[];
  /** whose map it is: always written, whatever else is */
  credits?: Credits;
}
export interface Credits {
  logo?: { image: HTMLImageElement; width: number; height: number };
  text: string;
  /** a line above them */
  notice?: string;
}

export function drawStamp(c: CanvasRenderingContext2D, w: number, h: number, s: Stamp) {
  // (readable in a small GIF, and not a banner in 4K)
  const u = Math.max(0.42, Math.min(w, h) / 1080);
  const pad = 34 * u;
  const font = (px: number, weight = 500) => `${weight} ${Math.max(10, px * u)}px ${getComputedStyle(document.body).fontFamily}`;
  c.save();
  c.textBaseline = 'alphabetic';
  const text = (t: string, x: number, y: number, px: number, weight = 500, color = '#fff') => {
    c.font = font(px, weight);
    c.fillStyle = color;
    c.shadowColor = 'rgba(0,0,0,.85)';
    c.shadowBlur = 7 * u;
    // (twice: one soft shadow is too faint over snow or bright cloud)
    c.fillText(t, x, y);
    c.fillText(t, x, y);
    c.shadowBlur = 0;
    return c.measureText(t).width;
  };
  const line = (px: number) => Math.max(10, px * u);

  let floor = h;
  if (s.legend) {
    const bar = Math.round(Math.max(13, 26 * u));
    floor = h - bar;
    legend(c, s.legend, w, floor, bar, font(17, 600));
  }
  if (s.credits) {
    // at the bottom right, wrapped; where the picture isn't wide they get the full width, under the time
    const wide = w > h * 1.3;
    const maxW = wide ? w * 0.5 : w - 2 * pad;
    const px = 18, lh = line(px) * 1.35;
    c.font = font(px);
    const lines: string[] = [];
    for (const word of s.credits.text.replace(/\s+/g, ' ').replace(/© /g, '©\u00a0').split(' ').filter(Boolean)) {
      const l = lines.length ? `${lines[lines.length - 1]} ${word}` : word;
      if (lines.length && c.measureText(l).width <= maxW) lines[lines.length - 1] = l;
      else lines.push(word);
    }
    c.textAlign = 'right';
    let at = floor - pad * 0.6;
    for (const l of lines.reverse()) {
      text(l, w - pad, at, px, 500, 'rgba(255,255,255,.92)');
      at -= lh;
    }
    const logo = s.credits.logo;
    if (logo) {
      const lhgt = Math.max(16, 30 * u), lw = (lhgt * logo.width) / logo.height;
      at -= lhgt - lh * 0.4;
      c.drawImage(logo.image, w - pad - lw, at, lw, lhgt);
      at -= lh * 0.6;
    }
    if (s.credits.notice) {
      text(s.credits.notice, w - pad, at, 21, 600);
      at -= line(21) * 1.35;
    }
    c.textAlign = 'left';
    if (!wide) floor = at + pad * 0.4;
  }
  let y = pad + line(34) * 0.8;
  if (s.place) {
    text(s.place.name, pad, y, 34, 600);
    y += line(23) * 1.35;
    text(s.place.what, pad, y, 23, 500, 'rgba(255,255,255,.88)');
    y += line(20) * 1.9;
  }
  for (const k of s.warnings ?? []) {
    const b = line(20) * 0.72;
    c.shadowColor = 'rgba(0,0,0,.8)';
    c.shadowBlur = 5 * u;
    c.strokeStyle = k.color;
    c.lineWidth = Math.max(1.5, 2.6 * u);
    c.strokeRect(pad + 1, y - b, b, b);
    c.shadowBlur = 0;
    text(k.event, pad + b * 1.7, y, 20);
    y += line(20) * 1.5;
  }
  if (s.time) {
    const base = floor - pad * 0.8;
    const x = pad + text(s.time.clock, pad, base, 46, 600) + 16 * u;
    text(s.time.date + (s.time.tag ? ` · ${s.time.tag}` : ''), x, base, 23, 500, 'rgba(255,255,255,.88)');
  }
  c.restore();
}

function legend(c: CanvasRenderingContext2D, l: StampLegend, w: number, y: number, h: number, font: string) {
  c.fillStyle = '#15171a';
  c.fillRect(0, y, w, h);
  c.font = font;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  const mid = y + h / 2 + h * 0.04;
  const label = (t: string, x: number) => {
    c.lineJoin = 'round';
    c.lineWidth = h * 0.18;
    c.strokeStyle = 'rgba(0,0,0,.75)';
    c.strokeText(t, x, mid);
    c.fillStyle = '#fff';
    c.fillText(t, x, mid);
  };
  if (l.kinds) {
    const cw = w / l.kinds.length;
    l.kinds.forEach((k, i) => {
      c.fillStyle = k.color;
      c.fillRect(i * cw, y, cw + 1, h);
    });
    l.kinds.forEach((k, i) => label(c.measureText(k.label).width < cw * 0.92 ? k.label : k.short, (i + 0.5) * cw));
  } else {
    if (l.picture) c.drawImage(l.picture.image, 0, 0, l.picture.image.width, l.picture.rows, 0, y, w, h);
    else {
      const g = c.createLinearGradient(0, 0, w, 0);
      for (const [at, color] of l.stops ?? []) g.addColorStop(at, color);
      c.fillStyle = g;
      c.fillRect(0, y, w, h);
    }
    c.fillStyle = 'rgba(12,13,15,.82)';
    for (const [a, b] of l.cuts) c.fillRect(a * w, y, (b - a) * w, h);
    const end = w - h * 0.4 - c.measureText(l.units).width;
    for (const [at, t] of l.ticks) if (at > 0.015 && at * w + c.measureText(t).width < end) label(t, at * w);
    c.textAlign = 'right';
    label(l.units, w - h * 0.4);
  }
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
}
