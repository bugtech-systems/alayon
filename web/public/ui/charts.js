// Hand-built SVG charts. Thin marks, recessive axes, hover on every mark.

import { h, tip } from './dom.js';

const S = (tag, props, ...kids) => h(tag, { ...props, svg: true }, ...kids);
export const MODE_COLOR = { strict: 'var(--strict)', open: 'var(--open)', training: 'var(--training)' };
export const STATUS_COLOR = { done: 'var(--water)', ask: 'var(--ask)', warn: 'var(--warn)', fail: 'var(--bad)', skip: 'var(--line-2)', idle: 'var(--line)' };

export function chartBlock(title, sub, body, anchor, legend) {
  return h('section', { class: 'chart', 'data-anchor': anchor, 'data-anchor-label': title },
    h('header', null, h('h2', null, title), sub ? h('p', null, sub) : null),
    legend ? h('div', { class: 'legend' }, legend.map(([c, l]) => h('span', null, h('i', { style: { background: c } }), l))) : null,
    body);
}

// Confidence over iterations, with threshold lines. One y-axis (0..1).
export function confidenceLine(points, thresholds, onPick) {
  const W = 640, H = 220, L = 34, R = 12, T = 12, B = 26;
  const n = Math.max(points.length, 2);
  const x = (i) => L + (i * (W - L - R)) / (n - 1);
  const y = (v) => T + (1 - v) * (H - T - B);
  const svg = S('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Confidence for each agent iteration' });
  for (const v of [0, 0.25, 0.5, 0.75, 1]) {
    svg.append(S('line', { class: 'grid', x1: L, x2: W - R, y1: y(v), y2: y(v) }), S('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, v.toFixed(2)));
  }
  for (const t of thresholds) {
    svg.append(S('line', { x1: L, x2: W - R, y1: y(t.y), y2: y(t.y), stroke: t.color, 'stroke-width': 1, 'stroke-dasharray': '6 4' }),
      S('text', { x: W - R, y: y(t.y) - 5, 'text-anchor': 'end' }, t.label));
  }
  const valid = points.filter((p) => p.conf != null);
  if (valid.length > 1) {
    svg.append(S('path', { d: valid.map((p, i) => `${i ? 'L' : 'M'}${x(p.i)},${y(p.conf)}`).join(''), fill: 'none', stroke: 'var(--ink-3)', 'stroke-width': 2, 'stroke-linejoin': 'round' }));
  }
  for (const p of points) {
    if (p.conf == null) {
      svg.append(tip(S('rect', { x: x(p.i) - 4, y: y(0) - 8, width: 8, height: 8, rx: 2, fill: 'var(--ask)' }), `${p.label}: asked to choose`));
      continue;
    }
    const g = S('g', { style: 'cursor:pointer' });
    g.append(S('circle', { cx: x(p.i), cy: y(p.conf), r: 12, fill: 'transparent' }),
      S('circle', { cx: x(p.i), cy: y(p.conf), r: p.ask ? 5 : 4.5, fill: p.ask ? 'var(--surface)' : p.color, stroke: p.ask ? 'var(--ask)' : 'var(--surface)', 'stroke-width': 2 }));
    tip(g, `${p.label}\nconfidence ${p.conf.toFixed(2)} (${p.mode})${p.ask ? ', asked the customer' : ''}`);
    if (onPick) g.addEventListener('click', () => onPick(p));
    svg.append(g);
  }
  svg.append(S('line', { class: 'axis', x1: L, x2: W - R, y1: y(0), y2: y(0) }));
  svg.append(S('text', { x: L, y: H - 6 }, 'earliest'), S('text', { x: W - R, y: H - 6, 'text-anchor': 'end' }, 'latest'));
  return svg;
}

// Horizontal bars with a shared 0..max scale. rows: [{label, value, color, note}]
export function hBars(rows, { max, format = (v) => v, width = 640 } = {}) {
  const rowH = 26, L = 170, R = 48;
  const H = rows.length * rowH + 8;
  const m = max || Math.max(1, ...rows.map((r) => r.value));
  const svg = S('svg', { viewBox: `0 0 ${width} ${H}`, role: 'img', 'aria-label': 'Bar chart' });
  rows.forEach((r, i) => {
    const y = i * rowH + 6;
    const w = Math.max(2, ((width - L - R) * r.value) / m);
    const g = S('g');
    g.append(S('rect', { x: 0, y: y - 4, width, height: rowH, fill: 'transparent' }),
      S('text', { x: L - 10, y: y + 11, 'text-anchor': 'end' }, trunc(r.label, 24)),
      S('rect', { x: L, y: y + 2, width: w, height: 12, rx: 3, fill: r.color || 'var(--water)' }),
      S('text', { x: L + w + 6, y: y + 12 }, format(r.value)));
    tip(g, r.note || `${r.label}: ${format(r.value)}`);
    svg.append(g);
  });
  return svg;
}

// Good vs bad feedback per intent, diverging from a centre line.
export function divergingBars(rows) {
  const W = 640, rowH = 26, mid = 380, half = 200;
  const m = Math.max(1, ...rows.map((r) => Math.max(r.good, r.bad)));
  const H = rows.length * rowH + 30;
  const svg = S('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Good and bad ratings per intent' });
  svg.append(S('text', { x: mid - 8, y: 12, 'text-anchor': 'end' }, '← bad'), S('text', { x: mid + 8, y: 12 }, 'good →'));
  rows.forEach((r, i) => {
    const y = 22 + i * rowH;
    const g = S('g');
    const wb = (half * r.bad) / m, wg = (half * r.good) / m;
    g.append(S('rect', { x: 0, y: y - 4, width: W, height: rowH, fill: 'transparent' }),
      S('text', { x: 0, y: y + 11 }, trunc(r.label, 22)),
      r.bad ? S('rect', { x: mid - wb - 1, y: y + 2, width: wb, height: 12, rx: 3, fill: 'var(--bad)' }) : null,
      r.good ? S('rect', { x: mid + 1, y: y + 2, width: wg, height: 12, rx: 3, fill: 'var(--good)' }) : null);
    tip(g, `${r.label}: ${r.good} good, ${r.bad} bad`);
    svg.append(g);
  });
  svg.append(S('line', { class: 'axis', x1: mid, x2: mid, y1: 16, y2: H }));
  return svg;
}

// Grouped bars: modes x metrics (all rates 0..1).
export function groupedRates(groups, metrics) {
  const W = 640, H = 220, L = 34, B = 30, T = 10;
  const svg = S('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Mode comparison' });
  const y = (v) => T + (1 - v) * (H - T - B);
  for (const v of [0, 0.5, 1]) svg.append(S('line', { class: 'grid', x1: L, x2: W, y1: y(v), y2: y(v) }), S('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, `${v * 100}%`));
  const gw = (W - L) / metrics.length;
  const bw = Math.min(28, (gw - 30) / Math.max(1, groups.length));
  metrics.forEach((m, mi) => {
    const gx = L + mi * gw + (gw - bw * groups.length - 2 * (groups.length - 1)) / 2;
    groups.forEach((g, gi) => {
      const v = g.values[m.key] || 0;
      const bar = S('rect', { x: gx + gi * (bw + 2), y: y(v), width: bw, height: Math.max(1, y(0) - y(v)), rx: 3, fill: g.color });
      tip(bar, `${g.label}, ${m.label}: ${Math.round(v * 100)}% (${g.n} iterations)`);
      svg.append(bar);
    });
    svg.append(S('text', { x: L + mi * gw + gw / 2, y: H - 10, 'text-anchor': 'middle' }, m.label));
  });
  svg.append(S('line', { class: 'axis', x1: L, x2: W, y1: y(0), y2: y(0) }));
  return svg;
}

// One stacked bar split into segments with 2px gaps.
export function stackBar(segments, { height = 22, format = (v) => v } = {}) {
  const W = 640;
  const total = segments.reduce((s, x) => s + x.value, 0) || 1;
  const svg = S('svg', { viewBox: `0 0 ${W} ${height + 22}`, role: 'img', 'aria-label': 'Share of time by stage' });
  let x = 0;
  segments.forEach((s) => {
    const w = (W * s.value) / total;
    if (w <= 0) return;
    const g = S('g');
    g.append(S('rect', { x: x + 1, y: 0, width: Math.max(1, w - 2), height, rx: 3, fill: s.color }));
    if (w > 54) g.append(S('text', { x: x + 6, y: height + 15 }, s.label));
    tip(g, `${s.label}: ${format(s.value)} (${Math.round((100 * s.value) / total)}%)`);
    svg.append(g);
    x += w;
  });
  return svg;
}

// Transition matrix as an HTML table (from rows, to columns).
export function transitionMatrix(transitions, onCell) {
  const names = [...new Set(transitions.flatMap((t) => [t.from, t.to]))].sort((a, b) => (a === 'start' ? -1 : b === 'start' ? 1 : a.localeCompare(b)));
  const froms = names.filter((n) => transitions.some((t) => t.from === n));
  const tos = names.filter((n) => transitions.some((t) => t.to === n));
  const max = Math.max(1, ...transitions.map((t) => t.count));
  const table = h('table', { class: 'matrix' });
  table.append(h('tr', null, h('th', null, h('span', { class: 'sr' }, 'From / to')), tos.map((t) => h('th', { class: 'col', scope: 'col' }, short(t)))));
  for (const f of froms) {
    table.append(h('tr', null, h('th', { scope: 'row', style: { textAlign: 'right' } }, short(f)), tos.map((t) => {
      const c = transitions.find((x) => x.from === f && x.to === t)?.count || 0;
      const a = c ? 0.15 + 0.85 * (c / max) : 0;
      const cell = h('div', { style: { background: c ? `color-mix(in oklab, var(--water) ${Math.round(a * 100)}%, var(--surface))` : 'var(--sunk)', color: a > 0.55 ? '#fff' : 'var(--ink-2)' } }, c || '');
      if (c) { tip(cell, `${f} → ${t}: ${c}`); if (onCell) { cell.style.cursor = 'pointer'; cell.addEventListener('click', () => onCell(f, t)); } }
      return h('td', null, cell);
    })));
  }
  return h('div', { style: { overflowX: 'auto' } }, table);
}

const trunc = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const short = (s) => trunc(String(s).replace(/^alayon_/, '').replace(/_/g, ' '), 20);
