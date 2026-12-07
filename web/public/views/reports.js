import { h, icon, clear, fmt, pct, ago } from '../ui/dom.js';
import { store, go } from '../app.js';
import { aggregate, GOALS } from '../engine/sim.js';
import { MODES, STAGES } from '../engine/agent.js';
import { titleCase } from '../engine/memory.js';
import { chartBlock, confidenceLine, hBars, divergingBars, groupedRates, stackBar, transitionMatrix, MODE_COLOR, STATUS_COLOR } from '../ui/charts.js';
import { turnFlow, loopColumn } from '../ui/flow.js';
import { isLive, api } from '../live.js';

export function mount(root, params) {
  const S = store.state;
  const filters = { source: params.s ? 'one' : 'all', mode: 'all', session: params.s || '', intent: '' };
  let turnId = params.t || null;
  const page = h('div', { class: 'page', style: { maxWidth: '1360px' } });
  const liveBox = h('div');
  root.append(page);
  let liveDays = 7;
  let liveData = null;
  let liveErr = null;
  async function loadLive() {
    if (!isLive()) return;
    try {
      liveData = await api(`/analytics/loop/summary?from=${Date.now() - liveDays * 86_400_000}`);
      liveErr = null;
    } catch (e) { liveErr = e.message; }
    renderLive();
  }

  // Server-side loop analytics: every real turn the API handled, not only this browser's.
  function renderLive() {
    clear(liveBox);
    if (!isLive()) return;
    const range = h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Time range', onchange: (e) => { liveDays = Number(e.target.value); loadLive(); } },
      [[1, 'Last 24 hours'], [7, 'Last 7 days'], [30, 'Last 30 days']].map(([v, l]) => h('option', { value: v, selected: v === liveDays }, l)));
    const head = h('div', { class: 'row', style: { margin: '0 0 14px' } }, h('h2', { class: 'grow' }, 'Live agent', h('span', { class: 'chip live', style: { marginLeft: '10px', verticalAlign: 'middle' } }, 'AI API')), range);
    if (liveErr) { liveBox.append(head, h('p', { class: 'muted' }, `Could not load live analytics: ${liveErr}`)); return; }
    if (!liveData) { liveBox.append(head, h('p', { class: 'muted' }, 'Loading live analytics…')); return; }
    const d = liveData;
    const t = d.totals || {};
    const sec = (v) => `${(v / 1000).toFixed(1)} s`;
    const lat = (d.latency || []).filter((x) => x.stage !== 'total');
    const total = (d.latency || []).find((x) => x.stage === 'total');
    const c = d.confirmation || {};
    liveBox.append(head,
      h('div', { class: 'figures' },
        fig(t.turns ?? 0, `real turns across ${t.sessions ?? 0} session${t.sessions === 1 ? '' : 's'}`),
        fig(fmt(t.avg_confidence), 'average intent confidence'),
        fig(total ? sec(total.p50) : '–', 'median turn time'),
        fig(`${t.fallback_rate ?? 0}%`, 'fell back'),
        fig(`${c.asked ?? 0} / ${c.approved ?? 0}`, 'confirmations asked / approved')),
      t.turns ? h('div', { class: 'report-grid', style: { marginBottom: '34px' } },
        chartBlock('Where the time goes', 'Median (p50) time per loop stage. Hover for p90 and max.',
          hBars(lat.map((x) => ({ label: titleCase(x.stage), value: x.p50, note: `${titleCase(x.stage)}: p50 ${sec(x.p50)}, p90 ${sec(x.p90)}, max ${sec(x.max)}` })), { format: sec }), 'reports/live-latency'),
        chartBlock('Intents handled', 'Turns per intent. Hover for confidence and fallbacks.',
          hBars((d.intents || []).slice(0, 12).map((x) => ({ label: titleCase(x.intent || 'none'), value: x.turns, note: `${titleCase(x.intent || 'none')}: ${x.turns} turns, confidence ${fmt(x.avg_confidence)}, ${x.fallback} fallbacks, ${x.guarded} guarded` }))), 'reports/live-intents'),
        chartBlock('Tool calls', 'Calls per POS tool; hover for success rate and latency.',
          (d.tools || []).length ? hBars(d.tools.map((x) => ({ label: x.tool, value: x.calls, color: x.failed ? 'var(--bad)' : x.write ? 'var(--ask)' : 'var(--water)', note: `${x.tool}: ${x.calls} calls, ${x.success_rate}% ok, p50 ${x.p50_ms} ms${x.write ? ', writes to POS' : ''}` }))) : h('p', { class: 'small muted' }, 'No tool calls in this range.'), 'reports/live-tools'),
        chartBlock('Guards and routing', 'Safety guards that fired, and how intents were routed.',
          hBars([...(d.guards || []).map((x) => ({ label: titleCase(x.key), value: x.n, color: 'var(--ask)' })), ...(d.routed_by || []).map((x) => ({ label: `routed by ${x.key}`, value: x.n }))]), 'reports/live-guards'))
        : h('p', { class: 'muted', style: { marginBottom: '28px' } }, 'No live turns in this range. Chat in Live mode to fill this in.'));
  }

  const scope = () => S.sessions.filter((s) => (filters.source === 'one' ? s.id === filters.session : filters.source === 'all' || s.source === filters.source) && (filters.mode === 'all' || s.mode === filters.mode));

  function render() {
    const sessions = scope();
    const a = aggregate(sessions, S.feedback);
    clear(page).append(
      h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Training reports'), h('p', null, 'How the agent behaved: which intents it chained, how sure it was, where it asked, what feedback said, and which memories it leaned on. Click any mark to open that turn.'))),
      liveBox,
      isLive() ? h('h2', { style: { margin: '0 0 14px' } }, 'Sessions in this studio') : null,
      filterRow(),
      sessions.length ? body(a, sessions) : h('div', { class: 'empty' }, h('h2', null, 'No sessions match these filters'), h('p', null, 'Chat with the agent or run a simulation, then come back.'), h('div', { class: 'row' }, h('a', { class: 'btn', href: '#/chat' }, 'Open chat'), h('a', { class: 'btn', href: '#/simulate' }, 'Run a simulation'))));
  }

  function filterRow() {
    const src = h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Sessions to include', onchange: (e) => { filters.source = e.target.value; render(); } },
      [['all', 'All sessions'], ['chat', 'Chats only'], ['simulation', 'Simulations only'], ['one', 'One session']].map(([v, l]) => h('option', { value: v, selected: filters.source === v }, l)));
    const mode = h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Mode', onchange: (e) => { filters.mode = e.target.value; render(); } },
      [['all', 'Every mode'], ...Object.entries(MODES).map(([k, m]) => [k, m.label])].map(([v, l]) => h('option', { value: v, selected: filters.mode === v }, l)));
    const ses = filters.source === 'one' ? h('select', { class: 'input', style: { width: 'auto', maxWidth: '360px' }, 'aria-label': 'Session', onchange: (e) => { filters.session = e.target.value; turnId = null; render(); } },
      S.sessions.slice().reverse().map((s) => h('option', { value: s.id, selected: filters.session === s.id }, `${s.source === 'simulation' ? 'Sim' : 'Chat'}: ${s.title} (${MODES[s.mode].label}, ${ago(s.createdAt)})`))) : null;
    if (filters.source === 'one' && !filters.session && S.sessions.length) filters.session = S.sessions.at(-1).id;
    return h('div', { class: 'row', style: { marginBottom: '22px' } }, src, ses, mode, h('span', { class: 'small muted' }, `${scope().length} session${scope().length === 1 ? '' : 's'} in view`));
  }

  function openTurn(sessionId, id) {
    filters.source = 'one';
    filters.session = sessionId;
    turnId = id;
    render();
    page.querySelector('[data-anchor="reports/turn"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function body(a, sessions) {
    const rated = a.good + a.bad;
    const figures = h('div', { class: 'figures', 'data-anchor': 'reports/figures', 'data-anchor-label': 'Headline figures' },
      fig(a.turns, `turns across ${a.sessions} session${a.sessions === 1 ? '' : 's'}`),
      fig(fmt(a.avgConfidence), 'average intent confidence'),
      fig(pct(a.clarifyRate), 'of loop iterations asked the customer'),
      fig(pct(a.fallbackRate), 'fell back'),
      fig(rated ? pct(a.good / rated) : '–', rated ? `rated good (${a.good} of ${rated})` : 'no ratings yet'));

    const grid = h('div', { class: 'report-grid' });

    // Intent sequences, one lane per session.
    grid.append(h('div', { class: 'wide' }, chartBlock('Intent sequences', 'Each row is a session; each block one loop iteration in order. Yellow asked the customer, red fell back.',
      h('div', { class: 'lanes' }, sessions.slice(-14).reverse().map((s) => h('div', { class: 'lane' },
        h('span', { title: s.title }, h('span', { class: 'mode-tag', 'data-mode': s.mode }), ` ${s.title}`, s.result ? (s.result.reached ? ' ✓' : ' ✗') : ''),
        h('div', { class: 'seq' }, s.turns.flatMap((t) => t.iterations.map((it) => h('button', {
          'data-ask': String(Object.values(it.stages).some((x) => x.status === 'ask')), 'data-fallback': String(it.how === 'fallback'),
          title: `Turn ${t.n}: “${t.input || t.action?.type}” → ${it.intent || 'asked which intent'} ${it.confidence != null ? fmt(it.confidence) : ''}`,
          onclick: () => openTurn(s.id, t.id) }, it.intent ? titleCase(it.intent).replace(/^Alayon /, '') : 'asked'))))))),
      'reports/sequences')));

    grid.append(chartBlock('Intent transitions', 'How often one intent led to the next. Rows are where the agent was, columns where it went.', transitionMatrix(a.transitions), 'reports/transitions'));

    grid.append(chartBlock('Confidence by iteration', 'Dashed lines are the Strict and Open thresholds. Hollow points asked the customer.',
      confidenceLine(a.timeline.map((p, i) => ({ ...p, i, color: MODE_COLOR[p.mode], label: `${p.intent || 'choice'} (${MODES[p.mode].label})` })),
        [{ y: S.settings.strictThreshold, label: 'strict', color: 'var(--strict)' }, { y: S.settings.openThreshold, label: 'open', color: 'var(--open)' }],
        (p) => openTurn(p.sessionId, p.turnId)),
      'reports/confidence', Object.entries(MODES).map(([k, m]) => [MODE_COLOR[k], m.label])));

    const modeRows = Object.entries(a.modes).map(([k, m]) => ({ label: MODES[k].label, color: MODE_COLOR[k], n: m.iterations, values: { ask: m.asks / m.iterations, fallback: m.fallbacks / m.iterations, conf: m.conf.length ? m.conf.reduce((x, y) => x + y, 0) / m.conf.length : 0 } }));
    grid.append(chartBlock('Modes compared', 'Share of iterations that asked or fell back, and average confidence, per mode.',
      groupedRates(modeRows, [{ key: 'ask', label: 'Asked customer' }, { key: 'fallback', label: 'Fell back' }, { key: 'conf', label: 'Avg confidence' }]),
      'reports/modes', modeRows.map((m) => [m.color, m.label])));

    grid.append(chartBlock('Feedback by intent', rated ? 'Ratings attached to turns that ran each intent.' : 'No ratings in view yet. Rate replies in Chat to fill this.',
      divergingBars(a.byIntent.filter((r) => r.good || r.bad || !rated).slice(0, 10).map((r) => ({ label: titleCase(r.intent), good: r.good, bad: r.bad }))), 'reports/feedback',
      [['var(--good)', 'Good'], ['var(--bad)', 'Bad']]));

    grid.append(chartBlock('Most used intents', 'Loop iterations per intent.',
      hBars(a.byIntent.slice(0, 10).map((r) => ({ label: titleCase(r.intent), value: r.count, note: `${titleCase(r.intent)}: ${r.count} iterations, avg confidence ${fmt(r.avgConf)}, ${r.asks} asked, ${r.fails} flagged` }))), 'reports/intents'));

    grid.append(chartBlock('Stage outcomes by intent', 'Each cell splits one loop stage by outcome for that intent.', stageTable(a), 'reports/stages',
      [['var(--water)', 'Done'], ['var(--ask)', 'Asked'], ['var(--warn)', 'Flagged'], ['var(--bad)', 'Failed'], ['var(--line-2)', 'Skipped']]));

    const mem = a.memoryUse;
    grid.append(chartBlock('Memory relied on', 'Items from each memory that shaped a reply. These are what feedback adjusts.',
      hBars([{ label: 'Procedures', value: mem.procedures || 0, color: 'var(--strict)' }, { label: 'Knowledge', value: mem.knowledge || 0, color: 'var(--good)' }, { label: 'Examples', value: mem.examples || 0, color: 'var(--training)' }]), 'reports/memory'));

    const STAGE_SHADE = ['var(--strict)', 'var(--water)', 'var(--ask)', 'var(--training)', 'var(--good)', 'var(--ink-3)', 'var(--line-2)'];
    grid.append(h('div', { class: 'wide' }, chartBlock('Where loop time goes', 'Simulated milliseconds per stage, summed over all iterations in view.',
      stackBar(STAGES.map((s, i) => ({ label: s.label, value: a.stageMs[s.key], color: STAGE_SHADE[i] })), { format: (v) => `${v} ms` }), 'reports/time',
      STAGES.map((s, i) => [STAGE_SHADE[i], s.label]))));

    const goals = sessions.filter((s) => s.result);
    if (goals.length) {
      grid.append(h('div', { class: 'wide' }, chartBlock('Goals and scenarios', 'Simulated runs and whether the agent reached the goal.', h('div', { style: { overflowX: 'auto' } }, h('table', { class: 'table check-matrix' },
        h('thead', null, h('tr', null, ['Run', 'Mode', 'Goal', 'Result', 'Turns', 'Asked', 'Path'].map((c) => h('th', null, c)))),
        h('tbody', null, goals.slice(-20).reverse().map((s) => h('tr', null, h('td', null, h('a', { href: '#', onclick: (e) => { e.preventDefault(); openTurn(s.id, s.turns[0]?.id); } }, s.title)), h('td', null, h('span', { class: 'mode-tag', 'data-mode': s.mode }, MODES[s.mode].label)),
          h('td', { class: 'small' }, GOALS.find((g) => g.id === s.result.goal)?.label), h('td', { 'data-ok': String(s.result.reached) }, s.result.reached ? 'Reached' : 'Missed'), h('td', { class: 'num' }, s.result.turns), h('td', { class: 'num' }, s.result.clarifications),
          h('td', { class: 'small' }, s.result.path.map(titleCase).join(' → '))))))), 'reports/goals')));
    }

    const wrap = h('div', null, figures, grid);
    if (filters.source === 'one') wrap.append(turnExplorer(sessions[0]) || '');
    else wrap.append(h('p', { class: 'muted', style: { marginTop: '28px' } }, 'Pick one session, or click any block above, to step through its turns with the loop and input/output flowchart.'));
    return wrap;
  }

  function stageTable(a) {
    const rows = a.byIntent.slice(0, 10);
    const order = ['done', 'ask', 'warn', 'fail', 'skip'];
    return h('div', { style: { overflowX: 'auto' } }, h('table', { class: 'table', style: { fontSize: '0.75rem' } },
      h('thead', null, h('tr', null, h('th', null, 'Intent'), STAGES.map((s) => h('th', null, s.label)))),
      h('tbody', null, rows.map((r) => h('tr', null, h('td', null, titleCase(r.intent)), STAGES.map((s) => {
        const c = r.stages[s.key] || {};
        const total = order.reduce((x, k) => x + (c[k] || 0), 0);
        const bar = h('div', { style: { display: 'flex', gap: '2px', height: '10px', minWidth: '56px' }, title: order.filter((k) => c[k]).map((k) => `${k} ${c[k]}`).join(', ') || 'not reached' },
          total ? order.filter((k) => c[k]).map((k) => h('span', { style: { flex: c[k], background: STATUS_COLOR[k], borderRadius: '2px' } })) : h('span', { style: { flex: 1, background: 'var(--sunk)', borderRadius: '2px' } }));
        return h('td', null, bar);
      }))))));
  }

  function turnExplorer(s) {
    if (!s) return null;
    const t = s.turns.find((x) => x.id === turnId) || s.turns[0];
    if (!t) return null;
    const detail = h('div', { class: 'panel' });
    const showDetail = (sel) => {
      clear(detail);
      if (sel.kind === 'input') detail.append(h('h3', null, 'Input'), h('dl', { class: 'kv' }, h('dt', null, 'Message'), h('dd', null, t.input || '(button)'), h('dt', null, 'Action'), h('dd', null, t.action ? JSON.stringify(t.action) : 'none'), h('dt', null, 'Language'), h('dd', null, t.dialect), h('dt', null, 'Details'), h('dd', null, JSON.stringify(t.entities))));
      else if (sel.kind === 'output') detail.append(h('h3', null, 'Output'), h('p', { style: { whiteSpace: 'pre-wrap' } }, t.response.text), h('pre', { class: 'json' }, JSON.stringify(t.ui, null, 2)));
      else {
        const it = t.iterations[sel.iteration];
        const st = STAGES.find((x) => x.key === sel.stage);
        const data = { plan: { candidates: it.candidates, exploration: it.exploration, how: it.how }, clarify: { slots: it.slots, missing: it.missing }, process: { procedure: it.procedure, toolCalls: it.toolCalls }, review: it.review, respond: { used: it.used, hits: it.hits }, understand: { clause: it.clause, entities: t.entities, dialect: t.dialect }, next: { prev: it.prev, intent: it.intent } }[sel.stage];
        detail.append(h('h3', null, `${st.label} in iteration ${sel.iteration + 1}`), h('p', { class: 'muted' }, it.stages[sel.stage]?.detail || 'Not reached'), h('pre', { class: 'json' }, JSON.stringify(data, null, 2)));
      }
    };
    showDetail({ kind: 'output' });
    return h('section', { class: 'stack', style: { marginTop: '36px' }, 'data-anchor': 'reports/turn', 'data-anchor-label': 'Turn explorer' },
      h('div', { class: 'row' }, h('h2', { class: 'grow', style: { fontSize: 'var(--step-2)' } }, `Turn explorer: ${s.title}`), h('button', { class: 'btn', onclick: () => go('chat', { s: s.id, t: t.id }) }, icon('chat'), s.source === 'chat' ? 'Open in chat' : 'Open transcript')),
      h('div', { class: 'iter-tabs', role: 'group', 'aria-label': 'Turns' }, s.turns.map((x) => h('button', { 'aria-pressed': x.id === t.id ? 'true' : 'false', onclick: () => { turnId = x.id; render(); page.querySelector('[data-anchor="reports/turn"]')?.scrollIntoView({ block: 'start' }); } }, `${x.n}. ${(x.input || x.action?.type || '').slice(0, 26)}`))),
      h('p', { class: 'muted small' }, 'Input on the left flows through one lane per loop iteration to the output. Click a node for its data.'),
      h('div', { class: 'flow-wrap' }, turnFlow(t, showDetail)),
      h('div', { class: 'split', style: { gridTemplateColumns: '320px minmax(0, 1fr)' } },
        h('div', { class: 'panel' }, h('h3', null, `Loop for ${titleCase(t.iterations.at(-1)?.intent || 'choice')}`), loopColumn(t.iterations.at(-1) || { stages: {} })), detail));
  }

  render();
  renderLive();
  loadLive();
  if (turnId) setTimeout(() => page.querySelector('[data-anchor="reports/turn"]')?.scrollIntoView({ block: 'start' }), 50);
}

const fig = (v, l) => h('div', { class: 'figure' }, h('b', null, String(v)), h('span', null, l));
