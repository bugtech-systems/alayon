# Moving from the old sandbox to Agent Studio

Agent Studio (http://localhost:3101, `web/studio`) replaces the old sandbox
(http://localhost:3100, `web/public`) for training store agents. The sandbox still runs, for
offline demos on sample data. This page says what changes for the people who used it.
For each sandbox feature and where it went, see [studio-merge.md](studio-merge.md).

## Signing in and stores

| Before (sandbox) | Now (Studio) |
| --- | --- |
| One Studio admin login from `.env`, one agent | Sign in with your **POS account** (email and PIN). Every POS store you can open is its own tenant (`pos_<slug>`) with its own agent, intents, memory and settings. |
| No roles | POS roles map to Studio roles: owner, manager, cashier (staff). Cashiers can chat, use the Playground and read memory; trainers, managers and owners edit memory and intents; owners and managers approve, roll back, restore and change Settings. |
| — | The store switcher (top left) changes store. Sign-in opens the POS default store when it has an agent. |

## Where the work happens now

| Task | Sandbox | Studio |
| --- | --- | --- |
| Talk to the agent as a customer | Chat (Live or Sandbox source) | **Chat** (plain, rating only) or **Playground** (modes, POS customer, pipeline, logs, session context) |
| Confirm or cancel an order quote | Confirmation card | Playground confirmation card (Yes sends "Oo, tuloy po", No sends "Hindi na po") |
| Rate and correct a reply | Good / Bad bar | Playground Good, Bad, Annotate, Save as example; the bar then shows **what the agent learned** |
| Edit memory | Memory (three stores) | **Memory**: Procedures, Knowledge, Examples, Phrasings, each with usage and rating counts |
| Approve what Training mode found | Memory → Proposals | **Review** → Proposals → **Draft intent** (the model fills the whole intent form) → Approve (eval gate) |
| Compare modes on sample prompts | Simulate | **Reports → Simulation** |
| Run scripted scenarios | Simulate → Live scenarios | **Reports → Scenarios** |
| See how the agent did | Reports | **Reports** (live turns, lanes, modes compared, transitions, per-turn flowchart) |
| Notes pinned on the UI | Notes / Annotate | Not carried over; reviewer notes live on each reply (Annotate) |

## New in the Studio

- **Settings → AI server**: each store can point its agent at its own Ollama-compatible
  server (an AI API URL). **Test connection** lists the models it has. Leave it empty to use
  the server default (`OLLAMA_BASE_URL`). Owners and managers only.
- **Settings → Stores → Business template**: save a well-trained store as the template for its
  business type (`tpl_<type>`); new stores of that type start from it.
- **Settings → Stores → Copy training** between two stores you manage.
- **Models and tools**: one edit sheet per model, and **Process defaults** for which model runs
  each step (the default model moved here from Settings).
- **Intents**: full form, Check before save, versions and restore.

## What is not migrated

- Sandbox state (`webdata` volume: local memory edits, sessions, notes) stays in the sandbox.
  Anything worth keeping should be re-entered in the Studio, where it is versioned per store.
- The in-browser engine: the Studio only talks to the real agent. See
  [studio-merge.md](studio-merge.md) for why.

## Needs a POS change (not done here)

- Grouping stores by business: the POS store list has no business id, so Settings → Stores lists every
  store you can open rather than grouping them.
- A separate trainer permission: the POS has no `ai.*` permission, so "trainer" is a Studio
  role only; POS cashiers map to staff.
