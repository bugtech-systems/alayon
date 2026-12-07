import { h, icon, clear, toast, fmt, dialog, ago } from '../ui/dom.js';
import { store, go } from '../app.js';
import { STORES, STORE_INFO, searchExamples, searchKnowledge, procedureFor, acceptProposal, titleCase, touch } from '../engine/memory.js';
import { uid } from '../engine/text.js';
import { isLive, api, loadIntents, loadMemory, saveTraining } from '../live.js';

export function mount(root, params) {
  let S = store.state;
  const liveMode = isLive();
  let tab = params.tab || 'procedures';
  let filter = '';
  const page = h('div', { class: 'page' });
  root.append(page);

  async function loadLive() {
    clear(page).append(h('div', { class: 'empty' }, h('p', null, 'Loading memory from the AI API…')));
    try {
      const [intents, m] = await Promise.all([loadIntents(), loadMemory()]);
      S = { intents, memory: { procedures: m.procedures, knowledge: m.knowledge, examples: m.examples }, proposals: m.proposals };
      store.liveCounts = { proposals: m.proposals.filter((p) => p.status === 'pending').length };
    } catch (e) {
      clear(page).append(h('div', { class: 'empty' }, h('h2', null, 'Could not load memory'), h('p', null, e.message), h('button', { class: 'btn', onclick: loadLive }, 'Try again')));
      return;
    }
    render();
  }

  function render() {
    const pending = S.proposals.filter((p) => p.status === 'pending');
    clear(page).append(
      h('div', { class: 'page-head' },
        h('div', null, h('h1', null, 'Memory'), h('p', null, 'Three separate memories feed the agent. Procedures say how to do something, knowledge says what is true, examples show how customers ask. Feedback moves each item’s weight, and weight scales how strongly it is retrieved.')),
        liveMode ? h('span', { class: 'chip live' }, 'Live API') : h('button', { class: 'btn', onclick: () => dialog('Reset to seed data?', h('p', null, 'This replaces memory, intents, sessions and feedback with the seed from api/data. Notes are kept.'), (close) => [h('button', { class: 'btn quiet', onclick: close }, 'Keep my data'), h('button', { class: 'btn primary', onclick: async () => { close(); await store.reset(); toast('Reset to seed data'); render(); } }, 'Reset')]) }, icon('reset'), 'Reset to seed')),
      probe(),
      h('div', { class: 'tabs', role: 'tablist' },
        [...STORES.map((k) => [k, STORE_INFO[k].label, S.memory[k].length]), ['proposals', 'Proposals', pending.length]].map(([k, l, n]) =>
          h('button', { class: 'tab', role: 'tab', 'aria-selected': tab === k ? 'true' : 'false', onclick: () => { tab = k; go('memory', { tab: k }); } }, l, h('span', { class: 'n' }, n)))),
      tab === 'proposals' ? proposals() : storeTable(tab));
  }

  // Try a query against all three memories side by side.
  function probe() {
    const q = h('input', { class: 'input grow', placeholder: 'Try a customer message, e.g. “pwede gcash?”', 'aria-label': 'Test retrieval' });
    const out = h('div', { class: 'report-grid', style: { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', marginTop: '14px' } });
    let timer = null;
    const runLive = async () => {
      const text = q.value.trim();
      if (!text) return clear(out);
      try {
        const r = await api('/training/match', { method: 'POST', body: { user_text: text, k: 10 } });
        if (q.value.trim() !== text) return;
        const sim = (x) => (x.distance == null ? '–' : fmt(1 - x.distance));
        const rows = r.rows || [];
        const ex = rows.filter((x) => !['rag', 'faq'].includes(x.kind)).slice(0, 5);
        const kn = rows.filter((x) => ['rag', 'faq'].includes(x.kind)).slice(0, 3);
        const topIntent = ex[0]?.intent;
        const proc = topIntent && procedureFor(S.memory, topIntent);
        clear(out).append(
          col('Examples', 'store-examples', ex.map((x) => [`“${x.user_text}” → ${x.intent}`, sim(x)])),
          col('Knowledge', 'store-knowledge', kn.map((x) => [x.context_text || x.user_text, sim(x)])),
          col(`Procedure${topIntent ? ` for ${titleCase(topIntent)}` : ''}`, 'store-procedures', proc ? proc.steps.map((st, i) => [`${i + 1}. ${st.text}`, st.type]) : []));
      } catch (e) { clear(out).append(h('p', { class: 'small muted' }, `Search failed: ${e.message}`)); }
    };
    const run = () => {
      if (liveMode) { clearTimeout(timer); timer = setTimeout(runLive, 400); return; }
      clear(out);
      if (!q.value.trim()) return;
      const ex = searchExamples(S.memory, q.value, 5);
      const kn = searchKnowledge(S.memory, q.value, 3);
      const topIntent = ex[0]?.item.intent;
      const proc = topIntent && procedureFor(S.memory, topIntent);
      out.append(
        col('Examples', 'store-examples', ex.map((x) => [`“${x.item.user}” → ${x.item.intent}`, fmt(x.score)])),
        col('Knowledge', 'store-knowledge', kn.map((x) => [x.item.title, fmt(x.score)])),
        col(`Procedure${topIntent ? ` for ${titleCase(topIntent)}` : ''}`, 'store-procedures', proc ? proc.steps.map((s, i) => [`${i + 1}. ${s.text}`, s.type]) : []));
    };
    q.addEventListener('input', run);
    const col = (title, cls, rows) => h('div', { class: 'sect' }, h('h3', null, h('span', { class: `store ${cls}`, style: { display: 'inline-block', width: '8px', height: '8px', borderRadius: '2px', marginRight: '6px' } }), title),
      rows.length ? h('div', { class: 'hits' }, rows.map(([a, b]) => h('div', { class: 'hit', style: { gridTemplateColumns: '1fr auto' } }, h('span', null, a), h('span', { class: 'num muted' }, b)))) : h('p', { class: 'small muted' }, 'Nothing above zero.'));
    return h('section', { class: 'panel', style: { marginBottom: '26px' }, 'data-anchor': 'memory/probe', 'data-anchor-label': 'Retrieval probe' }, h('div', null, h('h2', null, 'Test retrieval'), h('p', { class: 'small muted' }, liveMode ? 'Searches the API’s vector index (nomic-embed-text). Scores are cosine similarity.' : 'Each memory is searched on its own, the way the agent does it during Plan and Respond.')), h('div', { class: 'row' }, q), out);
  }

  function weight(w) {
    const v = Math.max(0, Math.min(2, w ?? 1));
    return h('span', { class: 'weight', title: `Weight ${v} (1 is neutral, range 0.1 to 2)` }, h('span', { class: 'track' }, h('span', { class: 'fill', style: { width: `${(v / 2) * 100}%`, background: v > 1 ? 'var(--good)' : v < 1 ? 'var(--bad)' : 'var(--ink-3)' } })), h('span', { class: 'num small' }, v.toFixed(2)));
  }

  function storeTable(kind) {
    const info = STORE_INFO[kind];
    const search = h('input', { class: 'input', style: { maxWidth: '280px' }, placeholder: `Filter ${info.label.toLowerCase()}`, value: filter, 'aria-label': 'Filter', oninput: (e) => { filter = e.target.value; tbodyFill(); } });
    const tbody = h('tbody');
    const cols = {
      procedures: ['Intent', 'Steps', 'Weight', 'Good / bad', 'Uses', 'Source', ''],
      knowledge: ['Fact', 'Scope', 'Weight', 'Good / bad', 'Uses', 'Source', ''],
      examples: ['Customer says', 'Intent', 'Weight', 'Good / bad', 'Uses', 'Source', ''],
    }[kind];
    function tbodyFill() {
      clear(tbody);
      const f = filter.toLowerCase();
      const rows = S.memory[kind].filter((x) => !f || JSON.stringify(x).toLowerCase().includes(f));
      for (const x of rows.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) {
        const first = kind === 'procedures' ? h('td', null, h('b', null, titleCase(x.intent)))
          : kind === 'knowledge' ? h('td', null, h('b', null, x.title), h('p', { class: 'small muted' }, x.text))
          : h('td', null, `“${x.user}”`, x.response ? h('p', { class: 'small muted' }, `Reply (${x.style || 'saved'}): ${x.response.slice(0, 120)}`) : null);
        const second = kind === 'procedures' ? h('td', { class: 'small' }, x.steps.map((s) => s.type).join(' → '))
          : kind === 'knowledge' ? h('td', null, h('span', { class: 'chip' }, x.scope))
          : h('td', null, h('span', { class: 'chip water' }, titleCase(x.intent)), x.dialect ? h('span', { class: 'small muted' }, ` ${x.dialect}`) : null);
        tbody.append(h('tr', { 'data-anchor': `memory/${kind}/${x.id}`, 'data-anchor-label': kind === 'examples' ? x.user : x.title || x.intent },
          first, second, h('td', null, weight(x.weight)), h('td', { class: 'num' }, `${x.good || 0} / ${x.bad || 0}`), h('td', { class: 'num' }, x.uses || 0),
          h('td', null, h('span', { class: `chip${x.source === 'feedback' ? ' good' : x.source === 'proposal' ? ' ask' : ''}` }, x.source)),
          h('td', { class: 'actions' },
            liveMode && kind === 'procedures' ? h('span', { class: 'small muted' }, `v${x.version || 1}`) : [
              h('button', { class: 'btn quiet small', 'aria-label': 'Edit', onclick: () => edit(kind, x) }, icon('edit', 14)),
              h('button', { class: 'btn quiet small', 'aria-label': 'Delete', onclick: () => remove(kind, x) }, icon('trash', 14))])));
      }
      if (!rows.length) tbody.append(h('tr', null, h('td', { colspan: 7, class: 'muted' }, filter ? 'No matches. Clear the filter to see everything.' : `No ${info.label.toLowerCase()} yet. Add one to teach the agent.`)));
    }
    tbodyFill();
    return h('section', { class: 'stack', 'data-anchor': `memory/${kind}`, 'data-anchor-label': `${info.label} table` },
      h('div', { class: 'row' }, h('p', { class: 'muted grow' }, liveMode && kind === 'procedures' ? 'Procedures in the API are drafted from good conversations and published by a reviewer. They are read only here.' : info.blurb), search,
        liveMode && kind === 'procedures' ? null : h('button', { class: 'btn primary', onclick: () => edit(kind, null) }, icon('plus'), `Add ${info.one}`)),
      h('div', { style: { overflowX: 'auto' } }, h('table', { class: 'table' }, h('thead', null, h('tr', null, cols.map((c) => h('th', null, c)))), tbody)));
  }

  async function remove(kind, x) {
    if (liveMode) {
      try { await api(`/training/${encodeURIComponent(x.id)}`, { method: 'DELETE' }); toast('Deleted from the API'); await loadLive(); } catch (e) { toast(`Not deleted: ${e.message}`); }
      return;
    }
    S.memory[kind] = S.memory[kind].filter((y) => y !== x); store.save(); render(); toast('Deleted');
  }

  function edit(kind, item) {
    const intentSel = (v) => h('select', { class: 'input', name: 'intent' }, S.intents.map((i) => h('option', { value: i.name, selected: i.name === v }, titleCase(i.name))));
    let body, collect;
    if (kind === 'examples') {
      const user = h('textarea', { class: 'input', rows: 2 }, item?.user || '');
      const intent = intentSel(item?.intent);
      const resp = h('textarea', { class: 'input', rows: 3, placeholder: 'Optional model reply for this phrasing' }, item?.response || '');
      body = h('div', { class: 'stack' }, h('label', { class: 'field' }, h('span', null, 'Customer says'), user), h('label', { class: 'field' }, h('span', null, 'Intent'), intent), h('label', { class: 'field' }, h('span', null, 'Model reply (optional)'), resp));
      collect = () => ({ user: user.value.trim(), intent: intent.value, response: resp.value.trim() || null });
    } else if (kind === 'knowledge') {
      const title = h('input', { class: 'input', value: item?.title || '' });
      const text = h('textarea', { class: 'input', rows: 4 }, item?.text || '');
      const scope = h('input', { class: 'input', value: item?.scope || 'general' });
      const tags = h('input', { class: 'input', value: (item?.tags || []).join(', '), placeholder: 'gcash, payment' });
      body = h('div', { class: 'stack' }, h('label', { class: 'field' }, h('span', null, 'Title'), title), h('label', { class: 'field' }, h('span', null, 'Verified fact or policy'), text), h('div', { class: 'row' }, h('label', { class: 'field grow' }, h('span', null, 'Scope'), scope), h('label', { class: 'field grow' }, h('span', null, 'Tags'), tags)));
      collect = () => ({ title: title.value.trim(), text: text.value.trim(), scope: scope.value.trim() || 'general', tags: tags.value.split(',').map((t) => t.trim()).filter(Boolean) });
    } else {
      const intent = intentSel(item?.intent);
      const steps = h('textarea', { class: 'input mono', rows: 8 }, (item?.steps || [{ type: 'respond', text: '{{summary}}' }]).map((s) => `${s.type}${s.tool ? `:${s.tool}` : ''}${s.slots?.length ? `:${s.slots.join(',')}` : ''} | ${s.text}`).join('\n'));
      body = h('div', { class: 'stack' }, h('label', { class: 'field' }, h('span', null, 'Intent'), intent),
        h('label', { class: 'field' }, h('span', null, 'Steps, one per line: type[:tool or slots] | text. Types: collect, confirm, tool, respond, suggest. Respond text can use {{summary}}, {{knowledge}} and slot names.'), steps));
      collect = () => ({ intent: intent.value, title: titleCase(intent.value), steps: steps.value.split('\n').filter((l) => l.trim()).map((l) => {
        const [head, ...rest] = l.split('|');
        const [type, arg] = head.trim().split(':');
        const s = { type: type.trim(), text: rest.join('|').trim() };
        if (type.trim() === 'tool' && arg) s.tool = arg.trim();
        if (type.trim() === 'collect') s.slots = (arg || '').split(',').map((x) => x.trim()).filter(Boolean);
        return s;
      }) });
    }
    dialog(item ? `Edit ${STORE_INFO[kind].one}` : `Add ${STORE_INFO[kind].one}`, body, (close) => [
      h('button', { class: 'btn quiet', onclick: close }, 'Cancel'),
      h('button', { class: 'btn primary', onclick: async (e) => {
        const data = collect();
        if (liveMode) {
          e.target.disabled = true;
          try {
            await saveTraining({ id: item?.id, ...data, user: data.user || data.title, text: data.text }, kind === 'knowledge' ? 'rag' : 'example');
            close(); toast(item ? 'Saved to the API' : 'Added to the API'); await loadLive();
          } catch (err) { toast(`Not saved: ${err.message}`); e.target.disabled = false; }
          return;
        }
        if (item) Object.assign(item, data, { source: item.source === 'seed' ? 'edited' : item.source });
        else S.memory[kind].push({ id: uid(kind.slice(0, 4)), ...data, weight: 1, good: 0, bad: 0, uses: 0, source: 'manual' });
        touch(item || S.memory[kind].at(-1));
        store.save();
        close();
        render();
        toast(item ? 'Saved' : 'Added');
      } }, item ? 'Save' : 'Add')]);
  }

  function proposals() {
    const list = S.proposals.slice().sort((a, b) => (a.status === 'pending' ? -1 : 1) - (b.status === 'pending' ? -1 : 1) || b.createdAt - a.createdAt);
    if (!list.length) return h('div', { class: 'empty' }, h('h2', null, 'No proposals yet'), h('p', null, 'Switch the chat to Training mode and send something the agent does not know. It will draft a new intent or example here for you to approve.'), h('a', { class: 'btn', href: '#/chat' }, 'Open chat'));
    return h('div', { class: 'stack', 'data-anchor': 'memory/proposals', 'data-anchor-label': 'Proposals' }, h('p', { class: 'muted' }, 'Training mode drafts these when nothing fits well. Approved items join memory and become usable in Open and Strict mode.'),
      list.map((p) => h('div', { class: 'panel', style: { gap: '10px' }, 'data-anchor': `proposal/${p.id}` },
        h('div', { class: 'row' }, h('h3', { class: 'grow' }, p.kind === 'intent' ? `New intent: ${p.draft.name}` : `New example for ${titleCase(p.draft.intent)}`), h('span', { class: `chip${p.status === 'pending' ? ' ask' : p.status === 'accepted' ? ' good' : ''}` }, p.status), h('span', { class: 'small muted' }, ago(p.createdAt))),
        h('p', { class: 'small muted' }, p.reason),
        p.kind === 'intent' ? intentDraft(p) : h('p', null, `“${p.draft.user}”`),
        p.status === 'pending' ? h('div', { class: 'row' },
          h('button', { class: 'btn primary', onclick: () => decide(p, 'approve') }, icon('check'), 'Approve'),
          p.kind === 'example' ? h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Change intent', onchange: (e) => { p.draft.intent = e.target.value; store.save(); render(); } }, S.intents.map((i) => h('option', { value: i.name, selected: i.name === p.draft.intent }, titleCase(i.name)))) : null,
          h('button', { class: 'btn quiet', onclick: () => decide(p, 'reject') }, 'Reject')) : null)));
  }

  async function decide(p, verdict) {
    if (liveMode) {
      try {
        const body = verdict === 'approve' ? { name: p.draft.name, description: p.draft.description, examples: p.examples.filter(Boolean) } : {};
        await api(`/learning/proposals/${encodeURIComponent(p.id)}/${verdict}`, { method: 'POST', body });
        toast(verdict === 'approve' ? 'Approved in the API' : 'Rejected'); await loadLive();
      } catch (e) { toast(`Not ${verdict === 'approve' ? 'approved' : 'rejected'}: ${e.message}`); }
      return;
    }
    if (verdict === 'approve') { acceptProposal(S, p); toast('Approved and added to memory'); } else p.status = 'rejected';
    store.save(); render();
  }

  function intentDraft(p) {
    const name = h('input', { class: 'input', value: p.draft.name, onchange: (e) => { p.draft.name = e.target.value.trim().replace(/\s+/g, '_'); store.save(); } });
    const desc = h('textarea', { class: 'input', rows: 2, onchange: (e) => { p.draft.description = e.target.value; store.save(); } }, p.draft.description);
    return h('div', { class: 'stack' }, p.status === 'pending' ? h('div', { class: 'row' }, h('label', { class: 'field grow' }, h('span', null, 'Name'), name), h('label', { class: 'field grow' }, h('span', null, 'Description'), desc)) : h('p', null, p.draft.description),
      h('p', { class: 'small' }, `Examples: ${p.examples.map((e) => `“${e}”`).join(', ')}. Reply comes from knowledge, so add a fact under Knowledge before approving.`));
  }

  if (liveMode) loadLive(); else render();
  const off = store.on(() => {});
  return off;
}
