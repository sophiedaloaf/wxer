// The menu strip in the desktop app's title bar (src/desktop.ts): click a name to open its
// menu, slide along to open the others, as on a Mac. Menus are built as they open, so they
// always show how things are now.

export interface MenuItem {
  label: string;
  /** its shortcut, as shown */
  key?: string;
  /** ticked (undefined: it's not a switch) */
  on?: boolean;
  disabled?: boolean;
  action?: () => void;
  sub?: () => MenuEntry[];
}
export type MenuEntry = MenuItem | 'sep';
export interface Menu {
  label: string;
  items: () => MenuEntry[];
}

interface Level {
  el: HTMLElement;
  /** the row it hangs off, in the level above */
  from: HTMLElement | null;
  /** the highlight, which glides from row to row */
  hl: HTMLElement;
  /** the row it's on */
  at: HTMLElement | null;
}

/** Glide a highlight to a new place (from nowhere, it just appears there). */
function glide(hl: HTMLElement, x: number, y: number, w: number, h: number) {
  const fresh = !hl.classList.contains('on');
  if (fresh) hl.style.transition = 'none';
  hl.style.transform = `translate(${x}px, ${y}px)`;
  hl.style.width = `${w}px`;
  hl.style.height = `${h}px`;
  if (fresh) {
    void hl.offsetWidth;
    hl.style.transition = '';
  }
  hl.classList.add('on');
}

export function mountMenuBar(host: HTMLElement, menus: Menu[]) {
  const bar = document.createElement('div');
  bar.className = 'mbar';
  bar.setAttribute('role', 'menubar');
  const pill = document.createElement('span');
  pill.className = 'mbar-hl';
  bar.append(pill);
  // the last one holds the menus there's no room for
  let folded = 0;
  const all: Menu[] = [...menus, { label: '»', items: () => menus.slice(menus.length - folded).map((m) => ({ label: m.label, sub: m.items })) }];
  const tops = all.map((m, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = m.label;
    b.setAttribute('role', 'menuitem');
    b.setAttribute('aria-haspopup', 'menu');
    b.setAttribute('aria-expanded', 'false');
    b.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      e.preventDefault();
      if (open === i) return close();
      show(i);
      pressed = e.pointerType === 'mouse';
    });
    b.addEventListener('pointerenter', () => {
      over = i;
      if (open >= 0 && open !== i) show(i);
      light();
    });
    b.addEventListener('focus', () => {
      if (b.matches(':focus-visible')) light(i);
    });
    b.addEventListener('blur', () => light());
    // (the keyboard's click; the mouse's is handled as it goes down)
    b.addEventListener('click', (e) => {
      if (!e.detail && open !== i) show(i, true);
    });
    bar.append(b);
    return b;
  });
  const more = tops[menus.length];
  more.setAttribute('aria-label', 'More menus');
  more.hidden = true;
  host.append(bar);

  let open = -1;
  /** the name under the mouse */
  let over = -1;
  let levels: Level[] = [];
  let timer = 0;
  /** the button went down on a name and is still held: let go on an item to choose it */
  let pressed = false;
  /** where the mouse has just been */
  const trail: { x: number; y: number }[] = [];

  bar.addEventListener('pointerleave', () => {
    over = -1;
    light();
  });
  /** the names' highlight: on the open menu, else under the mouse */
  function light(i = open >= 0 ? open : over) {
    const b = tops[i];
    if (b) glide(pill, b.offsetLeft, b.offsetTop, b.offsetWidth, b.offsetHeight);
    else pill.classList.remove('on');
  }

  /** fold away the last menus while they'd run into the clock or the window's buttons */
  function fit() {
    close();
    for (const b of tops) b.hidden = false;
    const taken = [...document.querySelectorAll<HTMLElement>('.tbar-clock, .tbar-ctl')].reduce((w, e) => w + e.offsetWidth, 0);
    let room = innerWidth - taken - 14 - bar.getBoundingClientRect().left;
    const widths = tops.map((b) => b.offsetWidth);
    const last = widths.pop()!;
    let need = widths.reduce((a, w) => a + w, 0);
    folded = 0;
    if (need > room) room -= last;
    while (need > room && folded < menus.length - 1) need -= widths[menus.length - ++folded];
    tops.forEach((b, i) => (b.hidden = i === menus.length ? !folded : i >= menus.length - folded));
    light();
  }
  fit();
  void document.fonts?.ready.then(fit);

  const rowsOf = (l: Level) => [...l.el.querySelectorAll<HTMLElement>('.mbar-item:not(.disabled)')];

  /** put away the levels from `depth` on */
  function trim(depth: number, how = '') {
    clearTimeout(timer);
    for (const { el, from } of levels.splice(depth)) {
      el.inert = true;
      el.classList.add('out');
      if (how) el.classList.add(how);
      setTimeout(() => el.remove(), 320);
      from?.classList.remove('open');
      from?.setAttribute('aria-expanded', 'false');
    }
  }
  /** `how`: 'picked' (an item was chosen) or 'swap' (another menu takes its place) */
  function close(how = '') {
    if (open < 0) return;
    trim(0, how);
    tops[open].classList.remove('open');
    tops[open].setAttribute('aria-expanded', 'false');
    open = -1;
    pressed = false;
    if (how === 'swap') return;
    document.documentElement.classList.remove('mbar-open');
    (document.activeElement as HTMLElement | null)?.blur();
    light();
  }
  function show(i: number, first = false) {
    const was = open;
    const held = pressed;
    close('swap');
    pressed = held;
    open = i;
    tops[i].classList.add('open');
    tops[i].setAttribute('aria-expanded', 'true');
    // (the title bar stops dragging the window meanwhile, so a click on it closes the menu)
    document.documentElement.classList.add('mbar-open');
    light();
    const r = tops[i].getBoundingClientRect();
    const { el } = add(all[i].items(), null, r.left, r.bottom + 2, r.left);
    // from another menu, it slides over from that side
    if (was >= 0) {
      el.classList.add('slide');
      el.style.setProperty('--dx', `${Math.sign(i - was) * -22}px`);
    }
    if (first) rowsOf(levels[0])[0]?.focus();
  }

  /** Is the mouse on its way to the open submenu? Then the rows it crosses don't count. */
  function heading(sub: HTMLElement) {
    const a = trail[0];
    const b = trail[trail.length - 1];
    if (!a || a === b) return false;
    const left = sub.offsetLeft;
    const right = left + sub.offsetWidth;
    const edge = a.x < left ? left : a.x > right ? right : a.x;
    const part = (b.x - a.x) / (edge - a.x);
    if (!(part > 0)) return false;
    const top = sub.offsetTop - 14;
    const bottom = top + sub.offsetHeight + 28;
    return b.y >= a.y + (top - a.y) * part && b.y <= a.y + (bottom - a.y) * part;
  }

  /** `flip`: where its right edge goes if it doesn't fit to the right */
  function add(entries: MenuEntry[], from: HTMLElement | null, x: number, y: number, flip: number) {
    const depth = levels.length;
    const el = document.createElement('div');
    el.className = 'mbar-menu';
    el.setAttribute('role', 'menu');
    const hl = document.createElement('span');
    hl.className = 'mbar-hl';
    el.append(hl);
    const level: Level = { el, from, hl, at: null };
    el.addEventListener('pointerenter', () => clearTimeout(timer));
    let n = 0;
    const ticks = entries.some((e) => e !== 'sep' && e.on !== undefined);
    for (const e of entries) {
      if (e === 'sep') {
        const s = document.createElement('div');
        s.className = 'mbar-sep';
        s.setAttribute('role', 'separator');
        el.append(s);
        continue;
      }
      const off = e.disabled || (!e.action && !e.sub);
      const row = document.createElement('div');
      row.className = `mbar-item${off ? ' disabled' : ''}`;
      row.tabIndex = -1;
      row.style.setProperty('--i', String(Math.min(n++, 12)));
      row.setAttribute('role', e.on === undefined ? 'menuitem' : 'menuitemcheckbox');
      if (e.on !== undefined) row.setAttribute('aria-checked', String(e.on));
      if (off) row.setAttribute('aria-disabled', 'true');
      const part = (cls: string, text: string) => {
        const s = document.createElement('span');
        s.className = cls;
        s.textContent = text;
        row.append(s);
      };
      if (ticks) part('mbar-tick', e.on ? '✓' : '');
      part('mbar-label', e.label);
      if (e.sub) {
        part('mbar-key mbar-more', '›');
        row.setAttribute('aria-haspopup', 'menu');
      } else if (e.key) part('mbar-key', e.key);
      const openSub = (first = false) => {
        if (levels[depth + 1]?.from !== row) {
          trim(depth + 1);
          row.classList.add('open');
          row.setAttribute('aria-expanded', 'true');
          // (not its rectangle: the menu may still be growing)
          const x = el.offsetLeft + row.offsetLeft;
          add(e.sub!(), row, x + row.offsetWidth + 2, el.offsetTop + row.offsetTop - el.scrollTop - 5, x - 1);
        }
        if (first) rowsOf(levels[depth + 1])[0]?.focus();
      };
      row.addEventListener('focus', () => {
        level.at = row;
        if (off) hl.classList.remove('on');
        else glide(hl, row.offsetLeft, row.offsetTop, row.offsetWidth, row.offsetHeight);
      });
      const enter = () => {
        clearTimeout(timer);
        row.focus({ preventScroll: true });
        if (!e.sub || off) trim(depth + 1);
        else if (levels[depth + 1]?.from !== row) {
          trim(depth + 1);
          // (a moment, so sweeping down the menu doesn't flash every submenu)
          timer = window.setTimeout(openSub, 50);
        }
      };
      row.addEventListener('pointermove', () => {
        if (level.at === row && document.activeElement === row) return;
        const sub = levels[depth + 1];
        clearTimeout(timer);
        if (sub && sub.from !== row && heading(sub.el)) timer = window.setTimeout(enter, 160);
        else enter();
      });
      row.addEventListener('click', (ev) => {
        if (off) return;
        if (e.sub) return openSub(!ev.detail);
        row.classList.add('pick');
        close('picked');
        e.action!();
      });
      if (e.sub) row.addEventListener('mbar-sub', () => !off && openSub(true));
      el.append(row);
    }
    document.body.append(el);
    levels.push(level);
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const over = x + w > innerWidth - 6;
    if (over) x = from ? flip - w : innerWidth - 6 - w;
    const top = Math.max(6, Math.min(y, innerHeight - 6 - h));
    el.style.left = `${Math.max(6, x)}px`;
    el.style.top = `${top}px`;
    // it grows out of the name or row it belongs to
    if (from) {
      el.classList.add('sub');
      el.style.transformOrigin = `${over ? 'right' : 'left'} ${y - top + 18}px`;
      el.style.setProperty('--dx', over ? '8px' : '-8px');
    }
    return level;
  }

  window.addEventListener('pointermove', (e) => {
    if (open < 0) return;
    trail.push({ x: e.clientX, y: e.clientY });
    if (trail.length > 5) trail.shift();
  }, true);
  window.addEventListener('pointerup', (e) => {
    if (!pressed) return;
    pressed = false;
    const t = e.target as HTMLElement;
    const row = t.closest?.<HTMLElement>('.mbar-item');
    if (row) row.click();
    else if (!t.closest?.('.mbar, .mbar-menu')) close();
  }, true);

  window.addEventListener('pointerdown', (e) => {
    if (open >= 0 && !(e.target as HTMLElement).closest?.('.mbar, .mbar-menu')) close();
  }, true);
  window.addEventListener('blur', () => close());
  window.addEventListener('resize', fit);
  // while a menu is open the keys are its own, not the map's
  window.addEventListener('keydown', (e) => {
    if (open < 0) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    const row = document.activeElement?.closest<HTMLElement>('.mbar-item') ?? null;
    let depth = levels.findIndex((l) => l.el.contains(row));
    if (depth < 0) depth = 0;
    const rows = rowsOf(levels[depth]);
    const at = row ? rows.indexOf(row) : -1;
    const across = (d: number) => {
      const seen = tops.flatMap((b, i) => (b.hidden ? [] : [i]));
      show(seen[(seen.indexOf(open) + d + seen.length) % seen.length], true);
    };
    if (e.key === 'Escape') depth ? (levels[depth].from?.focus(), trim(depth)) : close();
    else if (e.key === 'ArrowDown') rows[(at + 1) % rows.length]?.focus();
    else if (e.key === 'ArrowUp') rows[(at <= 0 ? rows.length : at) - 1]?.focus();
    else if (e.key === 'Home') rows[0]?.focus();
    else if (e.key === 'End') rows[rows.length - 1]?.focus();
    else if (e.key === 'ArrowRight') {
      if (row?.getAttribute('aria-haspopup')) row.dispatchEvent(new Event('mbar-sub'));
      else across(1);
    } else if (e.key === 'ArrowLeft') {
      if (depth) {
        levels[depth].from?.focus();
        trim(depth);
      } else across(-1);
    } else if (e.key === 'Enter' || e.key === ' ') row?.click();
    else if (e.key === 'Tab') close();
  }, true);
}
