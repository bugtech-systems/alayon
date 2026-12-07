// Annotations: pin a note on any part of the studio. Notes are saved to
// data/annotations.json so the next round of updates can work through them.

import { h, icon, clear, toast } from './dom.js';

let notes = [];
let on = false;
let getRoute = () => ({});

export const allNotes = () => notes;
export const openNotesCount = () => notes.filter((n) => n.status === 'open').length;

export async function saveNotes() {
  await fetch('/studio/annotations', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(notes) });
  window.dispatchEvent(new Event('notes-changed'));
  refreshPins();
}

export async function initAnnotations(routeFn) {
  getRoute = routeFn;
  try { notes = await (await fetch('/studio/annotations')).json(); } catch { notes = []; }
  const btn = document.getElementById('annotate-toggle');
  btn.append(icon('pin', 18), h('span', { class: 'lbl' }, 'Annotate'));
  btn.addEventListener('click', () => toggle());
  document.addEventListener('keydown', (e) => {
    const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
    if (!typing && (e.key === 'a' || e.key === 'A') && !e.metaKey && !e.ctrlKey) toggle();
    if (e.key === 'Escape' && on) toggle(false);
  });
  document.addEventListener('click', (e) => {
    if (!on) return;
    const target = e.target.closest('[data-anchor]');
    if (!target || e.target.closest('.popover, .annot-bar')) return;
    e.preventDefault();
    e.stopPropagation();
    compose(target, e.clientX, e.clientY);
  }, true);
  const view = document.getElementById('view');
  let t;
  new MutationObserver((muts) => {
    if (muts.every((m) => [...m.addedNodes, ...m.removedNodes].every((n) => n.classList?.contains('pin')))) return;
    clearTimeout(t);
    t = setTimeout(refreshPins, 150);
  }).observe(view, { childList: true, subtree: true });
}

function toggle(force) {
  on = force ?? !on;
  document.body.classList.toggle('annotating', on);
  document.getElementById('annotate-toggle').setAttribute('aria-pressed', on);
  document.querySelector('.annot-bar')?.remove();
  if (on) {
    document.body.append(h('div', { class: 'annot-bar', role: 'status' }, 'Click any outlined area to pin a note', h('button', { onclick: () => toggle(false) }, 'Done (Esc)')));
  }
}

function labelFor(el) {
  return el.dataset.anchorLabel || el.querySelector('h1, h2, h3, b')?.textContent?.trim().slice(0, 60) || el.textContent.trim().slice(0, 60);
}

export function compose(target, x, y, existing = null) {
  document.querySelector('.popover')?.remove();
  const label = existing?.label || labelFor(target);
  const text = h('textarea', { class: 'input', rows: 4, placeholder: 'What should change here? Corrections, ideas, questions…', 'aria-label': 'Note' }, existing?.text || '');
  const kind = h('select', { class: 'input', 'aria-label': 'Kind of note' }, ['Change request', 'Bug', 'Question', 'Training data'].map((k) => h('option', { selected: existing?.kind === k }, k)));
  const pop = h('div', { class: 'popover', role: 'dialog', 'aria-label': 'Pin a note' },
    h('div', null, h('b', null, existing ? 'Edit note' : 'Pin a note'), h('p', { class: 'small muted' }, `On: ${label}`)),
    kind, text,
    h('div', { class: 'row', style: { justifyContent: 'flex-end' } },
      h('button', { class: 'btn quiet small', onclick: () => pop.remove() }, 'Cancel'),
      h('button', { class: 'btn primary small', onclick: async () => {
        if (!text.value.trim()) { text.focus(); return; }
        if (existing) Object.assign(existing, { text: text.value.trim(), kind: kind.value, updatedAt: Date.now() });
        else {
          const r = getRoute();
          notes.push({ id: `note_${Date.now().toString(36)}`, anchor: target.dataset.anchor, label, view: r.view, params: r.params, kind: kind.value, text: text.value.trim(), status: 'open', createdAt: Date.now(), replies: [] });
        }
        pop.remove();
        await saveNotes();
        toast(existing ? 'Note updated' : 'Note pinned. Find all notes under Notes.');
      } }, existing ? 'Save note' : 'Pin note')));
  pop.style.left = `${Math.min(x, innerWidth - 340)}px`;
  pop.style.top = `${Math.min(y, innerHeight - 280)}px`;
  document.body.append(pop);
  text.focus();
}

export function refreshPins() {
  document.querySelectorAll('.pin').forEach((p) => p.remove());
  const r = getRoute();
  const open = notes.filter((n) => n.status === 'open' && n.view === r.view);
  open.forEach((n) => {
    const el = document.querySelector(`[data-anchor="${CSS.escape(n.anchor)}"]`);
    if (!el) return;
    if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
    const idx = notes.indexOf(n) + 1;
    const pin = h('button', { class: 'pin', title: `${n.kind}: ${n.text}`, 'aria-label': `Note ${idx}: ${n.text}`, style: { top: '-10px', right: '-8px' }, onclick: (e) => { e.stopPropagation(); compose(el, e.clientX, e.clientY, n); } }, String(idx));
    el.append(pin);
  });
}

export { clear };
