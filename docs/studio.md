# Agent Studio guide

Open Agent Studio at http://localhost:3101. The old sandbox (http://localhost:3100) remains for offline experiments with sample data. Both frontends live under `web/`. Agent Studio uses the current POS store from your sign-in.

## Agent Studio

Every screen of the old sandbox now has a home in the Studio (http://localhost:3101). The sandbox on :3100 stays for offline, sample-data experiments only.

On phones the sidebar becomes a drawer and a bottom bar holds the first four screens plus **More** (the drawer, with the store switcher). Review's Inbox and Conversations show the list first and the opened item full screen, with a back button.

While a turn runs, Chat and the Playground show what the agent is doing as it happens: the current step as a label ("Understanding the message…", "Calling product_informations", "Preparing order_create" for a write), what that step does, the seconds so far, and a chip per finished stage or tool call with its time. Stop appears after 10 s. In the Playground each reply keeps a collapsed **N steps** row; tapping a step opens the Pipeline tab.

- **Chat** is a plain chat for live testing: the agent in Open mode, train mode off. Each reply has thumbs up and down; the latest reply also has **Regenerate**, which rewinds the session to before that turn and asks the agent again. Regenerate is refused when the reply already wrote to the POS (an order was placed).
- **Playground** has one top bar: the **conversation picker** (recent Playground conversations by first message, turns and time; picking one continues it) with **New**, the **AI mode** switch (Strict, Open, Training) and the **agent button**, which opens a sheet with three tabs: **Profile** (the agent profile, below), **Live agent** (agent and auto-reply switches, Train Mode) and **Test options** (POS customer to talk as, skip tools, temperature, models for owners and managers, and Reset state for the open conversation). Mode and options are remembered per store in the browser. On screens narrower than 1024 px the inspector opens from the panel button in the bar. The inspector has **Pipeline** (the loop stages with each stage's own time, and the **Response plan**: what the turn did, the tool facts that passed the guard with their source, what it needs, what awaits a yes, next intents, and any fact dropped for having no source), **Flow** (a flowchart of the path the selected turn took: understand, plan, ask for details, confirm, process, review, respond, next intent), **Context** (the session context the next turn starts from, read from Redis or its Postgres copy: the current intent's slots marked filled or missing, every slot value with where it came from and its changes, the last five intents with the slots each extracted, and earlier tool results marked fresh, stale or write; **Selected turn saw** shows what a turn just sent here started from), **Logs** and **Session** (edit the session's intent, slots and pending action). Chat cards appear under the latest reply: a **details form** built from the intent's slot schema (labels, hints, examples, choices, number limits) when the agent asks for slots; a **confirmation card** with the POS tool and its arguments and Confirm ("Oo, tuloy po"), Change details and Cancel ("Hindi na po"); **Which did you mean?** with the top three intents when the turn was ambiguous or below the intent's confidence threshold; and **Next steps**, a to-do list for what the agent waits for plus a one-tap follow-up with the next intent's first approved phrasing. The Pipeline tab starts with **Intent candidates**: the top five intents the turn considered (classifier, memory and flow scores merged), the threshold line, and **Use this intent**, which runs the latest turn again with that intent (never a turn that wrote to the POS) and sends the pick to Review. **Show alternatives** writes two more replies in other styles from the same facts and tool results (no tools run, nothing is written); **Pick this one** sends the preferred reply to Review. Trainers, managers and owners see these training controls. After Good, Bad or Annotate the reply shows **What the agent learned**: the procedure, facts, examples and phrasings it used, and how the rating moved each example's retrieval weight. **Customize agent** opens the agent profile (below); owners and managers can save, others can read.
- **Memory** separates procedures, knowledge, examples, and intent phrasings, with a retrieval preview. A procedure step can be **typed**: Ask (collects a slot), Tool (calls a tool with arguments from `{{slots.x}}`), Confirm (asks for a yes before a write), Branch (`when` a condition such as `slots.quantity > 10` or `tool.stock.ok == false`, go to step N) or Respond; untyped steps stay guidance for the model. An active typed procedure drives the turn: the agent asks, confirms and calls tools in its order. Approved procedures show the **Learned as** text. Each record shows how often it shaped a reply in the last 90 days, how those replies were rated and, for examples, the retrieval weight (0.8 to 1.2) the ratings give it.
- **Intents** lists the catalog by scope, or as a **Flow map** (every intent and its next intents; write tools marked, inactive intents dashed). The editor has tabs for Basics, **Slots** (name, type, required, label, prompt, example, limits, order; each slot shows the tool arguments it feeds), **Tools** (main tool and argument-to-slot mapping, other allowed tools; write tools always ask for confirmation), Replies (instructions, reply guidance for the model, and an **Answer template** the agent fills after every answer from what it did and found; see `docs/architecture.md`), Flow (next intents, complete into, fallback, terminal), Examples and Versions (restore). **Check** validates the draft on the API before saving; saving makes a new version.
- **Review** has three tabs. **Inbox** is one list of everything waiting, filtered by source and status (open, done, approved or sent, rejected). **Mark done** (the check on each row, or the button above an open item) takes an item off the open list without approving or rejecting it; **Mark all done** does it for every open item shown; done items stay under **Done**, where **Reopen** brings one back. Trainers, managers and owners can mark items done. The sources are **Training** (proposals a Training turn or Propose drafted), **Unplaced** (messages the agent could not place, grouped by similarity with Group similar), **Held replies** (Guided Train Mode replies to send, correct or discard), **Picks** (trainer picks: intent picks, preferred and corrected replies; Approve all on the Picks filter) and **Ratings** (thumbs and corrections, with Save as example). A proposal shows whether it is a **new intent** or an **improvement** to a close one (the phrasings and slots it adds), its goal, the typed procedure steps and the answer template. **Draft intent** / **Draft again** asks the model; **Customize and approve** opens the intent form (an improvement starts from the intent as it is), the procedure with **Edit steps**, and **Learned as**: **Ask the agent** has the model restate what it will learn in its own words, which the reviewer can edit and is saved with the approval. Owners and managers approve (the eval gate tests the new intent and the existing ones and rolls back on failure; the typed procedure is saved as a draft in Memory › Procedures) or reject with a note (the same message is not proposed again for 30 days). Approving a pick adds a phrasing or an example, moves the quality of the memory the turn used (±0.05), rates the original reply and shows **What the agent learned**. **Sessions** lists recent conversations; open one to **Remove** a turn from learning (the customer message and the agent's reply together), **Include** it again, or remove the whole conversation. Removing switches off memory learned only from that turn and closes its open proposals and picks; including it switches that memory back on. Tick customer turns and **Propose from picked turns** to have the model draft a proposal from them; it opens in the Inbox. Old links (`/review?tab=proposals|held|suggestions|rated`) open the Inbox filtered. **Simulate** replays a conversation (picked from recent sessions, or opened from Reports) or messages you type (one per line; `message => intent` expects an intent) in Strict, Open and Training, each on a fresh `simulation` session with the agent as it is now. A replayed conversation expects every turn to land on the intent it got the first time, so the grid marks turns that **changed**; each mode shows intents as before, questions asked, fallbacks and median time, and links to the simulated conversation in Reports. Runs happen in the background on the API (`POST /api/review/simulate`, `GET /api/review/simulations[/:id]`; owners, managers and trainers). A simulation never answers a confirmation, so it stops at the confirmation question and nothing is written to the POS; simulated turns stay out of live reports. This replaces the old Scenarios page and Reports › Simulation.
- **Reports** shows the live agent: filter turns by date, **Conversations** (customer chats and Playground by default; customer chats only, Playground only, tests, or everything), mode, intent and session. Selecting a session opens its **Session trace**: every message in order, the intent sequence and where the intent changed, how each intent was picked, the loop stages, guards, and each tool call's input, steps and output. A selected turn also lists its tool calls in detail. Overview adds **Where turns came from** (turns per channel). It shows **Conversations** (one lane per session, one block per turn, marked answered, asked or fell back), the selected turn's input, output, loop flowchart and stages, **Modes compared** (turns, confidence, fallbacks, guards and reply time for Strict, Open and Training), turns over time, intent patterns (a transition heatmap), intents handled, stage time and feedback. With a session selected, **Replay in Review › Simulate** opens that conversation in Simulate.
- Switch stores using the store dropdown. Each store keeps its own agent, intents, and training data.
- **Models and tools** has four tabs. **Models** has one picker per pipeline role: Classify, Extract (empty: same as Classify), Agent (the tool-calling loop; empty: same as Compose), Compose and Embeddings (owners only). An empty role names the model it falls back to. The list holds registered models and every model installed on the AI server (picking an installed one registers it), marks models that cannot call tools for the Agent role, and each role shows its median time over the store's last 100 turns and a **Test** button that times one short prompt. An intent that still names its own model shows it on the intent's Basics tab, where it can be cleared; it applies only to a role left empty. **Tools** holds custom tools (below) and the Alayon Studio default tools for the store's business type (read or write, arguments, Alayon POS API endpoints, which intents use it). **Test** on a default tool runs it against the store's POS: reads run at once; a write first runs its read-only check (for example `order_quote` for `order_create`) and writes for real only after an owner or manager confirms. **Tool log** lists every tool call (agent turns, Studio tests, REST, MCP) with filters by tool, caller and result; each row opens to its **Input**, **Process** (each POS request, SQL query or HTTP call with status and time) and **Output**, and links to its session's trace in Reports. Phone numbers, emails and addresses are masked in the log. **Servers** holds the store's **Alayon POS connection**, its AI server and model installs. The POS connection card shows whether the agent can open the store in the POS and which account it uses (the store's own "Alayon AI Assistant" or the server's shared account). When it cannot, an owner or admin enters their POS email and password or PIN there and **Connect store** creates the agent account for this store and their other stores, without signing out. The sign-in is used once and not stored. A tool that fails for this reason links to the card from the Test panel and the Tool log.
- There is no Settings page (`/settings` opens the Playground). The Playground's agent button holds the live switches (agent and auto-reply, Train Mode off, guided, free) and the **Agent profile**: agent name and role, then Tone (warm, neutral, formal), Language style (match customer, Taglish, Filipino, English), Reply length (short, medium, detailed), Creativity (precise, balanced, expressive), Understanding (strict, balanced, exploratory) and When unsure (hand off, ask, fallback text), hand-off guidance and extra instructions. **Advanced** shows the numbers the choices set. **Preview** writes the store's latest reply again with the unsaved choices, beside the original, from the same facts and tool results; nothing is saved or sent. Until the profile is first saved, it is read from the store's current numbers, and a custom style text moves to extra instructions. The models themselves are set in **Models and tools**. **AI server** sets the store's AI API URL (any Ollama-compatible server): **Test connection** checks `/api/tags` (or `/health`) within 5 s and lists the models; saving switches chat, classify, compose and embeddings for that store, and **Use server default** goes back to `OLLAMA_BASE_URL`. **Install from Ollama** under it pulls a base model onto that server. Owners and managers only; cloud metadata and link-local addresses are refused. **Stores** (owners and managers) copies intents and approved examples from one store you manage to another, and saves the open store as the business template for its type (`tpl_<type>`), which new stores of that type start from.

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
| **Simulate** | Points to Agent Studio › Review › Simulate (live scenario runs were removed). | Run a prompt or scenario toward a goal in each mode and compare. |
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

**Describe it, and the agent drafts it.** In a new API or SQL tool, write what the tool should do ("how many orders this customer placed in the last 30 days, and their total") and press **Generate**. The store's model drafts the name, the description the agent picks tools by, the arguments, the SQL (PostgreSQL over the Alayon POS tables listed beside the editor, such as `"Sale"`, `"Customer"`, `"Product"`; quoted CamelCase names, money in centavos; every table is narrowed to the current store, and the API needs `POS_DATABASE_URL`, a read-only POS database user) or the API method, URL and result path, and sample values; the form fills in and **Try it** gets the samples. Nothing is saved until you press Save tool: check every field and run Try it first, since a small model can still write a query that fails. `POST /api/custom-tools/generate {request, kind?}` returns `{draft, error, model}`; `error` names what failed validation.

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
