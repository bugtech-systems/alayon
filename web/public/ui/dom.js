// Tiny DOM helpers and an icon set drawn for the studio.

export function h(tag, props, ...kids) {
  const el = tag === 'svg' || props?.svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false || k === 'svg') continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'value' && !(el instanceof SVGElement)) el.value = v;
    else if (k in el && !(el instanceof SVGElement) && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, kids);
  return el;
}

function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}

export const clear = (el) => { while (el.firstChild) el.firstChild.remove(); return el; };

const PATHS = {
  chat: 'M4 5h16v11H9l-5 4z',
  sim: 'M5 4l14 8-14 8z',
  memory: 'M5 5h14v4H5zM5 10h14v4H5zM5 15h14v4H5z',
  intents: 'M6 6h5v5H6zM13 13h5v5h-5zM11 8.5h4.5V13',
  reports: 'M5 19V11M10 19V5M15 19v-6M20 19V9',
  notes: 'M6 4h12v12l-4 4H6zM14 16v4M14 16h4',
  pin: 'M12 21s-6-6.2-6-11a6 6 0 0112 0c0 4.8-6 11-6 11zM12 12.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z',
  moon: 'M20 14.5A8 8 0 019.5 4 8 8 0 1020 14.5z',
  understand: 'M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6zM12 14.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z',
  plan: 'M5 6h3M5 12h3M5 18h3M11 6h8M11 12h8M11 18h5',
  clarify: 'M9.5 9a2.5 2.5 0 115 .5c0 1.7-2.5 2-2.5 4M12 17.5v.5',
  process: 'M12 3v4M12 17v4M3 12h4M17 12h4M12 15a3 3 0 100-6 3 3 0 000 6z',
  review: 'M5 12.5l4 4L19 7',
  respond: 'M4 12l16-7-6 16-3-6z',
  next: 'M5 12h13M13 6l6 6-6 6',
  thumbUp: 'M7 11v9H4v-9zM7 11l4-7c1.5 0 2.5 1 2.2 2.6L12.5 10H19a1.5 1.5 0 011.5 1.8l-1.6 6.6A2 2 0 0117 20H7',
  thumbDown: 'M7 13V4H4v9zM7 13l4 7c1.5 0 2.5-1 2.2-2.6L12.5 14H19a1.5 1.5 0 001.5-1.8l-1.6-6.6A2 2 0 0017 4H7',
  check: 'M5 12.5l4 4L19 7',
  dot: 'M12 14a2 2 0 100-4 2 2 0 000 4z',
  clock: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 7v5l3 2',
  x: 'M6 6l12 12M18 6L6 18',
  plus: 'M12 5v14M5 12h14',
  send: 'M4 12l16-8-6 16-2.5-6.5z',
  tool: 'M14.5 6.5a4 4 0 00-5.2 5.2L4 17l3 3 5.3-5.3a4 4 0 005.2-5.2l-2.5 2.5-2.5-.5-.5-2.5z',
  form: 'M5 4h14v16H5zM8 8h8M8 12h8M8 16h5',
  spark: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z',
  warn: 'M12 4l9 16H3zM12 10v4M12 17v.5',
  inspect: 'M4 4h7v16H4zM14 4h6v7h-6zM14 14h6v6h-6z',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13',
  reset: 'M4 12a8 8 0 108-8H8M8 1v6h6',
  play: 'M7 5l12 7-12 7z',
  plug: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 01-12 0zM12 17v4',
  stop: 'M7 7h10v10H7z',
};

export function icon(name, size = 16) {
  const s = h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  s.append(h('path', { svg: true, d: PATHS[name] || PATHS.dot }));
  return s;
}

export function toast(text) {
  const t = h('div', { class: 'toast', role: 'status' }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), 3200);
}

// Shared tooltip for charts.
const tipEl = () => document.getElementById('tip');
export function tip(el, text) {
  el.addEventListener('pointermove', (e) => {
    const t = tipEl();
    t.textContent = typeof text === 'function' ? text() : text;
    t.style.left = `${Math.min(e.clientX + 14, innerWidth - 280)}px`;
    t.style.top = `${e.clientY + 14}px`;
    t.classList.add('on');
  });
  el.addEventListener('pointerleave', () => tipEl().classList.remove('on'));
  return el;
}

export function dialog(title, body, actions) {
  const wrap = h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title });
  const close = () => wrap.remove();
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  wrap.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  wrap.append(h('div', null, h('h2', null, title), body, h('div', { class: 'row', style: { justifyContent: 'flex-end' } }, actions(close))));
  document.body.append(wrap);
  wrap.querySelector('input, textarea, select, button')?.focus();
  return close;
}

export const pct = (x) => `${Math.round((x || 0) * 100)}%`;
export const fmt = (x, d = 2) => (x == null ? '–' : Number(x).toFixed(d));
export const ago = (t) => {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
};
