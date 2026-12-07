import { h, icon, clear, ago, toast } from '../ui/dom.js';
import { allNotes, saveNotes } from '../ui/annotate.js';

export function mount(root) {
  let show = 'open';
  const page = h('div', { class: 'page', style: { maxWidth: '880px' } });
  root.append(page);

  function render() {
    const notes = allNotes();
    const list = notes.filter((n) => show === 'all' || n.status === show);
    clear(page).append(
      h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Notes'), h('p', null, 'Turn on Annotate (or press A), click any outlined part of the studio and say what should change. Notes are saved to data/annotations.json so the next round of updates can work through them.'))),
      h('div', { class: 'tabs', role: 'tablist' }, [['open', 'Open'], ['resolved', 'Resolved'], ['all', 'All']].map(([k, l]) =>
        h('button', { class: 'tab', role: 'tab', 'aria-selected': show === k ? 'true' : 'false', onclick: () => { show = k; render(); } }, l, h('span', { class: 'n' }, k === 'all' ? notes.length : notes.filter((n) => n.status === k).length)))),
      list.length ? h('div', null, list.map(noteRow)) : h('div', { class: 'empty' }, h('h2', null, show === 'open' ? 'No open notes' : 'Nothing here'), h('p', null, 'Press A anywhere in the studio to start pinning notes.')));
  }

  function noteRow(n) {
    const idx = allNotes().indexOf(n) + 1;
    const reply = h('input', { class: 'input grow', placeholder: 'Reply or record what changed', 'aria-label': 'Reply' });
    return h('article', { class: 'note', 'data-status': n.status },
      h('div', { class: 'row' }, h('span', { class: 'pin', style: { position: 'static' } }, idx), h('b', { class: 'grow' }, n.kind), h('span', { class: 'chip' }, n.view), h('span', { class: 'small muted' }, ago(n.createdAt))),
      h('p', null, n.text),
      h('p', { class: 'small muted' }, `Pinned on “${n.label}”`),
      n.replies?.length ? h('div', { class: 'learned' }, n.replies.map((r) => h('span', null, `${r.text} (${ago(r.at)})`))) : null,
      h('div', { class: 'row' },
        h('a', { class: 'btn small', href: `#/${n.view}${n.params && Object.keys(n.params).length ? `?${new URLSearchParams(n.params)}` : ''}` }, 'Go to it'),
        reply, h('button', { class: 'btn small', onclick: async () => { if (!reply.value.trim()) return; (n.replies = n.replies || []).push({ text: reply.value.trim(), at: Date.now() }); await saveNotes(); render(); } }, 'Reply'),
        h('button', { class: 'btn small', onclick: async () => { n.status = n.status === 'open' ? 'resolved' : 'open'; await saveNotes(); render(); toast(n.status === 'resolved' ? 'Resolved' : 'Reopened'); } }, icon(n.status === 'open' ? 'check' : 'reset', 14), n.status === 'open' ? 'Resolve' : 'Reopen'),
        h('button', { class: 'btn quiet small', 'aria-label': 'Delete note', onclick: async () => { const all = allNotes(); all.splice(all.indexOf(n), 1); await saveNotes(); render(); } }, icon('trash', 14))));
  }

  render();
}
