# Agent Studio guide

Open Agent Studio at http://localhost:3101. The old sandbox (http://localhost:3100) remains for offline experiments with sample data. Both frontends live under `web/`. Agent Studio uses the current POS store from your sign-in.

## Agent Studio

Every screen of the old sandbox now has a home in the Studio (http://localhost:3101). The sandbox on :3100 stays for offline, sample-data experiments only.

- **Chat** is a plain chat for live testing: the agent in Open mode, train mode off. Each reply has thumbs up and down; the latest reply also has **Regenerate**, which rewinds the session to before that turn and asks the agent again. Regenerate is refused when the reply already wrote to the POS (an order was placed).
- **Playground** is where modes live (Strict, Open, Training), with POS customer, skip tools, temperature and (owners, managers) models. The inspector has **Pipeline** (the seven loop stages), **Flow** (a flowchart of the path the selected turn took: understand, plan, ask for details, confirm, process, review, respond, next intent), **Logs** and **Session context**. **Customize agent** opens the store's reply style, creativity, reply length, confidence and ambiguity thresholds, trained examples per reply, fallback and hand-off text; owners and admins can save, others can read.
- **Memory** separates procedures, knowledge, examples, and intent phrasings, with a retrieval preview.
- **Intents** lists the catalog by scope, or as a **Flow map** (every intent and its next intents; write tools marked, inactive intents dashed). The editor has tabs for Basics, **Slots** (name, type, required, label, prompt, example, limits, order; each slot shows the tool arguments it feeds), **Tools** (main tool and argument-to-slot mapping, other allowed tools; write tools always ask for confirmation), Replies, Flow (next intents, complete into, fallback, terminal), Examples and Versions (restore). **Check** validates the draft on the API before saving; saving makes a new version.
- **Review** shows learning proposals and related messages. Owners and managers can approve or reject them.
- **Scenarios** previews scripted prompts and goal checks, starts confirmed POS runs, and shows the outcome of each check.
- **Reports** has three tabs. **Live agent** filters real turns by date, mode, intent and session. It shows **Conversations** (one lane per session, one block per turn, marked answered, asked or fell back), the selected turn's input, output, loop flowchart and stages, **Modes compared** (turns, confidence, fallbacks, guards and reply time for Strict, Open and Training), turns over time, intent patterns (a transition heatmap), intents handled, stage time and feedback. **Simulation** runs a list of customer messages (or a persona set) through each chosen mode on fresh sessions, side by side, with optional expected intents for a pass/fail count, median time and CSV export; an order stops at the confirmation question, so nothing is written to the POS. **Scenario outcomes** summarises recent scenario runs.
- **Stores** shows every store on the POS account: agent on/off, train mode, intents, approved examples, last 7 days (turns, fallback rate, median reply time) and the last scenario run; opens a store, starts the agent of a store that has none, and copies intents and approved examples between stores (owners and managers of both).
- **Models and tools** lists the registered models (installed in Ollama or not, active, temperature), tests a model directly, lists the POS tools (read or write, arguments, which intents use them) and shows the recent tool call log.
- **Settings** switches the agent and auto-reply, sets Train Mode (off, guided, free) and the default model, and holds the same reply customization as the Playground.

## Local verification

Run the API tests against the separate Compose test database and the sandbox tests against sample data.

```powershell
docker compose --profile test run --rm -T api-test
npm --prefix web test
docker compose up -d --build --wait
```

The automated suites cover learning drafts and review, annotation edits, feedback weights, mode gates, report filtering, confirmation before simulated writes, and custom prompt goals across modes. A healthy container confirms startup. Testing a signed-in Studio session or a real POS transaction is a separate check.

## Sandbox or connected web workspace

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
