import { h, icon, clear, toast, dialog } from './ui/dom.js';
import { initAnnotations, openNotesCount, refreshPins } from './ui/annotate.js';
import { live, isLive, checkApi, login, logout, api } from './live.js';

const VIEWS = [
  { id: 'chat', label: 'Chat', icon: 'chat', load: () => import('./views/chat.js') },
  { id: 'simulate', label: 'Simulate', icon: 'sim', load: () => import('./views/simulate.js') },
  { id: 'memory', label: 'Memory', icon: 'memory', load: () => import('./views/memory.js') },
  { id: 'intents', label: 'Intents', icon: 'intents', load: () => import('./views/intents.js') },
  { id: 'reports', label: 'Reports', icon: 'reports', load: () => import('./views/reports.js') },
  { id: 'notes', label: 'Notes', icon: 'notes', load: () => import('./views/notes.js') },
];

// ---- Store: one state object, saved to the local server -------------------
export const store = {
  state: null,
  saveTimer: null,
  listeners: new Set(),
  async load() {
    const res = await fetch('/studio/state');
    this.state = await res.json();
    setSave(this.state.savedAt ? `Saved ${new Date(this.state.savedAt).toLocaleTimeString()}` : 'Sandbox seeded from api/data');
  },
  save() {
    setSave('Saving…');
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(async () => {
      try {
        const res = await fetch('/studio/state', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(this.state) });
        if (!res.ok) throw new Error((await res.json()).error);
        setSave(`Saved ${new Date().toLocaleTimeString()}`);
      } catch (e) {
        setSave(`Not saved: ${e.message}. Is the server running?`);
      }
    }, 500);
    this.emit();
  },
  async reset() {
    const res = await fetch('/studio/reset', { method: 'POST' });
    this.state = await res.json();
    setSave('Reset to seed data');
    this.emit();
  },
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  emit() { for (const fn of this.listeners) fn(); renderNav(); },
};

function setSave(text) {
  document.getElementById('save-state').textContent = text;
}

// ---- Router ---------------------------------------------------------------
export function go(view, params = {}) {
  const q = new URLSearchParams(params).toString();
  location.hash = `#/${view}${q ? `?${q}` : ''}`;
}

export function route() {
  const [path, q] = location.hash.replace(/^#\/?/, '').split('?');
  return { view: VIEWS.find((v) => v.id === path) ? path : 'chat', params: Object.fromEntries(new URLSearchParams(q || '')) };
}

let cleanup = null;
async function render() {
  const { view, params } = route();
  renderNav();
  const def = VIEWS.find((v) => v.id === view);
  const mod = await def.load();
  if (cleanup) cleanup();
  const root = clear(document.getElementById('view'));
  root.scrollTop = 0;
  cleanup = mod.mount(root, params) || null;
  document.title = `${def.label} · Alayon Agent Studio`;
  refreshPins();
}

function renderNav() {
  const { view } = route();
  const nav = clear(document.getElementById('nav'));
  const pending = isLive() ? (store.liveCounts?.proposals || 0) : store.state?.proposals?.filter((p) => p.status === 'pending').length || 0;
  const notes = openNotesCount();
  for (const v of VIEWS) {
    const count = v.id === 'memory' ? pending : v.id === 'notes' ? notes : 0;
    nav.append(h('a', { class: 'nav', href: `#/${v.id}`, 'aria-current': v.id === view ? 'page' : null },
      icon(v.icon, 18), h('span', { class: 'lbl' }, v.label), count ? h('span', { class: 'count', title: v.id === 'memory' ? 'Proposals waiting for review' : 'Open notes' }, count) : null));
  }
}

// ---- Connection: live API or local sandbox ----------------------------------
function renderConn() {
  const btn = clear(document.getElementById('conn-toggle'));
  const on = isLive();
  btn.dataset.state = on ? 'live' : live.signedIn ? 'sandbox' : live.reachable ? 'signed-out' : 'offline';
  btn.title = on ? `Live AI API, signed in as ${live.user?.username || 'user'}` : 'Using the in-browser sandbox';
  btn.append(icon('plug', 18), h('span', { class: 'lbl' }, on ? `Live: ${live.user?.username || 'API'}` : live.reachable ? 'Sandbox (connect API)' : 'Sandbox (API offline)'));
}

export function openConnection() {
  const user = h('input', { class: 'input', name: 'username', autocomplete: 'username', value: live.user?.username || '' });
  const pass = h('input', { class: 'input', name: 'password', type: 'password', autocomplete: 'current-password' });
  const err = h('p', { class: 'small', style: { color: 'var(--bad)' }, role: 'alert' });
  const status = h('p', { class: 'small muted' }, live.reachable ? 'The AI API is reachable.' : 'The AI API is not reachable. Start it with docker compose up, or keep using the sandbox.');
  const body = h('div', { style: { display: 'grid', gap: '12px' } }, status,
    live.signedIn
      ? h('p', null, `Signed in as ${live.user?.username} (${live.user?.role || 'user'}). Live mode sends chat turns to the real agent, and edits memory and intents in the API database.`)
      : h('form', { style: { display: 'grid', gap: '10px' }, onsubmit: (e) => { e.preventDefault(); signIn(); } },
        h('label', { class: 'field' }, h('span', null, 'Username'), user), h('label', { class: 'field' }, h('span', null, 'Password'), pass), h('button', { type: 'submit', hidden: true })),
    err);
  let closeFn;
  async function signIn() {
    err.textContent = '';
    try { await login(user.value.trim(), pass.value); live.source = 'live'; closeFn(); toast('Signed in. Live mode is on.'); } catch (e) { err.textContent = e.message; }
  }
  closeFn = dialog('Connect to the AI API', body, (close) => live.signedIn ? [
    h('button', { class: 'btn quiet', onclick: () => { logout(); close(); toast('Signed out. Using the sandbox.'); } }, 'Sign out'),
    h('button', { class: 'btn', onclick: () => { live.source = live.source === 'live' ? 'sandbox' : 'live'; close(); } }, live.source === 'live' ? 'Use sandbox' : 'Use live API'),
    h('button', { class: 'btn primary', onclick: close }, 'Done'),
  ] : [
    h('button', { class: 'btn quiet', onclick: close }, 'Keep sandbox'),
    h('button', { class: 'btn primary', disabled: !live.reachable, onclick: signIn }, 'Sign in'),
  ]);
  if (!live.signedIn) setTimeout(() => (user.value ? pass : user).focus(), 0);
}

function initTheme() {
  const btn = document.getElementById('theme-toggle');
  const saved = (() => { try { return localStorage.getItem('theme'); } catch { return null; } })();
  if (saved) document.documentElement.dataset.theme = saved;
  btn.append(icon('moon', 18), h('span', { class: 'lbl' }, 'Theme'));
  btn.addEventListener('click', () => {
    const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.dataset.theme = dark ? 'light' : 'dark';
    try { localStorage.setItem('theme', document.documentElement.dataset.theme); } catch {}
    window.dispatchEvent(new Event('themechange'));
  });
}

(async function start() {
  initTheme();
  try {
    await store.load();
  } catch {
    clear(document.getElementById('view')).append(h('div', { class: 'empty' }, h('h2', null, 'The studio server is not reachable'), h('p', null, 'Start it with docker compose up (or npm start in web/), then reload this page.')));
    return;
  }
  await checkApi();
  if (isLive()) {
    toast(`Live mode: signed in as ${live.user?.username}`);
    api('/learning/proposals?limit=200').then((r) => { store.liveCounts = { proposals: (r.rows || []).filter((p) => p.status === 'pending').length }; renderNav(); }).catch(() => {});
  }
  const conn = document.getElementById('conn-toggle');
  conn.addEventListener('click', openConnection);
  renderConn();
  window.addEventListener('auth-changed', () => { renderConn(); render(); });
  await initAnnotations(() => route());
  window.addEventListener('hashchange', render);
  window.addEventListener('notes-changed', renderNav);
  render();
})();

export { toast };
