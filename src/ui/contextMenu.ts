// A small context menu: rows with an icon, a label and a detail line, built with
// textContent (labels can come from live feeds). Rows can be filled in later (a lookup
// that takes a moment), and the menu closes on a pick, Escape, a click elsewhere, a
// scroll or a map move.

export interface MenuItem {
  icon?: string;
  label: string;
  detail?: string;
  /** greyed out, not clickable */
  disabled?: boolean;
  /** opens a page: marked with an arrow */
  external?: boolean;
  action?: () => void;
}
export type MenuEntry = MenuItem | 'sep' | { header: string; lines?: string[] };

export interface MenuHandle {
  /** replace a row (by its index in the entries) once its lookup is done */
  update(i: number, item: MenuItem): void;
  close(): void;
  readonly open: boolean;
}

let current: MenuHandle | null = null;

export function closeMenu() {
  current?.close();
}

export function showMenu(x: number, y: number, entries: MenuEntry[]): MenuHandle {
  closeMenu();
  const el = document.createElement('div');
  el.className = 'ctx-menu glass';
  el.setAttribute('role', 'menu');
  const rows: (HTMLElement | null)[] = [];
  let open = true;

  const fill = (row: HTMLElement, it: MenuItem) => {
    row.replaceChildren();
    row.className = `ctx-item${it.disabled ? ' disabled' : ''}`;
    const ic = document.createElement('span');
    ic.className = 'ctx-icon';
    ic.innerHTML = it.icon ?? '';
    const txt = document.createElement('span');
    txt.className = 'ctx-text';
    const l = document.createElement('span');
    l.className = 'ctx-label';
    l.textContent = it.label;
    txt.append(l);
    if (it.detail) {
      const d = document.createElement('span');
      d.className = 'ctx-detail';
      d.textContent = it.detail;
      txt.append(d);
    }
    row.append(ic, txt);
    if (it.external) {
      const a = document.createElement('span');
      a.className = 'ctx-ext';
      a.textContent = '↗';
      row.append(a);
    }
    row.onclick = it.disabled || !it.action ? null : () => {
      handle.close();
      it.action!();
    };
    row.setAttribute('aria-disabled', String(!!it.disabled));
  };

  for (const e of entries) {
    if (e === 'sep') {
      const s = document.createElement('div');
      s.className = 'ctx-sep';
      el.append(s);
      rows.push(null);
    } else if ('header' in e) {
      const h = document.createElement('div');
      h.className = 'ctx-header';
      const t = document.createElement('div');
      t.className = 'ctx-head-title';
      t.textContent = e.header;
      h.append(t);
      for (const line of e.lines ?? []) {
        const d = document.createElement('div');
        d.className = 'ctx-head-line';
        d.textContent = line;
        h.append(d);
      }
      el.append(h);
      rows.push(null);
    } else {
      const row = document.createElement('div');
      row.setAttribute('role', 'menuitem');
      fill(row, e);
      el.append(row);
      rows.push(row);
    }
  }

  document.body.append(el);
  // keep it on screen, also once rows that fill in later have made it bigger
  const place = () => {
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    el.style.left = `${Math.max(8, Math.min(x, vw - r.width - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(y + r.height > vh - 8 ? y - r.height : y, vh - r.height - 8))}px`;
  };
  place();
  const ro = new ResizeObserver(place);
  ro.observe(el);

  const away = (e: Event) => {
    if (!el.contains(e.target as Node)) handle.close();
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape') handle.close();
  };
  // (a tick later, so the right-click that opened it doesn't close it)
  const t = window.setTimeout(() => {
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('wheel', away, true);
  }, 0);
  window.addEventListener('keydown', key);
  window.addEventListener('resize', closeMenu);

  const handle: MenuHandle = {
    update(i, item) {
      const row = rows[i];
      if (row && open) fill(row, item);
    },
    close() {
      if (!open) return;
      open = false;
      clearTimeout(t);
      ro.disconnect();
      window.removeEventListener('pointerdown', away, true);
      window.removeEventListener('wheel', away, true);
      window.removeEventListener('keydown', key);
      window.removeEventListener('resize', closeMenu);
      el.classList.add('leaving');
      window.setTimeout(() => el.remove(), 120);
      if (current === handle) current = null;
    },
    get open() {
      return open;
    },
  };
  current = handle;
  return handle;
}
