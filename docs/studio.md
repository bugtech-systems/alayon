# Agent Studio guide

Open Agent Studio at http://localhost:3101. The old sandbox (http://localhost:3100) remains for offline experiments with sample data. Both frontends live under `web/`. Agent Studio uses the current POS store from your sign-in.

## Agent Studio

Every screen of the old sandbox now has a home in the Studio (http://localhost:3101). The sandbox on :3100 stays for offline, sample-data experiments only.

- **Chat** is a plain chat for live testing: the agent in Open mode, train mode off. Each reply has thumbs up and down; the latest reply also has **Regenerate**, which rewinds the session to before that turn and asks the agent again. Regenerate is refused when the reply already wrote to the POS (an order was placed).
- **Playground** is where modes live (Strict, Open, Training), with POS customer, skip tools, temperature and (owners, managers) models. The inspector has **Pipeline** (the seven loop stages), **Flow** (a flowchart of the path the selected turn took: understand, plan, ask for details, confirm, process, review, respond, next intent), **Logs** and **Session context**. Chat cards appear under the latest reply: a **details form** built from the intent's slot schema (labels, hints, examples, choices, number limits) when the agent asks for slots; a **confirmation card** with the POS tool and its arguments and Confirm ("Oo, tuloy po"), Change details and Cancel ("Hindi na po"); **Which did you mean?** with the top three intents when the turn was ambiguous or below the intent's confidence threshold; and **Next steps**, a to-do list for what the agent waits for plus a one-tap follow-up with the next intent's first approved phrasing. The Pipeline tab starts with **Intent candidates**: the top five intents the turn considered (classifier, memory and flow scores merged), the threshold line, and **Use this intent**, which runs the latest turn again with that intent (never a turn that wrote to the POS) and sends the pick to Review. **Show alternatives** writes two more replies in other styles from the same facts and tool results (no tools run, nothing is written); **Pick this one** sends the preferred reply to Review. Trainers, managers and owners see these training controls. After Good, Bad or Annotate the reply shows **What the agent learned**: the procedure, facts, examples and phrasings it used, and how the rating moved each example's retrieval weight. **Customize agent** opens the store's reply style, creativity, reply length, confidence and ambiguity thresholds, trained examples per reply, fallback and hand-off text; owners and admins can save, others can read.
- **Memory** separates procedures, knowledge, examples, and intent phrasings, with a retrieval preview. Each record shows how often it shaped a reply in the last 90 days, how those replies were rated and, for examples, the retrieval weight (0.8 to 1.2) the ratings give it.
- **Intents** lists the catalog by scope, or as a **Flow map** (every intent and its next intents; write tools marked, inactive intents dashed). The editor has tabs for Basics, **Slots** (name, type, required, label, prompt, example, limits, order; each slot shows the tool arguments it feeds), **Tools** (main tool and argument-to-slot mapping, other allowed tools; write tools always ask for confirmation), Replies, Flow (next intents, complete into, fallback, terminal), Examples and Versions (restore). **Check** validates the draft on the API before saving; saving makes a new version.
- **Review** has four tabs. **Proposals**: messages the agent could not place, grouped by similarity; **Draft intent** asks the model to fill the whole intent form (slots, tools, replies, flow, examples, a suggested procedure), marks the tabs it drafted and runs Check; owners and managers approve (the eval gate then tests the new intent and the existing ones, and rolls back on failure, listing the messages it got wrong) or reject with a note. **Held replies**: Guided Train Mode replies waiting to be sent, corrected or discarded. **Suggestions**: trainer picks waiting for an owner or manager, grouped as intent picks, preferred replies and corrected replies (an Annotate correction lands here too). Nothing changes the agent until a pick is approved, singly or in bulk; approval adds a phrasing or an example, moves the quality of the memory the turn used (±0.05) and rates the original reply, and shows **What the agent learned** with each change before and after. **Rated replies**: thumbs and corrections from Chat and the Playground, with Save as example (choose the intent and language first).
- **Scenarios** holds the store's own scenarios: customer messages to start with, a persona who answers the agent's questions from its slot answers, and a goal (the agent asks to confirm, or reaches an intent, with given details, words in the reply and a turn limit). Built-in templates from `api/data/scenarios` can be copied in. **Run** plays the ticked scenarios in Strict, Open and Training on fresh `simulation` sessions and fills a scenario × mode grid (reached or missed, turns, questions, time); a cell shows the path and links to the conversation in Reports. A simulation never sends a yes, so nothing is written to the POS, and simulated turns stay out of live reports. **Stores → copy** can take scenarios and personas along (`scenarios: true`).
- **Reports** has three tabs. **Live agent** filters real turns by date, mode, intent and session. It shows **Conversations** (one lane per session, one block per turn, marked answered, asked or fell back), the selected turn's input, output, loop flowchart and stages, **Modes compared** (turns, confidence, fallbacks, guards and reply time for Strict, Open and Training), turns over time, intent patterns (a transition heatmap), intents handled, stage time and feedback. **Simulation** runs a list of customer messages (or a persona set) through each chosen mode on fresh sessions, side by side, with optional expected intents for a pass/fail count, median time and CSV export; an order stops at the confirmation question, so nothing is written to the POS. **Scenarios** runs one scripted scenario from `api/data/scenarios` on the live agent and POS (tick to confirm first; scenarios marked *writes* create real orders and cancel them afterwards), lists the latest 20 runs with their totals, and shows each run's turns and checks with a Markdown report download.
- Switch stores using the store dropdown. Each store keeps its own agent, intents, and training data.
- **Models and tools** has three tabs. **Models** lists the registered models (installed in Ollama or not, active); **New model** and each row's **Edit** open the same sheet (base model, description, system instruction, temperature, context length, top P; a model's name is fixed once created because intents and settings refer to it). **Process defaults** picks the registered model for each step: default reply, intent classification, reply composition, fallback and embeddings. **Test a model** talks to a model directly, and **Install from Ollama** pulls a base model onto the AI server. **Tools** holds custom tools (below) and every tool the agent can call (read or write, arguments, which intents use it). **Tool log** shows recent tool calls.
- **Settings** switches the agent and auto-reply, sets Train Mode (off, guided, free) and holds the same reply customization as the Playground (the models themselves are set in **Models and tools**). **AI server** sets the store's AI API URL (any Ollama-compatible server): **Test connection** checks `/api/tags` (or `/health`) within 5 s and lists the models; saving switches chat, classify, compose and embeddings for that store, and **Use server default** goes back to `OLLAMA_BASE_URL`. Owners and managers only; cloud metadata and link-local addresses are refused. **Stores** (owners and managers) copies intents and approved examples from one store you manage to another, and saves the open store as the business template for its type (`tpl_<type>`), which new stores of that type start from.

## Local verification

Run the API tests against the separate Compose test database and the sandbox tests against sample data.

```powershell
docker compose --profile test run --rm -T api-test
npm --prefix web test
docker compose up -d --build --wait
```

The automated suites cover learning drafts and review, annotation edits, feedback weights, mode gates, report filtering, confirmation before simulated writes, and custom prompt goals across modes. A healthy container confirms startup. Testing a signed-in Studio session or a real POS transaction is a separate check.

## Old sandbox (port 3100)

The rest of this page describes the old sandbox, kept for offline demos. See [studio-migration.md](studio-migration.md) and [studio-merge.md](studio-merge.md).

### Sandbox or connected web workspace

The control at the bottom of the sidebar picks where turns and edits go:

| Source | Turns | Memory and intents | POS |
|---|---|---|---|
| **Live API** (green) | The real agent, `POST /api/playground/turn` | Read and written in the API database | Real reads; writes only after a yes |
| **Sandbox** (amber or grey) | An in-browser engine (`web/public/engine`) | A local copy of `api/data`, saved in the `webdata` volume | A sample, nothing real |

Sign in with an API login (the owner from `.env`, or any user made with `user-password.js`) to switch to Live. The session is kept in the browser until it expires or you sign out. A conversation stays on the source it started on.

### Screens

| Screen | Live | Sandbox |
|---|---|---|
| **Chat** | Sends each message to the agent, with an elapsed timer and Stop waiting. Shows the seven loop stages, intent and confidence, confirmation card (Confirm sends "Oo, tuloy po", Cancel sends "Hindi na po"), a form for missing slots, and Good/Bad feedback with a corrected intent, sent to the API learning loop. The inspector shows retrieval hits, tool calls, guards, models and per-stage times. | Same UI, simulated loop and tools; feedback moves weights in the local memory. |
| **Simulate** | **Live scenarios**: pick scripted scenarios from `api/data/scenarios`, run them on the real agent and POS in the background, and watch pass/fail and checks per scenario. Scenarios marked *writes* create real orders and cancel them afterwards. | Run a prompt or scenario toward a goal in each mode and compare. |
| **Memory** | Knowledge and examples from `ai_training` (add, edit, delete), published procedures (read only), proposals (approve or reject), and a retrieval probe over the vector index. | The three stores with weights, local edits, and proposals from Training mode. |
| **Intents** | The API catalog; edits save with `PATCH /api/intents/:id`. | The local catalog. |
| **Reports** | **Live agent**: real turns, median turn time, fallbacks, confirmations, time per stage, intents, tool calls, guards (from `/api/analytics/loop/summary`). Below it, charts over the conversations in this Studio. | Intent sequences, transitions, confidence, mode comparison, feedback, memory use, stage time, and a per-turn flowchart. |
| **Notes** | Annotations pinned anywhere with Annotate (or the A key), stored in `webdata`. | Same. |

### Modes

| Mode | What it does |
|---|---|
| Strict | Only follows trained intents and procedures, deterministically. Asks or falls back when nothing clears the threshold. |
| Open | Chooses from the intent catalog and follows its procedure. Never invents an intent. |
| Training | Explores close candidates and drafts proposals for weak matches; nothing it drafts is used until approved. |

See [architecture.md](architecture.md#studio-modes-and-the-api) for how each maps onto the API.

### Sandbox server

`web/server.js` has no dependencies. Endpoints of its own:

- `GET/PUT /studio/state`, `POST /studio/reset`: sandbox state (`DATA_DIR/state.json`), seeded from `SEED_DIR` (`api/data`).
- `GET/PUT /studio/annotations`
- `GET /studio/config`: whether the API is reachable.

Everything under `/api/*` and `/health` is proxied to `API_URL`.

## Custom tools

Owners and managers can name a custom tool and bind it to an operation configured for their store in **Models and tools → Tools**, edit its description, or delete it. Then select the tool on an intent. A tool is available only in the store that owns its connector and its saved binding.

Configure `CUSTOM_TOOL_CONNECTORS` as a JSON object in the API environment. Each key is a connector ID. Each value has a `tenant`, `type`, and typed `args` map. Arguments support strings, numbers, and booleans. All are required by default; set `required` for optional fields.

| Type | Additional connector fields |
|---|---|
| `api` | `url`, `method` (`GET` or `POST`), optional `token_env`. GET sends named query parameters. POST sends JSON and requires confirmation. |
| `mcp` | Streamable HTTP `url`, remote `tool`, optional `token_env`. Set `mutating: false` only for a tool that cannot modify data. |
| `sql` | `dsn_env` for a store-specific read-only database role, `query` for one parameterized statement, and ordered `parameters` names for `$1`, `$2`, and so on. The runner opens a read-only transaction. |

For example (the `tenant` is the store id shown in the Studio header):

```json
{
  "price_lookup": { "tenant": "pos_alayon-demo", "type": "api", "url": "https://example.internal/prices", "method": "GET",
                    "args": { "sku": "string" } },
  "open_orders":  { "tenant": "pos_alayon-demo", "type": "sql", "dsn_env": "DEMO_READONLY_DSN",
                    "query": "SELECT id, total FROM orders WHERE customer_phone = $1 AND status = 'open'",
                    "parameters": ["phone"], "args": { "phone": "string" } }
}
```

The API checks each argument against its type before calling the connector: numbers and booleans sent as text are converted (`"3"`, `"oo"`, `"no"`), strings are capped at 2,000 characters, and a missing required or mistyped argument is refused. A `CUSTOM_TOOL_CONNECTORS` value that is not valid JSON is logged once and treated as empty.

Connector URLs, SQL statements, and credential environment variable names are set by the deployment operator. Studio returns connector names, types, and argument schemas. To test the wiring locally without touching store data, run the isolated API test profile.
