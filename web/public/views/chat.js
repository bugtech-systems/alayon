import { h, icon, clear, toast, fmt, ago } from '../ui/dom.js';
import { pipe, loopColumn } from '../ui/flow.js';
import { store, go } from '../app.js';
import { newSession, runTurn, MODES, STAGES } from '../engine/agent.js';
import { applyFeedback, titleCase } from '../engine/memory.js';
import { PERSONAS } from '../engine/sim.js';
import { isLive, live, liveTurn, mapLiveTurn, sendFeedback, loadIntents } from '../live.js';

// What the live agent is most likely doing at a given second (CPU models are slow).
const LIVE_PHASES = [[0, 'Reading the message and the customer'], [8, 'Classifying the intent'], [50, 'Calling tools and composing the reply'], [150, 'Still composing. The local model is slow on CPU']];
// Buttons map to what a customer would type, so the live agent sees real words.
const LIVE_ACTION_TEXT = { confirm: 'Oo, tuloy po', deny: 'Hindi na po, cancel na lang' };

const SAMPLES = [
  'Magkano po ang refill ng slim na galon?',
  'Order po ng 2 galon na slim, pa-deliver po bukas.',
  'Pira pa an galon nga akon gin-hulam?',
  'How much is a slim refill and also check my balance',
  'Pwede po ba magbayad thru GCash?',
  'Do you sell ice tubes for parties?',
];

export function mount(root, params) {
  const S = store.state;
  let session = S.sessions.find((s) => s.id === params.s) || S.sessions.filter((s) => s.source === 'chat').at(-1) || null;
  let selectedTurn = params.t || null;
  let busy = false;
  let iterTab = 0;
  let liveIntents = null;
  let abort = null;
  if (isLive()) loadIntents().then((x) => { liveIntents = x; }).catch(() => {});
  const engineOf = (s) => s?.engine || (isLive() ? 'live' : 'sandbox');

  const sessionsCol = h('aside', { class: 'sessions', 'aria-label': 'Conversations' });
  const head = h('div', { class: 'thread-head' });
  const thread = h('div', { class: 'thread', 'aria-live': 'polite' });
  const input = h('textarea', { class: 'input grow', rows: 1, placeholder: 'Write as a customer would text the store…', 'aria-label': 'Customer message' });
  const sendBtn = h('button', { class: 'btn primary', type: 'submit' }, icon('send'), 'Send');
  const suggests = h('div', { class: 'suggests' });
  const composer = h('div', { class: 'composer', 'data-anchor': 'chat/composer', 'data-anchor-label': 'Message box' },
    suggests,
    h('form', { onsubmit: (e) => { e.preventDefault(); send(input.value); } }, input, sendBtn));
  const inspector = h('aside', { class: 'inspector', 'aria-label': 'Turn inspector', 'data-anchor': 'chat/inspector', 'data-anchor-label': 'Turn inspector' });
  const layout = h('div', { class: 'chat' }, sessionsCol, h('section', { class: 'thread-col' }, head, thread, composer), inspector);
  root.append(layout);

  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(input.value); } });

  function ensureSession() {
    if (!session) {
      session = newSession({ mode: S.lastMode || 'open', source: 'chat' });
      session.engine = isLive() ? 'live' : 'sandbox';
      S.sessions.push(session);
    }
    return session;
  }

  function renderSessions() {
    clear(sessionsCol).append(
      h('button', { class: 'btn', style: { marginBottom: '12px' }, onclick: () => { session = null; selectedTurn = null; go('chat'); renderAll(); input.focus(); } }, icon('plus'), 'New conversation'),
      h('h2', null, 'Conversations'));
    const list = S.sessions.filter((s) => s.source === 'chat').slice().reverse();
    if (!list.length) sessionsCol.append(h('p', { class: 'small muted', style: { padding: '0 8px' } }, 'Nothing yet. Send a message to start one.'));
    for (const s of list) {
      sessionsCol.append(h('button', { class: 'ses', 'data-mode': s.mode, 'aria-current': s === session ? 'true' : null, onclick: () => { session = s; selectedTurn = null; go('chat', { s: s.id }); } },
        h('b', null, s.title), h('small', null, `${s.engine === 'live' ? 'Live, ' : ''}${MODES[s.mode].label}, ${s.turns.length} turn${s.turns.length === 1 ? '' : 's'}, ${ago(s.updatedAt || s.createdAt)}`)));
    }
    const sims = S.sessions.filter((s) => s.source === 'simulation').length;
    if (sims) sessionsCol.append(h('p', { class: 'small muted', style: { padding: '12px 8px 0' } }, `${sims} simulated run${sims > 1 ? 's' : ''} are under Reports.`));
  }

  function renderHead() {
    const mode = session?.mode || S.lastMode || 'open';
    const modes = h('div', { class: 'modes', role: 'radiogroup', 'aria-label': 'Agent mode', 'data-anchor': 'chat/modes', 'data-anchor-label': 'Mode switch' },
      Object.entries(MODES).map(([k, m]) => h('button', { type: 'button', role: 'radio', 'data-mode': k, 'aria-checked': k === mode ? 'true' : 'false', title: m.short, onclick: () => setMode(k) }, h('i'), m.label)));
    const persona = h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Customer number the messages come from', onchange: () => { const s = ensureSession(); const p = PERSONAS.find((x) => x.id === persona.value); s.customer = p.contact; s.ctx.known = p.contact ? { contact_number: p.contact } : {}; store.save(); } },
      PERSONAS.map((p) => h('option', { value: p.id, selected: (session?.customer ?? '09175550411') === p.contact }, p.label)));
    clear(head).append(
      h('h1', { style: { fontSize: 'var(--step-1)', marginRight: 'auto' } }, session?.title || 'New conversation',
        h('span', { class: `chip${engineOf(session) === 'live' ? ' live' : ''}`, style: { marginLeft: '10px', verticalAlign: 'middle' }, title: engineOf(session) === 'live' ? 'Turns go to the real agent in the AI API' : 'Turns run in the in-browser sandbox engine' }, engineOf(session) === 'live' ? 'Live API' : 'Sandbox')),
      modes, persona,
      h('button', { class: 'btn quiet inspect-btn', onclick: () => layout.classList.toggle('show-inspector'), title: 'Show the turn inspector' }, icon('inspect'), 'Inspect'),
      h('p', { class: 'mode-note' }, MODES[mode].detail));
  }

  function setMode(k) {
    S.lastMode = k;
    if (session) session.mode = k;
    store.save();
    renderHead();
    renderSessions();
  }

  function userLine(t) {
    const via = t.action ? { confirm: 'tapped Confirm', deny: 'tapped Cancel', change: 'tapped Change details', choose: 'picked an option', slots: 'filled the form' }[t.action.type] : null;
    return h('div', { class: 'msg user' }, t.input ? h('div', { class: 'bubble' }, t.input) : null, via ? h('span', { class: 'via' }, via) : null);
  }

  function agentLine(t, last) {
    const wrap = h('article', { class: `msg agent${t.id === selectedTurn ? ' active' : ''}`, 'data-mode': t.mode, 'data-anchor': `turn/${t.id}`, 'data-anchor-label': `Reply to “${(t.input || 'button').slice(0, 40)}”` });
    const intents = t.iterations.filter((i) => i.intent).map((i) => titleCase(i.intent));
    wrap.append(h('div', { class: 'agent-meta' },
      h('span', { class: 'mode-tag', 'data-mode': t.mode }, MODES[t.mode].label),
      intents.length ? h('span', { class: 'intent' }, intents.join(' → ')) : h('span', null, 'Asking which intent'),
      t.iterations[0]?.confidence != null ? h('span', { class: 'num' }, `confidence ${fmt(t.iterations[0].confidence)}`) : null,
      h('button', { class: 'btn quiet small', onclick: () => select(t.id) }, icon('inspect', 14), 'Inspect')));
    for (const it of t.iterations) {
      wrap.append(h('div', { class: 'row' }, pipe(it), h('span', { class: 'pipe-label' }, it.intent ? titleCase(it.intent) : 'Which intent?')));
    }
    wrap.append(h('div', { class: 'bubble' }, t.response.text));
    const ui = t.ui || {};
    if (ui.todo?.length > 1 || ui.todo?.some((x) => x.status === 'queued')) {
      wrap.append(h('ul', { class: 'todo', 'aria-label': 'Plan for this message' }, ui.todo.map((x) => h('li', { 'data-s': x.status }, icon(x.status === 'done' ? 'check' : x.status === 'failed' ? 'warn' : 'clock', 14), x.label, h('span', { class: 'muted' }, ` ${x.status}`)))));
    }
    if (last && t.awaiting === 'slots' && ui.slotForm) wrap.append(slotCard(ui.slotForm));
    if (last && t.awaiting === 'confirm' && ui.confirm) wrap.append(confirmCard(ui.confirm));
    if (last && t.awaiting === 'choice' && ui.choices) {
      wrap.append(h('div', { class: 'followups', role: 'group', 'aria-label': 'Choose what you meant' }, ui.choices.options.map((o) => h('button', { class: 'btn', onclick: () => send(o.label, { type: 'choose', intent: o.intent }) }, o.label, o.score != null ? h('span', { class: 'muted small num' }, fmt(o.score)) : null))));
    }
    if (last && ui.followups?.length) {
      wrap.append(h('div', { class: 'followups', role: 'group', 'aria-label': 'Suggested next steps' }, ui.followups.map((f) => h('button', { class: 'btn small', title: `Sends: ${f.send}`, onclick: () => send(f.send) }, f.label))));
    }
    if (t.response.variants) wrap.append(variantsBlock(t));
    wrap.append(feedbackBar(t));
    if (t.feedback?.changes?.length) {
      wrap.append(h('div', { class: 'learned' }, h('b', null, 'What the agent learned'), t.feedback.changes.slice(0, 5).map((c) => h('span', null, c.kind === 'weight' ? `${c.store}: “${trim(c.label, 40)}” weight ${c.before} → ${c.after}` : `Added to ${c.store}: ${c.label}`))));
    }
    const prop = t.iterations.find((i) => i.proposal);
    if (prop) wrap.append(h('div', { class: 'learned', style: { borderColor: 'var(--training)' } }, h('b', null, 'Training mode drafted a proposal'), h('span', null, 'Review it under Memory → Proposals before it can be used in Strict or Open mode.'), h('a', { href: '#/memory?tab=proposals' }, 'Review proposal')));
    return wrap;
  }

  function slotCard(form) {
    const inputs = {};
    const card = h('form', { class: 'card form', 'data-anchor': 'chat/slot-form', 'data-anchor-label': 'Slot form', onsubmit: (e) => {
      e.preventDefault();
      const values = Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value.trim()]));
      send(Object.values(values).filter(Boolean).join(', '), { type: 'slots', values });
    } }, h('h3', null, icon('form'), `Details for ${form.title.toLowerCase()}`));
    const grid = h('div', { class: 'form-grid' });
    for (const f of form.fields) {
      const el = f.options
        ? h('select', { class: 'input', name: f.name }, h('option', { value: '' }, 'Choose…'), f.options.map((o) => h('option', { selected: o === f.value }, o)))
        : h('input', { class: `input${f.error ? ' error' : ''}`, name: f.name, value: f.value ?? '', placeholder: f.example || '', inputmode: f.type === 'integer' ? 'numeric' : null, required: f.required, 'aria-invalid': f.error ? 'true' : null });
      inputs[f.name] = el;
      grid.append(h('label', { class: 'field' }, h('span', null, `${f.label}${f.required ? '' : ' (optional)'}`), el, f.error ? h('span', { class: 'err' }, f.error) : f.prompt ? h('span', { class: 'small muted' }, f.prompt) : null));
    }
    card.append(grid, h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'submit' }, 'Send details'), h('span', { class: 'small muted' }, 'Or answer in your own words below.')));
    setTimeout(() => card.querySelector('input:not([value]), input[value=""]')?.focus(), 0);
    return card;
  }

  function confirmCard(c) {
    return h('div', { class: 'card confirm', 'data-anchor': 'chat/confirm', 'data-anchor-label': 'Confirmation card' },
      h('h3', null, icon('review'), `Check before I go ahead: ${c.title.toLowerCase()}`),
      h('div', { class: 'lines' }, c.lines.map((l) => h('p', null, l))),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: () => send('Yes, go ahead', { type: 'confirm' }) }, icon('check'), 'Confirm'),
        h('button', { class: 'btn', onclick: () => (engineOf(session) === 'live' ? (input.focus(), toast('Type what to change, then send.')) : send('', { type: 'change' })) }, icon('edit'), 'Change details'),
        h('button', { class: 'btn quiet', onclick: () => send('No, cancel', { type: 'deny' }) }, 'Cancel')));
  }

  function variantsBlock(t) {
    return h('details', { class: 'variants', open: !t.feedback },
      h('summary', null, `Training wrote ${t.response.variants.length} replies. Pick the best to teach its style.`),
      t.response.variants.map((v) => h('div', { class: 'variant', 'data-picked': v.picked ? 'true' : 'false' },
        h('span', { class: 'chip' }, v.style), h('p', null, v.text),
        h('button', { class: 'btn small', disabled: !!t.feedback, onclick: () => rate(t, 'good', { variant: v }) }, v.picked ? 'Keep this' : 'Use this'))));
  }

  function feedbackBar(t) {
    const fb = t.feedback;
    const bar = h('div', { class: 'feedback', role: 'group', 'aria-label': 'Rate this reply' },
      h('button', { class: 'btn small good', 'aria-pressed': fb?.rating === 'good' ? 'true' : 'false', disabled: !!fb, onclick: () => rate(t, 'good') }, icon('thumbUp', 14), 'Good'),
      h('button', { class: 'btn small bad', 'aria-pressed': fb?.rating === 'bad' ? 'true' : 'false', disabled: !!fb, onclick: () => openBad() }, icon('thumbDown', 14), 'Bad'),
      fb?.correctIntent ? h('span', { class: 'chip' }, `Should be ${titleCase(fb.correctIntent)}`) : null,
      fb?.note ? h('span', { class: 'small muted' }, `“${fb.note}”`) : null);
    function openBad() {
      const sel = h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Correct intent' }, h('option', { value: '' }, 'Intent was right'), (t.live ? liveIntents || [] : S.intents).map((i) => h('option', { value: i.name }, titleCase(i.name))));
      const note = h('input', { class: 'input', style: { width: '220px' }, placeholder: 'What went wrong? (optional)', 'aria-label': 'Note' });
      bar.append(h('span', { class: 'small muted' }, 'Correct intent'), sel, note, h('button', { class: 'btn small primary', onclick: () => rate(t, 'bad', { correctIntent: sel.value || null, note: note.value }) }, 'Save feedback'));
      sel.focus();
    }
    return bar;
  }

  async function rate(t, rating, extra = {}) {
    if (t.live) {
      try {
        await sendFeedback(t.live.messageId, { rating, ...extra });
        t.feedback = { rating, correctIntent: extra.correctIntent || null, note: extra.note || '', at: Date.now(), live: true, changes: [] };
        S.feedback.push({ id: `fb_${Date.now().toString(36)}`, turnId: t.id, sessionId: session.id, mode: t.mode, changes: [], rating, intent: t.iterations[0]?.intent, correctIntent: extra.correctIntent || null, note: extra.note || '', at: Date.now(), live: true });
        store.save();
        toast(`${rating === 'good' ? 'Marked good' : 'Marked bad'}. Sent to the API learning loop.`);
      } catch (e) { toast(`Feedback not saved: ${e.message}`); }
      renderThread();
      renderInspector();
      return;
    }
    const changes = applyFeedback(S, t, { rating, ...extra });
    store.save();
    toast(`${rating === 'good' ? 'Marked good' : 'Marked bad'}. ${changes.length} memory change${changes.length === 1 ? '' : 's'}.`);
    renderThread();
    renderInspector();
  }

  function renderThread() {
    clear(thread);
    if (!session?.turns.length) {
      thread.append(h('div', { class: 'empty' },
        h('h2', null, 'Talk to the agent as a customer'),
        h('p', null, 'Each reply shows the loop it ran: understand, plan, clarify, process, review, respond, next. Rate replies to train it.'),
        h('div', { class: 'followups', style: { justifyContent: 'center', maxWidth: '560px' } }, SAMPLES.map((s) => h('button', { class: 'btn small', onclick: () => send(s) }, s)))));
      return;
    }
    session.turns.forEach((t, i) => thread.append(userLine(t), agentLine(t, i === session.turns.length - 1)));
    thread.scrollTop = thread.scrollHeight;
  }

  function renderSuggests() {
    clear(suggests);
    const last = session?.turns.at(-1);
    if (last?.awaiting === 'confirm') suggests.append(...['Oo, tuloy po', 'Hindi na po', 'Gawin nyong 3 galon'].map(chip));
    else if (session?.turns.length) suggests.append(...['Ano na status ng order ko?', 'May utang pa ba ako?', 'Pa-cancel po ng order ko'].map(chip));
    function chip(s) { return h('button', { type: 'button', onclick: () => send(s) }, s); }
  }

  function select(id) {
    selectedTurn = id;
    iterTab = 0;
    layout.classList.add('show-inspector');
    thread.querySelectorAll('.msg.agent').forEach((m) => m.classList.toggle('active', m.dataset.anchor === `turn/${id}`));
    renderInspector();
  }

  function renderInspector() {
    clear(inspector);
    const t = session?.turns.find((x) => x.id === selectedTurn) || session?.turns.at(-1);
    if (!t) {
      inspector.append(h('h2', null, 'Turn inspector'), h('p', { class: 'muted small' }, 'Send a message to see the loop, the intent scores, what each memory returned, and the tool calls.'), h('div', { class: 'column' }, loopColumn({ stages: {} })));
      return;
    }
    const it = t.iterations[iterTab] || t.iterations[0];
    inspector.append(h('div', { class: 'row' }, h('h2', { class: 'grow' }, `Turn ${t.n}`, h('span', { class: 'mode-tag', 'data-mode': t.mode }, MODES[t.mode].label)),
      h('button', { class: 'btn quiet small', onclick: () => go('reports', { s: session.id, t: t.id }) }, 'Flowchart'),
      h('button', { class: 'btn quiet small', 'aria-label': 'Close inspector', onclick: () => layout.classList.remove('show-inspector') }, icon('x', 14))));
    inspector.append(h('dl', { class: 'kv' }, h('dt', null, 'Message'), h('dd', null, t.input || '(button)'), h('dt', null, 'Language'), h('dd', null, t.dialect),
      h('dt', null, 'Details found'), h('dd', null, Object.keys(t.entities).length ? Object.entries(t.entities).map(([k, v]) => `${k}: ${v}`).join(', ') : 'none'), h('dt', null, 'Loop time'), h('dd', { class: 'num' }, t.live ? `${(t.ms / 1000).toFixed(1)} s` : `${t.ms} ms (simulated)`),
      t.live ? [h('dt', null, 'Models'), h('dd', null, Object.entries(t.live.models || {}).map(([k, v]) => `${k}: ${v}`).join(', ') || 'n/a'),
        h('dt', null, 'Stage times'), h('dd', { class: 'num small' }, Object.entries(t.live.timings || {}).filter(([k]) => k !== 'total').map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}s`).join(', ')),
        h('dt', null, 'Message id'), h('dd', { class: 'small' }, t.live.messageId || 'n/a')] : null));
    if (t.iterations.length > 1) {
      inspector.append(h('div', { class: 'iter-tabs', role: 'group', 'aria-label': 'Iterations in this turn' }, t.iterations.map((x, i) => h('button', { 'aria-pressed': i === iterTab ? 'true' : 'false', onclick: () => { iterTab = i; renderInspector(); } }, `${i + 1}. ${x.intent ? titleCase(x.intent) : 'choice'}`))));
    }
    if (!it) return;
    inspector.append(h('section', { class: 'sect' }, h('h3', null, 'Agent loop'), loopColumn(it)));

    const thr = t.live ? (it.threshold ?? 0.6) : t.mode === 'strict' ? S.settings.strictThreshold : S.settings.openThreshold;
    if (it.candidates.length) {
      inspector.append(h('section', { class: 'sect', 'data-anchor': 'chat/candidates', 'data-anchor-label': 'Intent candidates' }, h('h3', null, t.mode === 'training' ? 'Intent candidates (p = chance of being sampled)' : `Intent candidates (line = ${t.mode} threshold ${thr})`),
        h('div', { class: 'bars' }, it.candidates.map((c) => {
          const ex = it.exploration?.find((e) => e.intent === c.intent);
          return h('div', { class: 'bar-row', 'data-picked': c.intent === it.intent ? 'true' : 'false', title: `examples ${c.ex}, description ${c.desc}, transition bonus ${c.bonus}` },
            h('span', { class: 'lbl' }, titleCase(c.intent)),
            h('span', { class: 'track' }, h('span', { class: 'fill', style: { width: `${c.score * 100}%`, background: c.intent === it.intent ? 'var(--water)' : 'var(--line-2)' } }), t.mode !== 'training' ? h('span', { class: 'tick', style: { left: `${thr * 100}%` } }) : null),
            h('span', { class: 'num small' }, ex ? `p ${fmt(ex.p)}` : fmt(c.score)));
        }))));
    }
    const hits = [
      ...it.hits.procedures.map((p) => ({ store: 'procedures', label: `${p.title} (${p.steps} steps)`, v: `w ${p.weight}` })),
      ...it.hits.knowledge.map((k) => ({ store: 'knowledge', label: k.title, v: fmt(k.score) })),
      ...it.hits.examples.map((e) => ({ store: 'examples', label: `“${e.text}” → ${e.intent}`, v: fmt(e.score) })),
    ];
    const used = new Set(it.used.map((u) => u.id));
    inspector.append(h('section', { class: 'sect' }, h('h3', null, 'Memory retrieved'),
      h('div', { class: 'legend' }, h('span', null, h('i', { class: 'store-procedures' }), 'Procedures'), h('span', null, h('i', { class: 'store-knowledge' }), 'Knowledge'), h('span', null, h('i', { class: 'store-examples' }), 'Examples')),
      hits.length ? h('div', { class: 'hits' }, hits.map((x) => h('div', { class: 'hit' }, h('span', { class: `store store-${x.store}` }), h('span', null, x.label), h('span', { class: 'num muted' }, x.v)))) : h('p', { class: 'small muted' }, 'Nothing retrieved for this step.'),
      used.size ? h('p', { class: 'small muted' }, `${used.size} item${used.size > 1 ? 's' : ''} shaped this answer and will move with feedback.`) : null));
    if (it.procedure.length) {
      inspector.append(h('section', { class: 'sect' }, h('h3', null, 'Procedure followed'), h('ol', { class: 'steps' }, it.procedure.map((s) => h('li', null, h('span', { class: 'chip' }, s.type), h('span', { class: 'small', style: { gridColumn: 'span 2' } }, s.text))))));
    }
    if (Object.keys(it.slots).length || it.missing.length) {
      inspector.append(h('section', { class: 'sect' }, h('h3', null, 'Slots'), h('dl', { class: 'kv' }, Object.entries(it.slots).map(([k, v]) => [h('dt', null, k), h('dd', null, String(v))]), it.missing.map((k) => [h('dt', null, k), h('dd', { style: { color: 'var(--ask)' } }, 'missing')]))));
    }
    if (it.toolCalls.length) {
      inspector.append(h('section', { class: 'sect' }, h('h3', null, 'Tool calls'), it.toolCalls.map((c) => h('div', { class: 'tool' },
        h('div', { class: 'row' }, h('b', null, c.tool), c.write ? h('span', { class: 'chip ask' }, 'writes to POS') : h('span', { class: 'chip' }, 'read only'), h('span', { class: `chip ${c.ok ? 'good' : 'bad'}` }, c.ok ? 'ok' : 'failed')),
        h('span', null, c.summary), h('details', null, h('summary', null, 'Input and output'), h('pre', { class: 'json' }, JSON.stringify({ input: c.input, output: c.output || c.error }, null, 2)))))));
    }
    if (it.review.length) {
      inspector.append(h('section', { class: 'sect' }, h('h3', null, 'Review checks'), h('ul', { class: 'checks' }, it.review.map((r) => h('li', { 'data-ok': String(r.ok) }, icon(r.ok ? 'check' : 'warn', 14), h('span', null, r.check, r.note ? h('span', { class: 'muted' }, ` (${r.note})`) : null))))));
    }
    inspector.append(h('details', null, h('summary', null, 'Raw trace'), h('pre', { class: 'json' }, JSON.stringify(it, null, 2))));
  }

  async function send(text, action = null) {
    if (busy) return;
    text = (text || '').trim();
    if (!text && !action) return;
    const s = ensureSession();
    if (engineOf(s) === 'live') return sendLive(s, text, action);
    busy = true;
    sendBtn.disabled = true;
    input.value = '';
    const isNew = !s.turns.length;
    const t = runTurn(S, s, text, { action });
    if (isNew) { renderSessions(); history.replaceState(null, '', `#/chat?s=${s.id}`); }
    // Play the loop stage by stage, then show the reply.
    thread.querySelector('.empty')?.remove();
    thread.querySelectorAll('.card, .followups').forEach((el) => el.remove());
    thread.append(userLine(t));
    const live = h('article', { class: 'msg agent', 'data-mode': t.mode }, h('div', { class: 'agent-meta' }, h('span', { class: 'mode-tag', 'data-mode': t.mode }, MODES[t.mode].label), h('span', null, 'Working…')));
    thread.append(live);
    thread.scrollTop = thread.scrollHeight;
    const step = Math.max(40, S.settings.streamMs || 160);
    for (const it of t.iterations) {
      const row = h('div', { class: 'row' });
      live.append(row);
      for (const st of STAGES) {
        if (!it.stages[st.key] || it.stages[st.key].status === 'idle') continue;
        clear(row).append(pipe(it, st.key), h('span', { class: 'pipe-label' }, `${st.label}: ${it.stages[st.key].detail || ''}`.slice(0, 70)));
        await new Promise((r) => setTimeout(r, step));
      }
    }
    selectedTurn = t.id;
    iterTab = 0;
    store.save();
    renderAll();
    busy = false;
    sendBtn.disabled = false;
    input.focus();
  }

  async function sendLive(s, text, action) {
    if (!isLive()) { toast(live.signedIn ? 'This is a live conversation. Switch the source back to Live API to continue it.' : 'Sign in to the AI API to continue this live conversation.'); return; }
    if (action && LIVE_ACTION_TEXT[action.type]) text = LIVE_ACTION_TEXT[action.type];
    if (!text) return;
    busy = true;
    sendBtn.disabled = true;
    input.value = '';
    const isNew = !s.turns.length;
    if (isNew) { s.title = text.slice(0, 48); renderSessions(); history.replaceState(null, '', `#/chat?s=${s.id}`); }
    thread.querySelector('.empty')?.remove();
    thread.querySelectorAll('.card, .followups').forEach((el) => el.remove());
    thread.append(userLine({ input: text, action }));
    const started = Date.now();
    const phase = h('span', null, LIVE_PHASES[0][1]);
    const clock = h('span', { class: 'num' }, '0 s');
    abort = new AbortController();
    const stop = h('button', { class: 'btn quiet small', onclick: () => abort?.abort() }, icon('stop', 14), 'Stop waiting');
    const box = h('article', { class: 'msg agent', 'data-mode': s.mode }, h('div', { class: 'agent-meta live-wait' }, h('span', { class: 'mode-tag', 'data-mode': s.mode }, MODES[s.mode].label), h('i', { class: 'live-pulse', 'aria-hidden': 'true' }), phase, clock, stop));
    thread.append(box);
    thread.scrollTop = thread.scrollHeight;
    const tick = setInterval(() => {
      const sec = Math.round((Date.now() - started) / 1000);
      clock.textContent = `${sec} s`;
      phase.textContent = LIVE_PHASES.filter(([at]) => sec >= at).at(-1)[1];
    }, 1000);
    try {
      const r = await liveTurn({ text, sessionId: s.liveSessionId, contact: s.customer, mode: s.mode, signal: abort.signal });
      const t = mapLiveTurn(r, { input: text, action, mode: s.mode, n: s.turns.length + 1, sessionId: s.id });
      if (!t.ms) t.ms = Date.now() - started;
      s.liveSessionId = r.session_id || s.liveSessionId;
      s.turns.push(t);
      s.updatedAt = Date.now();
      selectedTurn = t.id;
      iterTab = 0;
      store.save();
    } catch (e) {
      toast(e.name === 'AbortError' ? 'Stopped waiting. The agent may still finish and save this turn on the server.' : `The agent did not answer: ${e.message}`);
      if (e.name !== 'AbortError') input.value = text;
    } finally {
      clearInterval(tick);
      abort = null;
      busy = false;
      sendBtn.disabled = false;
      renderAll();
      input.focus();
    }
  }

  function renderAll() {
    renderSessions();
    renderHead();
    renderThread();
    renderSuggests();
    renderInspector();
  }

  renderAll();
  if (params.t) select(params.t);
  input.focus();
  return () => abort?.abort();
}

const trim = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
