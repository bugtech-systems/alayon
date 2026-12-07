# Agent Studio guide

The Studio (`web/`) is where you talk to the agent, rate it, and shape what it knows. Open http://localhost:3100.

## Live or Sandbox

The control at the bottom of the sidebar picks where turns and edits go:

| Source | Turns | Memory and intents | POS |
|---|---|---|---|
| **Live API** (green) | The real agent, `POST /api/playground/turn` | Read and written in the API database | Real reads; writes only after a yes |
| **Sandbox** (amber or grey) | An in-browser engine (`web/public/engine`) | A local copy of `api/data`, saved in the `webdata` volume | A sample, nothing real |

Sign in with an API login (the owner from `.env`, or any user made with `user-password.js`) to switch to Live. The session is kept in the browser until it expires or you sign out. A conversation stays on the source it started on.

## Screens

| Screen | Live | Sandbox |
|---|---|---|
| **Chat** | Sends each message to the agent, with an elapsed timer and Stop waiting. Shows the seven loop stages, intent and confidence, confirmation card (Confirm sends "Oo, tuloy po", Cancel sends "Hindi na po"), a form for missing slots, and Good/Bad feedback with a corrected intent, sent to the API learning loop. The inspector shows retrieval hits, tool calls, guards, models and per-stage times. | Same UI, simulated loop and tools; feedback moves weights in the local memory. |
| **Simulate** | **Live scenarios**: pick scripted scenarios from `api/data/scenarios`, run them on the real agent and POS in the background, and watch pass/fail and checks per scenario. Scenarios marked *writes* create real orders and cancel them afterwards. | Run a prompt or scenario toward a goal in each mode and compare. |
| **Memory** | Knowledge and examples from `ai_training` (add, edit, delete), published procedures (read only), proposals (approve or reject), and a retrieval probe over the vector index. | The three stores with weights, local edits, and proposals from Training mode. |
| **Intents** | The API catalog; edits save with `PATCH /api/intents/:id`. | The local catalog. |
| **Reports** | **Live agent**: real turns, median turn time, fallbacks, confirmations, time per stage, intents, tool calls, guards (from `/api/analytics/loop/summary`). Below it, charts over the conversations in this Studio. | Intent sequences, transitions, confidence, mode comparison, feedback, memory use, stage time, and a per-turn flowchart. |
| **Notes** | Annotations pinned anywhere with Annotate (or the A key), stored in `webdata`. | Same. |

## Modes

| Mode | What it does |
|---|---|
| Strict | Only follows trained intents and procedures, deterministically. Asks or falls back when nothing clears the threshold. |
| Open | Chooses from the intent catalog and follows its procedure. Never invents an intent. |
| Training | Explores close candidates and drafts proposals for weak matches; nothing it drafts is used until approved. |

See [architecture.md](architecture.md#studio-modes-and-the-api) for how each maps onto the API.

## Studio server

`web/server.js` has no dependencies. Endpoints of its own:

- `GET/PUT /studio/state`, `POST /studio/reset`: sandbox state (`DATA_DIR/state.json`), seeded from `SEED_DIR` (`api/data`).
- `GET/PUT /studio/annotations`
- `GET /studio/config`: whether the API is reachable.

Everything under `/api/*` and `/health` is proxied to `API_URL`.
