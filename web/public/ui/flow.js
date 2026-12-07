// The agent loop drawn three ways: a pipe strip (chat), a filtration column
// (inspector) and an input/output flowchart (reports).

import { h, icon, tip } from './dom.js';
import { STAGES } from '../engine/agent.js';

const S = (tag, props, ...kids) => h(tag, { ...props, svg: true }, ...kids);
const STATUS_WORD = { done: 'done', ask: 'waiting on customer', warn: 'flagged', fail: 'failed', skip: 'skipped', idle: 'not reached', run: 'running' };

export function pipe(it, runningKey = null) {
  const wrap = h('div', { class: 'pipe', role: 'list', 'aria-label': 'Agent loop stages' });
  let reached = !runningKey;
  for (const st of STAGES) {
    let s = it?.stages?.[st.key]?.status || 'idle';
    if (runningKey) {
      if (st.key === runningKey) { s = 'run'; reached = true; }
      else if (!reached) s = it?.stages?.[st.key]?.status || 'done';
      else s = 'idle';
    }
    const cell = h('span', { class: 'cell', 'data-s': s, role: 'listitem', 'aria-label': `${st.label}: ${STATUS_WORD[s]}` }, icon(st.key, 14));
    tip(cell, `${st.label}: ${STATUS_WORD[s]}${it?.stages?.[st.key]?.detail ? `\n${it.stages[st.key].detail}` : ''}`);
    wrap.append(cell);
  }
  return wrap;
}

export function loopColumn(it) {
  const col = h('div', { class: 'column', role: 'list', 'aria-label': 'Agent loop' });
  for (const st of STAGES) {
    const s = it.stages[st.key] || { status: 'idle', detail: '' };
    col.append(h('div', { class: 'chamber', 'data-s': s.status, role: 'listitem' },
      h('div', { class: 'vessel' }, h('div', { class: 'liquid' }), icon(st.key, 18)),
      h('div', { class: 'what' }, h('b', null, st.label), h('span', null, s.detail || `${st.hint} (${STATUS_WORD[s.status]})`)),
      h('span', { class: 'ms num' }, s.ms ? `${s.ms} ms` : '')));
  }
  return col;
}

// Flowchart: input -> one lane per iteration (7 stage nodes) -> output.
export function turnFlow(trace, onNode) {
  const NW = 124, NH = 54, GX = 22, GY = 46, IOW = 150, PAD = 14;
  const lanes = trace.iterations.length || 1;
  const W = PAD * 2 + IOW + GX + STAGES.length * (NW + GX) + IOW;
  const H = PAD * 2 + lanes * (NH + GY) - GY + 26;
  const svg = S('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': 'Input to output flowchart for this turn' });
  svg.append(S('defs', null, S('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, S('path', { d: 'M0,0L10,5L0,10z', fill: 'var(--line-2)' }))));
  const nodeX = (i) => PAD + IOW + GX + i * (NW + GX);
  const laneY = (l) => PAD + 22 + l * (NH + GY);
  const edges = S('g');
  svg.append(edges);

  const io = (x, y, title, text, kind) => {
    const g = S('g', { class: 'node io', tabindex: 0 });
    g.append(S('rect', { x, y, width: IOW, height: NH, rx: 10 }), S('text', { x: x + 10, y: y + 20, 'font-weight': 600 }, title), S('text', { x: x + 10, y: y + 38 }, clip(text, 22)));
    tip(g, text);
    g.addEventListener('click', () => onNode?.({ kind }));
    return g;
  };
  svg.append(io(PAD, laneY(0), 'Input', trace.input || `(${trace.action?.type || 'button'})`, 'input'));

  trace.iterations.forEach((it, l) => {
    const y = laneY(l);
    svg.append(S('text', { x: nodeX(0), y: y - 8 }, `${l + 1}. ${it.intent || 'asking which intent'}${it.confidence != null ? `  ${it.confidence.toFixed(2)}` : ''}`));
    STAGES.forEach((st, i) => {
      const s = it.stages[st.key] || { status: 'idle' };
      const x = nodeX(i);
      const g = S('g', { class: 'node', 'data-s': s.status, tabindex: 0, role: 'button', 'aria-label': `${st.label}: ${s.detail || s.status}` });
      g.append(S('rect', { x, y, width: NW, height: NH, rx: 8 }), S('text', { x: x + 10, y: y + 20, 'font-weight': 600 }, st.label), S('text', { x: x + 10, y: y + 38, fill: 'var(--ink-2)' }, clip(s.detail || s.status, 19)));
      tip(g, `${st.label}\n${s.detail || s.status}${s.ms ? `\n${s.ms} ms` : ''}`);
      g.addEventListener('click', () => onNode?.({ kind: 'stage', iteration: l, stage: st.key }));
      g.addEventListener('keydown', (e) => { if (e.key === 'Enter') onNode?.({ kind: 'stage', iteration: l, stage: st.key }); });
      svg.append(g);
      if (i > 0) {
        const hot = s.status !== 'idle';
        edges.append(S('path', { class: `edge${hot ? ' hot' : ''}`, d: `M${x - GX},${y + NH / 2}L${x - 2},${y + NH / 2}`, 'marker-end': 'url(#arrow)' }));
      }
    });
    if (l === 0) edges.append(S('path', { class: 'edge hot', d: `M${PAD + IOW},${y + NH / 2}L${nodeX(0) - 2},${y + NH / 2}`, 'marker-end': 'url(#arrow)' }));
    else {
      const py = laneY(l - 1);
      const x1 = nodeX(STAGES.length - 1) + NW / 2, x2 = nodeX(0) + NW / 2;
      edges.append(S('path', { class: 'edge hot', d: `M${x1},${py + NH}C${x1},${py + NH + GY / 2} ${x2},${y - GY / 2 - 10} ${x2},${y - 18}`, 'marker-end': 'url(#arrow)' }));
    }
  });

  const lastY = laneY(lanes - 1);
  const ox = nodeX(STAGES.length);
  edges.append(S('path', { class: 'edge hot', d: `M${ox - GX},${lastY + NH / 2}L${ox - 2},${lastY + NH / 2}`, 'marker-end': 'url(#arrow)' }));
  const out = trace.awaiting ? `Waiting: ${trace.awaiting}` : trace.response.text.split('\n')[0];
  svg.append(io(ox, lastY, 'Output', out, 'output'));
  return svg;
}

const clip = (s, n) => (String(s || '').length > n ? `${String(s).slice(0, n - 1)}…` : String(s || ''));
