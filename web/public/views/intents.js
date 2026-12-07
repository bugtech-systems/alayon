import { h, icon, clear, toast } from '../ui/dom.js';
import { store, go } from '../app.js';
import { procedureFor, procedureFromIntent, titleCase, touch } from '../engine/memory.js';
import { TOOL_NAMES } from '../engine/tools.js';
import { isLive, loadIntents, loadMemory, saveIntent } from '../live.js';

export function mount(root, params) {
  // D is the sandbox state, or the same shape loaded from the AI API in live mode.
  let S = store.state;
  const liveMode = isLive();
  let current = params.i || null;
  let q = '';
  const page = h('div', { class: 'page' });
  root.append(page);

  async function loadLive() {
    clear(page).append(h('div', { class: 'empty' }, h('p', null, 'Loading intents from the AI API…')));
    try {
      const [intents, memory] = await Promise.all([loadIntents(), loadMemory()]);
      S = { intents, memory };
    } catch (e) {
      clear(page).append(h('div', { class: 'empty' }, h('h2', null, 'Could not load intents'), h('p', null, e.message), h('button', { class: 'btn', onclick: loadLive }, 'Try again')));
      return;
    }
    render();
  }

  function render() {
    if (!current || !S.intents.some((i) => i.name === current)) current = S.intents[0]?.name;
    const listEl = h('div', { class: 'list', role: 'list' });
    const fillList = () => {
      clear(listEl);
      const byScope = {};
      for (const i of S.intents.filter((x) => !q || `${x.name} ${x.description}`.toLowerCase().includes(q))) (byScope[i.scope] = byScope[i.scope] || []).push(i);
      for (const [scope, items] of Object.entries(byScope).sort()) {
        listEl.append(h('p', { class: 'small muted', style: { padding: '10px 10px 2px', fontWeight: 600 } }, titleCase(scope)));
        for (const i of items) {
          const ex = S.memory.examples.filter((e) => e.intent === i.name).length;
          listEl.append(h('button', { 'aria-current': i.name === current ? 'true' : null, onclick: () => { current = i.name; go('intents', { i: i.name }); } },
            h('span', null, titleCase(i.name), i.active === false ? h('span', { class: 'muted' }, ' (off)') : null), h('small', null, `${ex} example${ex === 1 ? '' : 's'}${i.tool ? `, ${i.tool}` : ''}${i.confirm ? ', confirms first' : ''}`)));
        }
      }
    };
    fillList();
    clear(page).append(
      h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Intents'), h('p', null, 'What the agent can do. Open and Strict mode only pick from this list; Training mode can propose new ones for you to approve.')),
        h('span', { class: `chip${liveMode ? ' live' : ''}` }, liveMode ? `Live API, ${S.intents.length} intents` : 'Sandbox')),
      h('div', { class: 'split' },
        h('div', { class: 'stack' }, h('input', { class: 'input', placeholder: 'Find an intent', 'aria-label': 'Find an intent', value: q, oninput: (e) => { q = e.target.value.toLowerCase(); fillList(); } }), listEl),
        detail(S.intents.find((i) => i.name === current))));
  }

  function detail(def) {
    if (!def) return h('div', { class: 'empty' }, h('p', null, 'Pick an intent on the left.'));
    const proc = procedureFor(S.memory, def.name);
    const examples = S.memory.examples.filter((e) => e.intent === def.name);
    const field = (label, el) => h('label', { class: 'field' }, h('span', null, label), el);
    const desc = h('textarea', { class: 'input', rows: 3 }, def.description || '');
    const thr = h('input', { class: 'input', type: 'number', step: '0.01', min: '0', max: '1', value: def.threshold });
    const tool = h('select', { class: 'input' }, h('option', { value: '' }, 'No tool'), [...new Set([...TOOL_NAMES, ...S.intents.map((i) => i.tool).filter(Boolean)])].sort().map((t) => h('option', { selected: t === def.tool }, t)));
    const confirm = h('input', { type: 'checkbox', checked: !!def.confirm });
    const active = h('input', { type: 'checkbox', checked: def.active !== false });
    const template = h('textarea', { class: 'input mono', rows: 2 }, def.template || '');
    const next = h('input', { class: 'input', value: (def.next || []).join(', ') });
    const incoming = S.intents.filter((i) => (i.next || []).includes(def.name));
    return h('section', { class: 'panel', 'data-anchor': `intent/${def.name}`, 'data-anchor-label': `Intent ${def.name}` },
      h('div', { class: 'row' }, h('h2', { class: 'grow', style: { fontSize: 'var(--step-2)' } }, titleCase(def.name)), h('span', { class: 'chip' }, def.scope), h('span', { class: 'chip' }, `${def.flow} flow`), def.source === 'proposal' ? h('span', { class: 'chip ask' }, 'from training') : null),
      field('Description (used for matching in Open and Training mode)', desc),
      h('div', { class: 'form-grid' }, field('Own threshold', thr), field('Tool', tool),
        h('label', { class: 'row', style: { alignSelf: 'end' } }, confirm, 'Ask for a yes before the tool writes'), h('label', { class: 'row', style: { alignSelf: 'end' } }, active, 'Active')),
      field('Reply template. Use {{summary}} for the tool result, {{knowledge}} for a fact, or slot names.', template),
      field('Next intents to suggest (comma separated)', next),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: async (e) => {
        const patch = { description: desc.value.trim(), threshold: Number(thr.value) || def.threshold, tool: tool.value || null, confirm: confirm.checked, active: active.checked, template: template.value, next: next.value.split(',').map((x) => x.trim()).filter(Boolean) };
        if (liveMode) {
          e.target.disabled = true;
          try { await saveIntent(def, patch); toast('Intent saved to the API'); await loadLive(); } catch (err) { toast(`Not saved: ${err.message}`); e.target.disabled = false; }
          return;
        }
        Object.assign(def, { description: desc.value.trim(), threshold: Number(thr.value) || def.threshold, tool: tool.value || null, confirm: confirm.checked, active: active.checked, template: template.value, next: next.value.split(',').map((x) => x.trim()).filter(Boolean) });
        const p = procedureFor(S.memory, def.name);
        if (p) { const r = p.steps.find((s) => s.type === 'respond'); if (r) r.text = def.template; const t = p.steps.find((s) => s.type === 'tool'); if (t && def.tool) { t.tool = def.tool; t.text = `Call ${def.tool}`; } touch(p); }
        store.save(); toast('Intent saved'); render();
      } }, 'Save intent'),
        h('button', { class: 'btn', onclick: () => go('chat') }, icon('chat'), 'Try it in chat')),
      h('div', { class: 'sect' }, h('h3', null, 'Slots'), def.slots?.length ? h('table', { class: 'table' }, h('thead', null, h('tr', null, ['Name', 'Type', 'Required', 'Asks'].map((c) => h('th', null, c)))),
        h('tbody', null, def.slots.map((s) => h('tr', null, h('td', null, s.name), h('td', null, s.type), h('td', null, s.required ? 'yes' : 'no'), h('td', { class: 'small' }, s.prompt || ''))))) : h('p', { class: 'small muted' }, 'No slots. The agent can act straight away.')),
      h('div', { class: 'sect' }, h('h3', null, 'Procedure'), proc ? h('ol', { class: 'steps' }, proc.steps.map((s) => h('li', null, h('span', { class: 'chip' }, s.type), h('span', { class: 'small', style: { gridColumn: 'span 2' } }, s.text)))) : liveMode ? h('p', { class: 'small muted' }, 'No published procedure. The API drafts procedures from good conversations under Memory → Procedures.') : h('button', { class: 'btn', onclick: () => { S.memory.procedures.push(procedureFromIntent(def, 'manual')); store.save(); render(); } }, 'Create procedure from this intent'),
        proc ? h('a', { class: 'small', href: '#/memory?tab=procedures' }, 'Edit steps in Memory') : null),
      h('div', { class: 'sect' }, h('h3', null, 'Where it sits in a conversation'),
        h('div', { class: 'row small' }, h('span', { class: 'muted' }, 'Comes after'), incoming.length ? incoming.map((i) => h('button', { class: 'chip', style: { border: 0, cursor: 'pointer' }, onclick: () => go('intents', { i: i.name }) }, titleCase(i.name))) : h('span', null, 'any start')),
        h('div', { class: 'row small' }, h('span', { class: 'muted' }, 'Leads to'), (def.next || []).map((n) => h('button', { class: 'chip water', style: { border: 0, cursor: 'pointer' }, onclick: () => go('intents', { i: n }) }, titleCase(n))), def.autoNext ? h('span', { class: 'chip ask' }, `hands over to ${titleCase(def.autoNext)}`) : null)),
      h('div', { class: 'sect' }, h('h3', null, `Examples (${examples.length})`), examples.length ? h('div', { class: 'row' }, examples.slice(0, 24).map((e) => h('span', { class: 'chip', title: `weight ${e.weight}, ${e.source}` }, e.user))) : h('p', { class: 'small muted' }, 'No examples. Strict mode cannot select this intent until it has some.')));
  }

  if (liveMode) loadLive(); else render();
}
