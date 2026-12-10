# Architecture

```
 browser ──► studio :3101 ─/api/*─┐
             Agent Studio (Next.js) ├──► api :3200 ──► db (Postgres 16 + pgvector)
 browser ──► web :3100 ───/api/*──┘    agent loop ──► AI server per store (Ollama API),
             old sandbox                              default: Ollama on the host :11434
                                                   ──► Alayon POS API :4000 (business data)
```

Five compose services:

| Service | Image | Job |
|---|---|---|
| `db` | `pgvector/pgvector:pg16` | The AI database `alayon_ai`: intents, training rows with embeddings, sessions, messages, feedback, proposals, procedures, eval runs. Row-level security per tenant. |
| `api` | `api/Dockerfile` | `src/scripts/bootstrap.js` waits for the database, migrates, sets the `alayon_app` password, creates the owner login, starts the server, and on an empty database imports `api/data` and embeds it. |
| `redis` | `redis:7-alpine` | Hot session context, the per-contact turn lock and the per-store config cache. No persistence and no published port: everything in it is rebuilt or has a Postgres copy. `REDIS_URL` in `.env` points the API elsewhere; set it empty to use in-process memory (one API process only). |
| `web` | `web/Dockerfile` | Serves the Studio (`web/public`), proxies `/api/*` and `/health` to the API with a 10-minute timeout, and keeps sandbox state and annotations in the `webdata` volume. |
| `ollama` | `ollama/ollama` | Optional (`--profile ollama`). By default the API uses the LAN Ollama server at `http://192.168.1.140:11434` (`OLLAMA_BASE_URL`); `http://host.docker.internal:11434` reaches Ollama on this machine. |

Only `127.0.0.1` ports are published. Business data never lives in the AI database: customers, prices, orders, balances and containers come from the POS through tools (see [pos-integration.md](pos-integration.md)).

## One turn through the API

`POST /api/playground/turn` (the Studio's live chat) and the SMS path share one pipeline, `runPipeline` in `api/src/langchain/pipeline/`. Each stage is its own module; all of them read and write one turn state, and `trace.pipeline` records each stage's time and outcome:

1. **context** (`context.js`): settings, session, customer by contact number, the session context (Redis, see below), scope, the inbound message, guardrail flags, intents, models, retrieval (promoted transitions, knowledge, examples), the flow mode and any pending yes/no.
2. **understand** (`understand.js`): the classify model picks intent, action and slots. When the store sets a **Slot extraction** model that differs from the classifier, `extract.js` then reads the chosen intent's declared slots with it; values pass the same checks (declared slot, valid type, phone numbers and ids only when said). Without one, the classifier's slots stand.
3. **plan** (`plan.js`): merge slots, settle the intent (`complete_into`), build tool arguments, find what is missing, apply strict grounding and low-confidence recovery. Below the confidence threshold the profile's **When unsure** decides: hand off (the default), ask one short question about what the customer needs, or send the store's fallback text as written.
4. **clarify** (`clarify.js`): ask for missing slots, or, when the intent writes to the POS, quote first and wait for a yes (`awaiting: confirmation`); pick the tools the turn may use.
5. **process** (`process.js`): run tools (configured sequence, direct call or the agent loop; the loop runs on the **Agent** model, else the compose model). A write runs once and only after the customer confirmed.
6. **respond** (`respond.js`): the compose model writes the reply in the customer's language, then the turn's **ResponsePlan** is built (`responsePlan.js`): what it did, the facts its tools returned (each with a source), the answer, missing slots, what awaits a yes, next intents.
7. **guard** (`guard.js`): keeps only facts their source holds. For an intent with an **answer template** (`metadata.reply_template`, Mustache-style: `{{did | join}}`, `{{#found}}{{label}}: {{value}}{{/found}}`, `{{answer}}`, `{{#next}}…{{/next}}`), it renders the reply from the checked plan. Questions, confirmations and hand-offs keep the composed wording. The compose guards (grounding, prices, write claims) run inside respond as before.
8. **next** (`next.js`, `persist.js`): predict the next intent and persist the turn with its `meta.loop` record (route, tools, guards, timings, the stages that ran and the response plan).

**Live progress.** `api/src/runtime/progress.js` keeps a listener in AsyncLocalStorage for the turn (`withProgress`); `runPipeline` emits a `stage` event as each stage starts and ends, and the tool runner (`tools/index.js` `callHandler`) emits a `tool` event around each call, with its time and whether it writes. `POST /api/playground/turn` with `stream: true`, and `POST /api/chat-view/turn?stream=1`, answer with NDJSON: `{type:'progress',…}` lines as they happen, then one `{type:'result',…}` (the normal body) or `{type:'error'}`. The Studio's proxy passes the body through, and `apiStream` in `web/studio/src/lib/api/client.ts` reads it line by line.

`api/test/agent-pipeline-db.test.js` runs whole turns against Postgres with a fake model server and pins each turn's outcome (intent, stage, waiting state, tools, slots, context) recorded before the split.

Models per role come from the `ai_models` table (seeded from `api/data/models.json`); the `*_MODEL` variables in `.env` are the fallback. The store picks one model per role (Classify, Extract, Agent, Compose, Embeddings) in `ai_settings.metadata` through `GET/PUT /api/models/roles[/:role]` and `POST /api/models/roles/:role/test` (`api/src/routes/modelRoles.js`); picking a tag installed on the AI server registers it. A store's pick beats an intent's own `model_name`, which applies only to a role the store left empty.

### Agent profile

`api/src/langchain/agentProfile.js` turns seven plain choices (persona name and role, tone, language, reply length, creativity, understanding, when unsure) plus extra instructions into the numbers the pipeline reads: length 240/480/900 characters, compose temperature 0/0.3/0.7, and confidence, ambiguity gap and memory score 0.55/0.08/0.4, 0.35/0.04/0.3 or 0.25/0.02/0.22. `PATCH /api/settings {profile}` saves the profile in `ai_settings.metadata.profile` and writes those columns and `response_style`; a store without a saved profile gets one inferred from its numbers (`profile_inferred`). The persona replaces the first line of the compose system prompt. `POST /api/settings/preview {profile}` writes the latest stored reply again from its recorded compose prompt with the unsaved profile and saves nothing.

## AI server per store

Every model call goes through `api/src/ollama.js`, which asks `api/src/ai/endpoint.js` for the
current tenant's base URL: `ai_settings.ai_base_url` when a store set one in Settings, else
`OLLAMA_BASE_URL`. The lookup is cached for 30 s per tenant and cleared on save. URLs are
validated on save and again on use: http or https only, no credentials, query or fragment,
and no cloud metadata, link-local or unspecified addresses (including IPv4-mapped IPv6
forms, checked after DNS resolution). Private LAN addresses are allowed, since a store's
GPU box is usually on its own network. Routes: `GET/PUT /api/settings/ai-endpoint`,
`POST /api/settings/ai-endpoint/test` (owners and managers).

## Stores and templates

Each POS store is a tenant `pos_<slug>`, created on first open by
`api/src/pos/tenants.js` `provisionTenantForStore`. A new store copies only the settings from the
template for its business type (`tpl_<type>`) or the default template, and starts with one intent,
`alayon_general_assistant` (`api/src/intents/starter.js`); its own intents are trained from there.
The demo stores keep a set of intents for their business type: `npm run intents:demo` (in `api/`)
replaces the intents of the demo restaurant, LPG, pharmacy, wholesale and water stores
(`api/src/scripts/demo-intents.js`). `POST /api/stores/copy`
copies intents and examples between two stores; `POST /api/stores/templates` saves one.

## Memory

| Memory | Stored as | Used for |
|---|---|---|
| Procedures | `ai_procedures` (drafted from good conversations or Training proposals, published by a reviewer) | How to carry out an intent, step by step. Typed steps (ask, tool, confirm, branch, respond) drive the turn: the plan stage asks and confirms in their order and the process stage runs their tools (`langchain/procedureRun.js`). |
| Knowledge | `ai_training` rows of kind `rag` and `faq` | Verified facts and policies for the classifier and composer |
| Examples | `ai_training` rows of kind `example`, `promoted`, `feedback` | How customers phrase things, transitions between intents, reply style |

Feedback (`POST /api/messages/:id/feedback` with `up`, `down` or `correction`) adjusts these and can raise proposals that a person approves. A turn removed from learning in Review › Sessions (`ai_learning_exclusions`) switches off the memory learned from it and is never proposed. See [learning.md](learning.md).

Every reply records the memory ids that shaped it in `meta.loop.memory`.
`api/src/memory/usage.js` counts, per record, the replies that used it in the last 90 days and
their ratings; examples get a retrieval weight `1 + 0.2 × (good − bad) / (good + bad + 3)`.
`GET /api/memory/usage?ids=` serves the counts, and the feedback response carries `learned`,
the before and after for each record the rated reply used.

## Session context

Every turn starts from one context object (`api/src/langchain/turnContext.js`, design in
[studio-v2-design.md](studio-v2-design.md#4-session-data-and-context-in-redis)): the slot values with where each came from
(the customer said it, the contact number, the agent, or unknown), how they changed, the
current intent's required and missing slots, the last five intents with the slots each
extracted, and the last twenty tool results with a summary and freshness (a read goes stale
after the tool's `cache_ttl_s`, 300 s by default; a write's result never does). The classifier
gets the recent intents and earlier tool results as `RECENT_INTENTS` and `EARLIER_TOOL_RESULTS`
lines; the tool agent and the composer get them as `# EARLIER IN THIS CONVERSATION` and
`# EARLIER TOOL RESULTS`, with stale reads marked so the agent checks them again.

The accumulator is stored twice at the end of each turn: in Redis
(`t:<tenant>:s:<session>:ctx`, 24 h after the last turn, `api/src/runtime/sessionContext.js`)
and in `ai_sessions.flow_state.context`, in the same update as the turn. A turn reads Redis,
then the Postgres copy. Every entry carries its turn number, so a rewound turn (Regenerate,
Use this intent) or a reset session drops what came after. `GET /api/sessions/:id/context`
returns the context the next turn starts from, and where it was read from; the full trace of a
turn carries the context it started from as `trace.context.input`.

## Studio modes and the API

The Studio's three modes map to per-turn overrides on the same loop:

| Studio mode | Override sent | Effect |
|---|---|---|
| Strict | `train_mode: off`, `strict_grounding: true`, `observe_learning: false`, `temperature: 0` | Requires confident routing and matching training evidence. Builds replies from verified tool messages, approved knowledge, or fixed prompts. |
| Open | `train_mode: off`, `observe_learning: false` | Uses catalog intents and their allowed tools. Explicit feedback is still available. |
| Training | `train_mode: free`, `temperature: 0.7` by default | Explores more varied responses and can draft intent or procedure changes for human review. |

Feedback adjusts the ranking of examples attached to rated turns. Strict mode checks the original similarity score when enforcing the retrieval threshold.

Agent Studio always runs the real agent. The old sandbox's **Sandbox** source runs its own in-browser engine (`web/public/engine`) on a copy of `api/data`, for offline demos only.
