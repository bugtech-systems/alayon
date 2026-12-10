import { h, icon, clear, toast, fmt, pct } from '../ui/dom.js';
import { store, go } from '../app.js';
import { simulate, GOALS, PERSONAS } from '../engine/sim.js';
import { MODES } from '../engine/agent.js';
import { titleCase } from '../engine/memory.js';
import { isLive, api } from '../live.js';

export function mount(root) {
  const S = store.state;
  const page = h('div', { class: 'page' });
  root.append(page);
  let results = [];
  let matrix = null;
  // Live scenario runs execute on the API against the real POS, in the background.
  const liveBox = h('section', { class: 'panel', style: { marginTop: '28px' }, 'data-anchor': 'simulate/live', 'data-anchor-label': 'Live scenario run' });
  let liveList = null;
  let liveRun = null;
  let poll = null;
  const picked = new Set();

  // The API's live scenario runs were removed; Agent Studio › Review › Simulate replaces them.
  const LIVE_MOVED = 'Live scenario runs moved to Agent Studio (port 3101) › Review › Simulate, which replays real conversations in each mode without writing to the POS.';

  async function loadLiveScenarios() {
    if (isLive()) { liveList = []; liveRun = null; renderLive(); return; }
    try {
      liveList = (await api('/scenarios')).scenarios || [];
      const last = await api('/scenarios/runs?limit=1').catch(() => null);
      const recent = last?.runs?.[0] || last?.rows?.[0];
      if (recent) { liveRun = (await api(`/scenarios/runs/${recent.id}`)).run; if (liveRun.status === 'running') watch(liveRun.id); }
    } catch (e) { liveList = []; liveRun = { error: e.message }; }
    renderLive();
  }

  async function startLive() {
    if (!picked.size) { toast('Pick at least one scenario'); return; }
    try {
      const r = await api('/scenarios/run', { method: 'POST', body: { ids: [...picked], label: 'studio' } });
      toast(`Started ${r.scenarios} scenario${r.scenarios === 1 ? '' : 's'} on the live agent`);
      liveRun = { id: r.run_id, status: 'running', summary: { scenarios: r.scenarios, done: 0 }, results: [] };
      renderLive();
      watch(r.run_id);
    } catch (e) { toast(`Could not start: ${e.message}`); }
  }

  function watch(id) {
    clearInterval(poll);
    poll = setInterval(async () => {
      try {
        liveRun = (await api(`/scenarios/runs/${id}`)).run;
        if (liveRun.status !== 'running') clearInterval(poll);
        renderLive();
      } catch { clearInterval(poll); }
    }, 5000);
  }

  function renderLive() {
    clear(liveBox);
    if (!isLive()) return;
    liveBox.append(h('h2', null, 'Live scenarios'), h('p', { class: 'small muted' }, LIVE_MOVED));
    return;
    liveBox.append(h('div', null, h('h2', null, 'Live scenarios', h('span', { class: 'chip live', style: { marginLeft: '10px', verticalAlign: 'middle' } }, 'AI API + POS')),
      h('p', { class: 'small muted' }, 'Runs scripted conversations through the real agent and checks the replies against the POS. Scenarios marked “writes” create real orders, then cancel them. Each turn takes one to two minutes on a CPU model.')));
    if (!liveList) { liveBox.append(h('p', { class: 'muted' }, 'Loading scenarios…')); return; }
    const running = liveRun?.status === 'running';
    const groups = groupBy(liveList, 'category');
    liveBox.append(h('div', { class: 'stack' }, groups.map(([cat, items]) => h('fieldset', { style: { border: 0, padding: 0, margin: 0 } },
      h('legend', { class: 'small muted', style: { fontWeight: 600, marginBottom: '4px' } }, titleCase(cat)),
      h('div', { class: 'row', style: { flexWrap: 'wrap' } }, items.map((sc) => h('label', { class: 'row small', title: sc.description || '' },
        h('input', { type: 'checkbox', checked: picked.has(sc.id), disabled: running, onchange: (e) => { if (e.target.checked) picked.add(sc.id); else picked.delete(sc.id); } }),
        sc.title, sc.writes ? h('span', { class: 'chip ask' }, 'writes') : null)))))),
    h('div', { class: 'row' }, h('button', { class: 'btn primary', disabled: running, onclick: startLive }, icon('play'), running ? 'Running…' : 'Run on live agent'),
      h('button', { class: 'btn quiet', disabled: running, onclick: () => { liveList.filter((x) => !x.writes).forEach((x) => picked.add(x.id)); renderLive(); } }, 'Select all read-only')));
    if (liveRun?.error) liveBox.append(h('p', { class: 'muted' }, liveRun.error));
    if (liveRun?.id) {
      const sm = liveRun.summary || {};
      liveBox.append(h('p', null, h('b', null, running ? `Running: ${sm.done || 0} of ${sm.of || sm.scenarios} done` : `Last run ${liveRun.status}`),
        sm.pass_rate != null ? ` · ${sm.passed} passed, ${sm.failed} failed, ${sm.errors || 0} errors, ${sm.skipped || 0} skipped (pass rate ${sm.pass_rate}%)` : '',
        liveRun.error ? h('span', { class: 'muted' }, ` ${liveRun.error}`) : null));
      const rows = liveRun.results || [];
      if (rows.length) {
        liveBox.append(h('div', { style: { overflowX: 'auto' } }, h('table', { class: 'table check-matrix' },
          h('thead', null, h('tr', null, ['Scenario', 'Result', 'Checks', 'Intent path', 'Time'].map((c) => h('th', null, c)))),
          h('tbody', null, rows.map((r) => h('tr', null,
            h('td', null, r.title, r.reason ? h('p', { class: 'small muted' }, r.reason) : null),
            h('td', { 'data-ok': String(r.status === 'passed') }, r.status),
            h('td', { class: 'num small' }, r.checks ? `${r.checks.hard_passed}/${r.checks.hard_total} hard, ${r.checks.soft_passed}/${r.checks.soft_total} soft` : '–'),
            h('td', { class: 'small' }, (r.turns || []).map((t) => titleCase(t.intent || 'none')).join(' → ')),
            h('td', { class: 'num small' }, r.duration_ms ? `${Math.round(r.duration_ms / 1000)} s` : '–')))))));
      }
    }
  }

  const prompt = h('textarea', { class: 'input', rows: 3, placeholder: 'A customer message, e.g. “Pa-refill po ng 3 galon, deliver bukas”' }, 'Pa-refill po ng 3 galon, deliver bukas');
  const scenario = h('select', { class: 'input' }, h('option', { value: '' }, 'None: use the sample prompt'), groupBy(S.scenarios, 'category').map(([cat, items]) => h('optgroup', { label: titleCase(cat) }, items.map((s) => h('option', { value: s.id }, s.title)))));
  const goal = h('select', { class: 'input' }, GOALS.map((g) => h('option', { value: g.id }, g.label)));
  const persona = h('select', { class: 'input' }, PERSONAS.map((p) => h('option', { value: p.id }, p.label)));
  const modeBoxes = Object.entries(MODES).map(([k, m]) => h('label', { class: 'row', 'data-mode': k }, h('input', { type: 'checkbox', value: k, checked: true }), h('span', { class: 'mode-tag', 'data-mode': k }, m.label)));
  const save = h('input', { type: 'checkbox', checked: true });
  scenario.addEventListener('change', () => {
    const sc = S.scenarios.find((s) => s.id === scenario.value);
    if (!sc) return;
    prompt.value = sc.turns.join('\n');
    goal.value = sc.goal;
    persona.value = sc.persona;
  });

  function run() {
    const modes = modeBoxes.map((l) => l.querySelector('input')).filter((i) => i.checked).map((i) => i.value);
    if (!modes.length) { toast('Pick at least one mode'); return; }
    const sc = S.scenarios.find((s) => s.id === scenario.value);
    const lines = prompt.value.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) { toast('Write a sample prompt or pick a scenario'); prompt.focus(); return; }
    results = modes.map((mode) => simulate(S, sc ? { turns: lines, goalId: goal.value, mode, personaId: persona.value, scenario: sc } : { prompt: lines[0], turns: lines.length > 1 ? lines : null, goalId: goal.value, mode, personaId: persona.value }));
    if (save.checked) { S.sessions.push(...results); store.save(); }
    render();
  }

  function runAll() {
    const modes = Object.keys(MODES);
    matrix = S.scenarios.map((sc) => ({ sc, runs: modes.map((mode) => simulate(S, { turns: sc.turns, goalId: sc.goal, mode, personaId: sc.persona, scenario: sc })) }));
    if (save.checked) { S.sessions.push(...matrix.flatMap((m) => m.runs)); store.save(); }
    render();
  }

  function render() {
    clear(page).append(
      h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Simulate'), h('p', null, 'Run a sample prompt or a scripted scenario toward a goal. A simulated customer fills forms and answers confirmations, so you can compare how each mode gets there.'))),
      h('section', { class: 'panel', 'data-anchor': 'simulate/form', 'data-anchor-label': 'Simulation setup' },
        h('div', { class: 'sim-form' },
          h('div', { class: 'stack' }, h('label', { class: 'field' }, h('span', null, 'Scenario'), scenario), h('label', { class: 'field' }, h('span', null, 'Sample prompt (one customer message per line)'), prompt)),
          h('div', { class: 'stack' }, h('label', { class: 'field' }, h('span', null, 'Goal'), goal), h('label', { class: 'field' }, h('span', null, 'Customer'), persona),
            h('fieldset', { class: 'field', style: { border: 0, padding: 0, margin: 0 } }, h('legend', { class: 'small muted', style: { fontWeight: 500, marginBottom: '6px' } }, 'Modes to compare'), h('div', { class: 'row' }, modeBoxes)))),
        h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: run }, icon('play'), 'Run simulation'), h('button', { class: 'btn', onclick: runAll }, `Run all ${S.scenarios.length} scenarios in every mode`),
          h('label', { class: 'row small muted', style: { marginLeft: 'auto' } }, save, 'Save runs for Reports'))),
      results.length ? h('div', { class: 'sim-results', 'data-anchor': 'simulate/results', 'data-anchor-label': 'Simulation results' }, results.map(resultCol)) : '',
      matrix ? matrixView() : '',
      liveBox);
    renderLive();
  }

  function resultCol(ses) {
    const r = ses.result;
    const saved = S.sessions.some(({ id }) => id === ses.id);
    return h('article', { class: 'result', 'data-mode': ses.mode },
      h('div', { class: 'row' }, h('span', { class: 'mode-tag grow', 'data-mode': ses.mode }, `${MODES[ses.mode].label} mode`),
        saved ? h('button', { class: 'btn quiet small', onclick: () => go('reports', { s: ses.id }) }, 'Report')
          : h('span', { class: 'small muted' }, 'Unsaved run')),
      h('p', { class: 'verdict', 'data-ok': String(r.reached) }, icon(r.reached ? 'check' : 'warn', 18), r.reached ? 'Goal reached' : 'Goal not reached'),
      h('dl', { class: 'kv' },
        h('dt', null, 'Turns'), h('dd', { class: 'num' }, `${r.turns} (${r.iterations} loop iterations)`),
        h('dt', null, 'Clarifications'), h('dd', { class: 'num' }, r.clarifications),
        h('dt', null, 'Fallbacks'), h('dd', { class: 'num' }, r.fallbacks),
        h('dt', null, 'Tool calls'), h('dd', { class: 'num' }, `${r.toolCalls}, ${r.writes} simulated writes`),
        h('dt', null, 'Avg confidence'), h('dd', { class: 'num' }, fmt(r.avgConfidence)),
        h('dt', null, 'Review flags'), h('dd', { class: 'num' }, r.reviewFlags)),
      h('div', { class: 'path', 'aria-label': 'Intent path' }, r.path.flatMap((p, i) => [i ? '→' : null, h('span', null, p === '(asked)' ? 'asked' : titleCase(p))])),
      h('div', { class: 'mini-thread' }, ses.turns.flatMap((t) => [h('p', { class: 'u' }, t.input || `(${t.action?.type})`), h('p', { class: 'a' }, t.response.text)])));
  }

  function matrixView() {
    const modes = Object.keys(MODES);
    const saved = new Set(S.sessions.map(({ id }) => id));
    const totals = modes.map((_, i) => matrix.filter((m) => m.runs[i].result.reached).length);
    return h('section', { class: 'stack', style: { marginTop: '28px' }, 'data-anchor': 'simulate/matrix', 'data-anchor-label': 'Scenario matrix' },
      h('h2', null, 'Scenario results'),
      h('p', { class: 'muted' }, modes.map((m, i) => `${MODES[m].label}: ${totals[i]} of ${matrix.length} (${pct(totals[i] / matrix.length)})`).join('; ')),
      h('div', { style: { overflowX: 'auto' } }, h('table', { class: 'table check-matrix' },
        h('thead', null, h('tr', null, h('th', null, 'Scenario'), h('th', null, 'Goal'), modes.map((m) => h('th', null, h('span', { class: 'mode-tag', 'data-mode': m }, MODES[m].label))))),
        h('tbody', null, matrix.map(({ sc, runs }) => h('tr', null, h('td', null, sc.title), h('td', { class: 'small' }, GOALS.find((g) => g.id === sc.goal)?.label),
          runs.map((r) => h('td', { 'data-ok': String(r.result.reached) },
            h(saved.has(r.id) ? 'a' : 'span', { href: saved.has(r.id) ? `#/reports?s=${r.id}` : null, title: r.result.path.join(' → ') }, r.result.reached ? 'Reached' : 'Missed'),
            h('span', { class: 'small muted' }, ` ${r.result.turns}t, ${r.result.clarifications} asks`)))))))));
  }

  render();
  if (isLive()) loadLiveScenarios();
  return () => clearInterval(poll);
}

function groupBy(xs, k) {
  const m = new Map();
  for (const x of xs) m.set(x[k], [...(m.get(x[k]) || []), x]);
  return [...m];
}
