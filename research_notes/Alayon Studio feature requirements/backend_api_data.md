# Backend API, data model and agent runtime behind Alayon Studio

Scope: the current working tree of the Node API in `api/` on branch `dev`, including uncommitted changes. The Scenarios feature has been deleted from the working tree (`api/src/routes/scenarios.js`, `api/src/evals/scenarios.js`, `api/src/scripts/scenarios.js`, `api/test/scenarios-db.test.js`) and replaced by Review › Simulate (`api/src/routes/simulate.js`, which is new and untracked, plus a rewritten `api/src/evals/simulate.js`). All sources below are repo files. Line numbers are for the working tree as it was read.

Stack ([api/package.json](api/package.json)): Express 5, `pg`, `zod` 4, `@langchain/core` and `@langchain/ollama`, `ollama`, the MCP SDK (client, server and node), `redis` with `rate-limit-redis` (optional), `bcryptjs`, `helmet`, `pino`. Scripts: `migrate`, `test` (`node --test`), `training:reembed`, `user:password`, `tenant:create`, `eval`, `learning:cluster`. The `scenarios` npm script was removed in the working tree.

---

## 1. Which endpoints exist, grouped by Studio feature area?

### Takeaway
About 230 routes are mounted under `/api` by 24 router modules ([api/src/routes/index.js](api/src/routes/index.js)), plus `/api/agent/*`, the public `/auth/*` routes and an MCP endpoint at `/mcp`. Auth and role checks mostly happen centrally in `routePolicy` ([api/src/auth/middleware.js](api/src/auth/middleware.js)), not per route. A few modules also add their own checks: simulate, stores, aiEndpoint and auth.

### Cited Findings

**App wiring** ([api/src/app.js](api/src/app.js)):
- Middleware runs in this order: helmet, then CORS (allow-list is localhost:3000/3100, alayon.store, api.alayon.store, plus `CORS_ORIGINS`), then a 2 MB JSON limit. The public routes come next: `GET /health`, `GET /api/health/live` and the `authRouter`. Then come the rate limit (`RATE_LIMIT_PER_MIN`, default 600, Redis-backed when `REDIS_URL` is set), then `requireAuth → routePolicy → tenantContext`, then `apiRouter` and `trainRouter` — [api/src/app.js](api/src/app.js)
- Requests to `/tools|intents|learning|memory|playground/probe` are wrapped in `withCustomTools`, so per-store custom tools are registered for that request — [api/src/app.js](api/src/app.js)
- A successful non-GET request to `/settings|scopes|kinds|intents|models|training|learning` calls `invalidateTenant(tenantId)`, which drops the per-tenant config cache — [api/src/app.js](api/src/app.js)
- `GET /api/events/turns?limit` (max 500) returns recent turn events for the tenant. It is defined inline in app.js — [api/src/app.js](api/src/app.js)
- `ALL /mcp` is a Streamable HTTP MCP tool server with its own rate limit, then `requireAuth` and `tenantContext`. `routePolicy` is not applied here — [api/src/app.js](api/src/app.js), [api/src/mcp/server.js](api/src/mcp/server.js)
- Errors: ZodError returns 400 with `{error:'validation failed', issues}`. Other errors return `{error, reqId}`, and any status of 500 or above is masked as "internal error" — [api/src/app.js](api/src/app.js)

**Shadowed duplicate routes.** Express uses the first router that matches, and the routers are mounted in this order: health, models, chat, sessions, messages, intents, training, settings, analytics, catalog, … ([api/src/routes/index.js](api/src/routes/index.js)).
- `GET /models` is defined in models.js:191, settings.js:294 and catalog.js:337. models.js serves it.
- `GET/POST /scopes` and `GET/POST /kinds` are defined in settings.js:247-273 and catalog.js. settings.js serves them, so the catalog versions are probably dead code. `DELETE /scopes/:name`, `DELETE /kinds/:value` and `/slots*` exist only in catalog.js.
- `POST /playground/messages/:id/edit` is defined in messages.js:188 and playground.js:1269. messages.js serves it.
- `/chat`, `/sms/inbound` and `/chat/regenerate` exist both in chat.js (at `/api/...`) and in agent.js (at `/api/agent/...`).

**Endpoint inventory by feature area.** Paths are relative to `/api`.

| Area | Endpoints (module) |
|---|---|
| Auth (public router) | `POST /auth/login` {username,password,tenant_id?} → JWT; `GET /auth/me`; `POST /auth/pos-login` {email, password or pin, store_id?}; `GET /auth/stores`; `POST /auth/switch` {pos_store_id or tenant_id} → new token ([auth.js](api/src/routes/auth.js)) |
| Chat (Studio chat view) | `GET /chat-view/session/:id/details`; `POST /chat-view/turn` {message 1–2000, session_id?, contact_number?}; `GET /chat-view/session/:id/messages`; `POST /chat-view/messages/:id/rate` {rating up/down}; `POST /chat-view/messages/:id/regenerate` ([chatView.js](api/src/routes/chatView.js)). This view returns no traces or meta: `publicMessage` returns id, direction, message, rating, and `follow_up = meta.loop.outcome` |
| Chat (legacy, agent) | `POST /chat`, `POST /sms/inbound`, `POST /chat/regenerate`, `GET /chat/sessions/:id[/messages]`, `POST /chat/train`, `GET /chat/intents` ([chat.js](api/src/routes/chat.js)); `/agent/chat`, `/agent/sms/inbound`, `/agent/chat/regenerate`, `/agent/tools`, `/agent/sessions/:id[/messages]` ([agent.js](api/src/routes/agent.js)) |
| Sessions and messages | `GET/PATCH/DELETE /sessions/:id`, `GET /sessions`, `GET /sessions/:id/messages`, `POST /sessions/:id/reset`, `/set-intent`, `/clear-pending` ([sessions.js](api/src/routes/sessions.js)); `GET /messages`, `POST /messages/:id/promote`, `PATCH/DELETE /messages/:id` ([messages.js](api/src/routes/messages.js)) |
| Playground | `GET /playground/customers`, `/customers/:id/sessions`, `/scopes`, `/intents`, `/models`; `POST /playground/turn` {message, session_id?, contact_number?, customer_id?, scope?, overrides?, return_trace?}; `POST /playground/turns/:messageId/rerun` {intent, learn?, overrides?}; `POST /playground/turns/:messageId/alternatives` {count?}; `POST /playground/turns/:messageId/pick` {alternative_id}; `GET /playground/session/:id/suggestions`, `/messages/:id/trace`, `/session/:id/context`, `/session/:id/trace`; `POST /playground/training/promote`, `/training/rag`; `POST /playground/probe/classify`, `/probe/classify-legacy`; `POST /playground/session/:id/state`; `PATCH /playground/session/:id`; `DELETE /playground/session/:id/turns/:messageId`; `GET /playground/messages/:id/revisions`; `POST /playground/sms` ([playground.js](api/src/routes/playground.js)) |
| Intents | `GET /intents`, `GET /intents/:id`, `POST /intents`, `PUT/PATCH /intents/:id`, `DELETE /intents/:id`, `POST /intents/:id/restore`, `/intents/bulk`, `/bulk-delete`, `/bulk-restore` ([intents.js](api/src/routes/intents.js)); `POST /intents/check`, `POST /learning/proposals/:id/draft`, `POST /learning/intents/:name/versions/:id/restore` ([intentStudio.js](api/src/routes/intentStudio.js)) |
| Catalog (scopes, kinds, slots) | `GET/POST /scopes`, `DELETE /scopes/:name`, `GET/POST /kinds`, `DELETE /kinds/:value`, `GET/POST /slots`, `DELETE /slots/:name` ([catalog.js](api/src/routes/catalog.js), partly shadowed by [settings.js](api/src/routes/settings.js)) |
| Memory | `GET /memory/summary`, `/memory/usage?ids=`; procedures: `GET/POST /memory/procedures`, `GET/PUT/DELETE /memory/procedures/:id`, `POST /memory/procedures/:id/activate`, `GET /memory/procedures/export`, `POST /memory/procedures/import`; typed records where `:type` is knowledge, examples or phrasings: `GET /memory/:type?intent=&scope=&q=&needs_review=&active=&limit=&offset=`, `GET /memory/:type/export`, `POST /memory/:type/import` {records, partial?}, `GET/PUT/PATCH {is_active}/DELETE /memory/:type/:id`, `POST /memory/:type` ([memory.js](api/src/routes/memory.js) header lines 1–17) |
| Training (legacy RAG rows) | `GET /training`, `/training/stats`, `/training/rag/intent-flow`, `/training/report`, `/training/reindex/stream` (SSE); `POST /training`, `/training/bulk`, `/bulk-sequence`, `/:id/reembed`, `/reindex`, `/match`, `/confidence/resolve`, `/bulk-delete`, `/bulk-active`, `/bulk-reindex`; `PATCH/DELETE /training/:id` ([training.js](api/src/routes/training.js)); `POST /train` ([train.js](api/src/routes/train.js)); RAG: `POST /rag/search`, `GET /rag/intents`, `POST /rag/next-intent`, `/rag/confirm-transition`, `GET /rag/reindex/stream` ([rag.js](api/src/routes/rag.js)) |
| Review and learning | `GET /learning/summary`; `PUT /learning/train-mode`; proposals: `GET/POST /learning/proposals`, `GET /learning/proposals/:id`, `POST /learning/proposals/cluster`, `/:id/approve`, `/:id/reject`; versions: `GET /learning/intents/:name/versions`, `POST /learning/intents/:name/rollback`; held drafts: `GET /learning/drafts`, `POST /learning/drafts/:id/send`, `/discard`; procedures: `GET/POST /learning/procedures`, `GET/PUT /learning/procedures/:id`, `POST /:id/activate`; feedback: `GET /learning/feedback`, `GET/POST /messages/:id/feedback`; suggestions: `GET /learning/suggestions`, `POST /messages/:id/suggestions`, `POST /learning/suggestions/:id/approve`, `/reject`, `POST /learning/suggestions/bulk` ([learning.js](api/src/routes/learning.js)) |
| Simulate (new) | `POST /review/simulate` {session_id?, messages?:[{text, expect_intent?}] (max 20), modes?:subset of strict/open/training, label?} → 202 {run_id, runs}; `GET /review/simulations?limit` (max 100); `GET /review/simulations/:id` ([simulate.js](api/src/routes/simulate.js)) |
| Reports | `GET /metrics`, `/metrics/activity`, `/metrics/coverage` ([analytics.js](api/src/routes/analytics.js)); `GET /analytics/loop/summary`, `/analytics/loop/turns`, `/analytics/loop/turns/:id`, `/analytics/loop/export.csv` ([loopReports.js](api/src/routes/loopReports.js)) |
| Models | `GET /models`, `/models/detailed`, `/models/:id`; `POST /models`, `/models/bulk`, `/models/:id/repush`, `/models/test-chat`, `/models/ollama/pull`; `PATCH/DELETE /models/:id`; `DELETE /models/ollama/:name`; `GET /models/ollama/suggested` ([models.js](api/src/routes/models.js)) |
| Settings | `GET/PATCH /settings` ([settings.js](api/src/routes/settings.js)); `GET/PUT /settings/ai-endpoint`, `POST /settings/ai-endpoint/test`, all adminOnly ([aiEndpoint.js](api/src/routes/aiEndpoint.js)) |
| Tools | `GET /tools`, `/tools/:name`, `/tools/registry`, `/tools/audit/recent`; `POST /tools/:name/check`, `/preview`, `/run` ([tools.js](api/src/routes/tools.js)); `GET /custom-tools`, `PUT/DELETE /custom-tools/:name` ([customTools.js](api/src/routes/customTools.js)) |
| Stores and tenancy | `GET /stores/overview`; `POST /stores/copy` {from_tenant, to_tenant, intents?: names or 'all', training?: bool}; `GET /stores/templates`; `POST /stores/templates` {from_tenant, replace?} ([stores.js](api/src/routes/stores.js)) |
| Customers (POS data) | PSGC lookups (`/customers/psgc/regions`, `/municipalities[/:code]`, `/barangays[/:code]`), addresses CRUD, customers CRUD ([customers.js](api/src/routes/customers.js)) |
| Health | `GET /health` (authenticated, under apiRouter) ([health.js](api/src/routes/health.js)) |

**Removed in the working tree** (from `git show HEAD:api/src/routes/scenarios.js`):
- `GET /scenarios`, `POST /scenarios/run`, `GET /scenarios/runs[/:id]`, `GET /scenarios/runs/:id/report.md`
- `GET/POST /scenarios/custom`, `PATCH/DELETE /scenarios/custom/:id`, `POST /scenarios/templates/:id/copy`
- `GET/POST /scenarios/personas`, `PATCH/DELETE /scenarios/personas/:id`
- `POST /scenarios/simulate`, `GET /scenarios/simulations[/:id]`

`stores/overview` no longer returns `last_scenario_run`, and `stores/copy` lost its `scenarios: true` option along with the `scenarios_added` and `personas_added` counts (`git diff api/src/routes/stores.js`).

### Inferences
- Studio v2 is likely to use mainly `/chat-view/*`, `/playground/*`, `/memory/*`, `/learning/*`, `/review/*`, `/analytics/loop/*`, `/stores/*` and `/settings*`. `/chat`, `/agent/*`, `/training/*` and `/rag/*` look like older surfaces.
- The duplicate `/scopes`, `/kinds` and `/models` handlers are a maintenance hazard. A Studio client would get the settings.js and models.js versions.

### Gaps
- I did not read every request and response schema for the large modules (models.js, training.js, intents.js, the playground probe, settings PATCH). Body shapes listed above come from route headers and the zod schemas I read.
- I did not confirm whether the duplicate catalog.js handlers differ in behaviour.

---

## 2. What is the DB schema, and where are migrations defined?

### Takeaway
The database is Postgres with pgvector. Migrations are plain SQL files in `api/src/migrations/`. `api/src/scripts/migrate.js` applies them in filename order, each in its own transaction, under an advisory lock, and records them in `schema_migrations`. Tenant isolation uses a `tenant_id` column on each table plus row-level security, with policies of the form `tenant_id = app_tenant()`.

### Cited Findings

**Runner** ([api/src/scripts/migrate.js](api/src/scripts/migrate.js)):
- Uses `ADMIN_DATABASE_URL`, falling back to `DATABASE_URL`.
- Modes: up, `--status` and `--down N` (only works where a `.down.sql` file exists).
- Takes advisory lock 918273645, sorts files with `localeCompare`, and tracks applied files in `schema_migrations`.
- Files on disk: `alayon_ai_migration.sql`, then `m002` through `m011`.

**Base schema** ([alayon_ai_migration.sql](api/src/migrations/alayon_ai_migration.sql)):
- POS and business tables: `users`, `customers`, `addresses`, `products`, `inventory`, `jug_movements`, `orders`, `order_items`, `payments`, `customer_water_profiles`, `sms_conversations`, `sms_messages`, `sms_templates`, `sms_settings`, `user_location`, `audit_logs`, `session_events`, `schema_migrations`.
- `ai_settings` (lines 369+), originally a singleton with `id='default'`:
  - flags: `enabled`, `auto_respond`
  - models: `default_model_id`, `default_model`, `fallback_model_id`, `embed_model`
  - prompts and guidance: `fallback_prompt`, `allowed_topics`, `allowed_commands`, `handoff_guidance`, `fallback_message`, `response_style`
  - tuning (defaults): `confidence_threshold` 0.35, `ambiguity_gap` 0.04, `rag_neighbors` 30, `rag_examples` 4, `rag_min_score` 0.30, `max_response_length` 480, `temperature` 0.15
  - other: `slots` and `kinds` (JSONB), `training_mode` (bool), `metadata`
- `ai_intents`, the intent definition:
  - identity and routing: `name`, `scope`, `description`, `priority`
  - model and prompts: `model_name`, `system_prompt`, `response_template`, `temperature`, `confidence_threshold`
  - flow: `flow_mode` (default 'guided'), `is_terminal`, `next_intents` (text[]), `exit_prompt`, `fallback_intent`, `fallback_message`
  - slots and tools: `slot_schema` (JSONB), `tool_name`, `tool_payload_map`, `requires_tool`
  - confirmation: `confirmation_required`, `confirmation_template`
  - other: `examples`, `is_active`, `metadata`
- `ai_models`: `name` (unique where not deleted), `scope`, `dialect`, `intents[]`, `system_prompt`, `examples`, `model_name`, `temperature`, `is_active`, `is_default`, `metadata` (`default_params`: num_ctx, top_p, temperature).
- `ai_training`, the memory and RAG rows: `intent`, `scope`, `kind` (default 'example'), `dialect`, `user_text`, `response_text`, `context_text`, `prev_intent`, `current_intent`, `next_intent`, `rag_prefix`, `embed_text`, `embedding VECTOR(768)`, `source`, `source_message_id`, `model_id` (FK to ai_models, ON DELETE SET NULL), `quality` (default 1.0), `is_active`, `metadata`.
- `ai_sessions`, per-conversation state: `customer_id`, `contact_number`, `conversation_id`, `dialect`, `current_intent`, `current_scope`, `prev_intent`, `next_intent`, `next_scope`, `slots`, `flow_state` (includes `turn_context` and `customer_snapshot`), `awaiting`, `pending_action`, `recent_replies[]`, `last_stage`, `turn_count`, `last_confidence`, `last_active_at`, `tags[]`, `metadata`.
- `ai_messages`: `conversation_id`, `session_id`, `customer_id`, `contact_number`, `direction` (in/out), `message`, `intent`, `model_name`, `meta` JSONB (`meta.loop`, `meta.analysis`, `alternatives`, `feedback`, `superseded_by`, `rerun_of`), `rag_promoted_id`, `stage`, `pass_no`, `parent_id` (an outbound reply points at its inbound message), `edited_at`.
- Every table uses BIGINT epoch-ms timestamps and soft deletes via `deleted_at`.

**m002_tenancy** ([m002_tenancy.sql](api/src/migrations/m002_tenancy.sql)):
- Functions `app_tenant()` (reads the `app.tenant_id` setting) and `app_tenant_or_default()` (falls back to 'tnt_alayon').
- `tenants`: `id` matching `^[a-z0-9_-]{3,64}$`, `name`, `plan`, `status` (active, suspended or closed), `settings` JSONB.
- `stores`: `tenant_id`, `name`, `address`, `timezone`.
- `tenant_users`: `tenant_id`, `user_id`, `role` (owner, manager, trainer, cashier or rider), `store_ids[]`. Unique per (tenant, user) among live rows.
- Seeds tenant `tnt_alayon` and store `str_alayon_main`. Adds `tenant_id`, RLS and a `tenant_isolation` policy to 23 tables.
- Makes `ai_settings` one row per tenant and intent names unique per tenant.
- Creates the NOLOGIN role `alayon_app` (NOBYPASSRLS) and the SECURITY DEFINER function `user_memberships(user_id)`.

**m003** ([m003_unify_awaiting.sql](api/src/migrations/m003_unify_awaiting.sql)): restricts `ai_sessions.awaiting` to confirmation, slot, clarify or handoff.

**m004** ([m004_tool_guard.sql](api/src/migrations/m004_tool_guard.sql)):
- `ai_tool_idempotency`: (tenant, key), tool, actor, args_hash, status, result.
- `ai_tool_audit`: actor, actor_role, channel (mcp, rest or agent), tool, phase (read, preview, commit, replay, denied or failed), PII-masked args, ok, error, duration_ms. The app role can only append to it.

**m005_learning** ([m005_learning.sql](api/src/migrations/m005_learning.sql)):
- `ai_settings.train_mode` is one of off, guided or free. `ai_sessions.train_mode` is a per-session override.
- `ai_intents` gains `version`, `status` (draft, active or retired) and `provenance`.
- New tables:
  - `ai_intent_versions`: snapshots, with deletes revoked for the app role.
  - `ai_intent_proposals`: status is one of pending, ready, evaluating, approved, eval_failed, rejected or merged; source is low_confidence, free_mode or operator. Columns: utterance, confidence, top_candidates, suggested, cluster_id, cluster_size, distinct_sessions, eval, reviewer.
  - `ai_procedures`: intent_name, version, status, backbone. Only one active procedure per intent.
  - `ai_procedure_steps`: step_no, tool_name, args_map, prerequisites, next_on_success, next_on_failure, next_intent.
  - `ai_message_feedback`: up, down or correction, with corrected_intent and corrected_reply; unique per message.
  - `ai_reply_drafts`: Guided-mode held SMS replies, with status pending, sent, corrected or discarded.

**m006_pos_stores** ([m006_pos_stores.sql](api/src/migrations/m006_pos_stores.sql)):
- SECURITY DEFINER functions `app_create_tenant` and `app_tenant_set_pos` (merges `pos_store_id`, slug and business type into `tenants.settings`).
- Unique index so each POS store maps to at most one tenant.
- POS users get `users.id = 'pos_<id>'`.
- `ai_eval_runs`: `kind` (default 'scenarios'; simulate writes 'simulation'), `status` (running, passed, failed, error or cancelled), `label`, `created_by`, `options`, `summary`, `results` JSONB, `error`, `started_at`, `finished_at`. Has RLS.

**m007_memory** ([m007_memory.sql](api/src/migrations/m007_memory.sql)):
- Adds `ai_training.memory_type` (knowledge, example or phrasing) and a typed `content` JSONB, with a backfill from `kind`. Rows that cannot be placed get `metadata.needs_review`.
- `ai_procedures` gains `goal`, `preconditions` and `deleted_at`. `ai_procedure_steps` gains `instruction`.

**m008** ([m008_ai_endpoint.sql](api/src/migrations/m008_ai_endpoint.sql)): `ai_settings.ai_base_url`, an http(s) URL of at most 300 characters (the per-store Ollama server).

**m009** ([m009_custom_tools.sql](api/src/migrations/m009_custom_tools.sql)): `ai_custom_tools` (tenant_id, name, connector, description), with RLS.

**m010** ([m010_training_suggestions.sql](api/src/migrations/m010_training_suggestions.sql)): `ai_training_suggestions`.
- `kind`: intent_example, preferred_reply or reply_correction. `status`: pending, approved or rejected.
- Columns: message_id, session_id, utterance, intent, from_intent, prev_intent, scope, dialect, response_text, original_reply, rejected_texts, memory_used, note, created_by, reviewer, review_note, result.
- At most one pending suggestion per (tenant, message, kind).

**m011_scenarios** ([m011_scenarios.sql](api/src/migrations/m011_scenarios.sql)) is still on disk: `ai_personas` (label, contact_number, answers, note) and `ai_scenarios` (title, category, description, persona_id, turns, goal, modes, template_id), both with RLS.

### Inferences
- **Orphaned tables.** `ai_personas` and `ai_scenarios` still exist in the schema, but no code reads them now that routes/scenarios.js and evals/scenarios.js are gone. No drop migration was added.
- **`ai_models` may be shared across tenants.** It is missing from m002's tenant table list, and grep found no later `m0*` migration that adds `tenant_id` or RLS to it. Writes to `/models` are limited to owners and managers (ADMIN_WRITES), but any tenant's admin may be editing a shared model catalogue. This should be verified against a live DB.
- **Memory has two layers.** `ai_training` is both the legacy RAG table (`kind`) and the typed memory store (`memory_type` plus `content`). Procedures live in their own tables.

### Gaps
- I did not inspect views such as `ai_customers_summary`, or the index and FK details beyond the excerpts above.
- I did not check the alayon_ai_migration.sql section after line 656 in full (indexes, FKs, pgvector extension creation).

---

## 3. How does a chat turn flow through the agent, and how do training artifacts feed back?

### Takeaway
Every channel calls `runTurn` ([api/src/langchain/turn.js](api/src/langchain/turn.js)). It resolves Train Mode, takes a per-contact lock, loads custom tools, runs `runAgentChat`, holds Guided SMS replies as drafts, and emits a turn event.

`runAgentChat` ([api/src/langchain/langchainAgent.js](api/src/langchain/langchainAgent.js)) is a 16-stage pipeline: session, customer, scope, persist inbound, guardrails, intents, models, retrieval, flow, classify, apply slots, confirmation gate, tool scoping, tool run, compose, persist. All LLM calls go to Ollama, using the store's server when `ai_base_url` is set.

Trainer artifacts (intent picks, picked alternatives, corrections) are queued as `ai_training_suggestions`. Once an owner or manager approves one, it becomes phrasings or examples in `ai_training`, and the quality of the memory the turn used moves by ±0.05. Retrieval then uses those rows on later turns.

### Cited Findings

**`runTurn`** ([turn.js](api/src/langchain/turn.js) lines 24–113):
- Train mode is resolved from the override, then the session row, then the tenant's `ai_settings.train_mode` (cached for 30 s), then 'off'. The `eval` channel always runs in 'off' and sets `observe_learning=false`.
- The working-tree diff removed the special case for the `scenario` channel.
- In Guided mode on the SMS channel, `holdReply()` stores an `ai_reply_drafts` row and the reply is set to null (`held_for_review`, `draft_id`).
- `emitTurnEvent` records tenant, channel, train_mode, intent, confidence, awaiting, tools and latency.
- `withContactLock(tenant:contact|session)` serialises turns for the same contact.

**Pipeline stages in `runAgentChat`** ([langchainAgent.js](api/src/langchain/langchainAgent.js), line numbers at the stage comments):
1. **Session** (111): `getOrCreateSession`. Legacy intent names are mapped through aliases, and `hydrateContactSlots` copies phone, contact_number, customer_id, name and is_subscribed from the session or customer into `slots`, never overwriting existing values ([sessionSlots.js](api/src/langchain/sessionSlots.js) lines 20–52).
2. **Customer** (118): `resolveCustomer`, from the POS or the local DB.
3. **Scope and entry intent** (146): `scopeRouter`.
4. **Persist inbound** (165).
5. **Guardrails** (175): `detectInjection` and `detectOffScope`. A hit forces action 'respond' and skips tools.
6. **Intents** (182): `loadIntents()` reads active `ai_intents`, and the session's current intent is pinned.
7. **Models** (206): `resolveModels({intent, overrides, settings})` picks the classify, compose and fallback models from `ai_models` (the named row, else `is_default`; [models.js](api/src/langchain/models.js)), else the env defaults `CLASSIFY_MODEL` and `COMPOSE_MODEL` (default `qwen2.5:7b-instruct`) ([config.js](api/src/config.js)).
8. **Retrieval** (232): `retrieveContext` returns three kinds of hits from `ai_training` by pgvector similarity on `nomic-embed-text` 768-d embeddings: `promoted`, `knowledge` and `examples`, plus `nextIntentCandidates`. Kinds `promoted`, `knowledge`, `rag`, `faq` and `example` are retrievable. Feedback and promoted rows get weights of 1.15 and 1.10 ([retrieve.js](api/src/langchain/retrieve.js)).
9. **Flow** (261): `resolveTurnFlowMode` and `computeAllowedIntents` decide which intents are allowed. In strict mode that is the current intent plus its `next_intents`. An entry turn reopens the catalogue ([flowRouter.js](api/src/langchain/flowRouter.js)). `resolveConfirmationDecision` parses yes or no against `pending_action`.
10. **Classify** (293): `classifyTurn` makes an LLM call and returns intent, confidence, action, slotsUpdate, toolName, toolArgs and missingSlots ([classify.js](api/src/langchain/classify.js)).
    - A yes or no to a pending confirmation is decided by the state machine, not by the LLM.
    - The classifier runs again with the chosen intent's own model or prompt if it has one.
    - `overrides.force_intent` (Playground "Use this intent") sets confidence to 1, with reason `forced_by_trainer`.
    - `buildCandidates` records the top intents for trainers ([candidates.js](api/src/langchain/candidates.js)).
11. **Apply to session** (417+): slots are merged, and `explicitOrderSlots` parses quantity, size and schedule deterministically from Taglish text.
    - The confidence threshold is checked next. Low confidence with no grounding becomes a `handoff`, and `recordProposal()` writes an `ai_intent_proposals` row unless `observe_learning` is false.
    - In strict grounding mode, the turn falls back unless confidence is at least `max(settings, intent)` and a retrieved hit for that intent scores at least `min_score`.
    - **Working-tree change:** a turn where the session was awaiting a slot and this message supplied a declared slot (`slotsAnswered`, contact_number excluded) counts as grounded (`answered_slot_ask`), so strict mode no longer rejects answers like "3 po" (lines 531–541; [sessionSlots.js](api/src/langchain/sessionSlots.js) lines 90–103; [test/slot-answer.test.js](api/test/slot-answer.test.js)).
12. **Confirmation gate** (613): if any intent tool writes, or the intent has `confirmation_required`, the action becomes 'confirm' and the session sets `awaiting='confirmation'` and `pending_action={intent, tool, args, slots}`.
13. **Tool scoping** (623): only the intent's tools are bound. In Train Mode `free`, the `LEARNING_TOOLS` (draft-only intent and procedure tools) are added.
14. **Tool run** (672): the active procedure for the intent is loaded (`activeProcedure`, from Memory › Procedures). Tools run through `runIntentToolSequence` (a configured sequence) or `runAgentTurn` (tool loop). Writes need `writesApproved`, which comes from a confirmation 'proceed' ([agentRunner.js](api/src/langchain/agentRunner.js), [toolLoop.js](api/src/langchain/toolLoop.js), [tools/index.js](api/src/tools/index.js)).
15. **Compose** (832): `composeTurn` produces the only reply the customer sees. It takes the intent, slots, missing slots, tool results, procedure, promoted and knowledge hits, examples, recent replies and settings. In strict mode, knowledge is filtered to the intent, and a strict fallback returns a fixed clarify sentence ([compose.js](api/src/langchain/compose.js)).
16. **Persist** (895): `persistAndReturn` writes the outbound `ai_messages` row with `meta.loop` (from [loopRecord.js](api/src/langchain/loopRecord.js)) and `meta.analysis` (trace). It also updates the session (intent, awaiting, pending_action, slots). After a successful write, per-order slots are dropped and identity and address are kept (`KEEP_AFTER_WRITE`).

**LLM provider:**
- `src/ollama.js` resolves the base URL per tenant, from `ai_settings.ai_base_url` or else `OLLAMA_BASE_URL` (default `http://127.0.0.1:11434`) ([ollama.js](api/src/ollama.js) lines 1–9, [config.js](api/src/config.js)).
- Packages: `@langchain/ollama` and `ollama` ([package.json](api/package.json)).
- Default models: chat `qwen2.5:7b(-instruct)`, embeddings `nomic-embed-text` at 768 dimensions ([config.js](api/src/config.js)).

**How training artifacts feed back:**
- **Intent pick.** `POST /playground/turns/:id/rerun {intent}` first queues an `intent_example` suggestion. It then rewinds the turn: the old reply is soft-deleted with `superseded_by`, and the new one gets `rerun_of`. The same message is re-run with `force_intent`, and the new reply is stored as the suggestion's `response_text`. Re-running a turn that wrote to the POS is refused ([playground.js](api/src/routes/playground.js) lines 236–295).
- **Reply alternatives.** `POST /playground/turns/:id/alternatives` calls `composeAlternative` on the stored compose prompt, using `REPLY_STYLES`. It classifies nothing, runs no tools and writes nothing except `meta.alternatives`. It is refused for strict-mode replies and for confirmation questions ([playground.js](api/src/routes/playground.js) lines 297–327).
- **Picking an alternative.** `POST /playground/turns/:id/pick` runs `groundCheck`: every number must appear in the turn's facts. It then queues a `preferred_reply` suggestion with the rejected texts (lines 329–364).
- **Approval** (`approveSuggestion`, [suggestions.js](api/src/learning/suggestions.js) lines 132–195):
  - `intent_example` creates a `phrasing` memory, plus an `example` when there is a reply. It lowers the quality of the phrasings that misrouted the turn by 0.05 (minimum 0.2).
  - `preferred_reply` and `reply_correction` create an `example`, rate the original reply up or down in `ai_message_feedback`, and nudge the quality of the facts or phrasings used.
  - It returns `learned = {created, quality, rated_original, weights}` and invalidates the tenant cache.
- **Chat cards.** These are a Studio UI concept: details form, confirmation card, "Which did you mean?" and Next steps ([docs/studio.md](docs/studio.md) line 10). On the server they come from data the turn already returns: `awaiting`, `pending_action`, the intent's `slot_schema`, `trace.stages.classification.candidates`, and `meta.loop.outcome` (`follow_up` in chatView). Confirm and Cancel just send "Oo, tuloy po" or "Hindi na po" as the next turn.
- **Other loops:**
  - Low-confidence turns create `ai_intent_proposals`. These can be clustered (`learning/cluster.js`), drafted into a full intent form (`intents/draft.js`), and approved with an eval gate, intent versioning and rollback ([docs/studio.md](docs/studio.md) line 13).
  - Ratings in Chat or the Playground go to `ai_message_feedback`, which moves retrieval weights (`feedbackWeight` in [memory/usage.js](api/src/memory/usage.js)).

### Inferences
- Retrieved examples are filtered to the allowed intents and cannot add a new intent. So an approved phrasing only changes routing among intents that are already active.
- Because suggestions need owner or manager approval, a trainer's picks have no effect on the live agent until they are reviewed.

### Gaps
- I did not read the internals of compose.js (868 lines), classify.js (814) or retrieve.js (1263): prompt structure, rerank formula and dialect handling.
- I did not confirm exactly how `quality` enters the retrieval score.

---

## 4. How does simulation and evaluation work now?

### Takeaway
Review › Simulate replays customer messages through the live `runTurn`, in up to three modes (strict, open, training), each on a fresh `simulation` session. It runs in the background and stores results as an `ai_eval_runs` row of kind 'simulation'. It never answers a confirmation, so it never writes to the POS. The old file-based Scenarios runner, personas and goal checks are gone.

### Cited Findings
- **Modes** ([evals/simulate.js](api/src/evals/simulate.js) lines 18–23). The training mode never records proposals.
  - `strict`: `{train_mode:'off', strict_grounding:true, observe_learning:false, temperature:0}`
  - `open`: `{train_mode:'off', observe_learning:false}`
  - `training`: `{train_mode:'free', observe_learning:false, temperature:0.7}`
- **Limits:** `MAX_MESSAGES` = 20 per replay and `MAX_REPLAYS` = 10.
- **Replay sources.** `scriptFromSession(id)` takes a session's inbound messages, and each one's `expect_intent` is the intent of the reply that answered it (matched through `parent_id`). Alternatively the reviewer types "what-if" messages ([evals/simulate.js](api/src/evals/simulate.js) lines 45–54). In the Studio UI, `message => intent` sets the expected intent ([docs/studio.md](docs/studio.md) line 13).
- **`replayOne`**:
  - Creates session `sess_sim_*` with `tags=['simulation']` and metadata `{simulation_run_id, replay_title, mode}`.
  - Calls `runTurn({channel:'simulation', overrides: MODES[mode], returnTrace:false})` for each message.
  - Records per turn: n, user, reply, intent, expect_intent, matched, stage, awaiting, confidence, tools, ms, message_id, error.
  - Stops with an error if a tool wrote successfully. Stops with status 'stopped' at `awaiting==='confirmation'` (lines 60–104).
- **`summarizeSimulation`.** Per mode it counts replays, turns, checked, matched, fallbacks (stage fallback or intent matching /fallback/), asked (awaiting slot or stage ask), errors and `median_ms` (lines 107–127).
- **`startSimulation`**:
  - Only one simulation may run per tenant per hour; a second request gets 409.
  - Inserts a row with status running and `options={modes, replays}`.
  - Updates `results` and `summary` after each replay.
  - Final status is `passed` only if there were no errors and no turn had `matched === false`; otherwise `failed`. An exception gives `error`.
  - Runs inside `withTenant(tenantId)`. `setSimulationTurn` lets tests swap the engine (lines 134–179).
- **Route** ([routes/simulate.js](api/src/routes/simulate.js)): has its own `trainerOnly` check (owner, manager or trainer), zod `.strict()` bodies, and responses 202 `{run_id, runs}`, 404 for an unknown session, 400 when there is nothing to simulate, and 409 when a run is already going. The list endpoint returns summaries without `results`.
- `channel:'simulation'` is not 'eval'. `runTurn` therefore resolves Train Mode normally and passes `observe_learning` as given; every mode sets it to false. The `stores/overview` and loop reports filter out `channel = 'eval'` ([stores.js](api/src/routes/stores.js) line 45). The docs say simulated turns stay out of live reports ([docs/studio.md](docs/studio.md) line 13).
- A separate offline evaluator still exists: `npm run eval` ([scripts/eval.js](api/src/scripts/eval.js)). Proposal approval also runs an eval gate (see learning.js and docs/learning.md).
- **Removed:** `evals/scenarios.js` (505 lines: scenario catalogue from `data/scenarios`, verify checks, Markdown report), `scripts/scenarios.js`, `routes/scenarios.js`, `test/scenarios-db.test.js` and the `channel === 'scenario'` handling in turn.js (`git diff --stat`).

### Inferences
- **Possible bug (unverified).** `stores/overview` only excludes `channel <> 'eval'`, while simulations use `channel 'simulation'`. Unless `loopRecord` or `loopReports` filters by tag or channel elsewhere, simulated turns could be counted in the 7-day store stats. Check loopReports.js and loopRecord.js.
- Strict mode now accepts slot answers (Q3), so simulations in strict mode should stop failing on "quantity: 2" replies.

### Gaps
- I did not verify how loopReports.js excludes the `simulation` channel.

---

## 5. How are auth, roles and multi-tenant stores handled on the server?

### Takeaway
Users authenticate with HS256 JWTs signed on `node:crypto`, and the GSM worker uses a shared `SERVICE_TOKEN`. Each token carries one `tenant_id` and one `role`. `tenantContext` runs the request inside `AsyncLocalStorage`, and every query sets `app.tenant_id` so Postgres RLS isolates the tenant. Each Alayon POS store is its own AI tenant, and POS sign-in is federated.

### Cited Findings
- **Tokens** ([auth/tokens.js](api/src/auth/tokens.js)):
  - JWT with `aud='alayon-api'`. TTL comes from `JWT_TTL_SEC` (default 12 h). `JWT_SECRET` must be at least 32 characters in production; otherwise a random secret is generated per boot ([config.js](api/src/config.js)).
  - Write tools use HMAC confirm tokens bound to user, tool, an args hash and an expiry (default 300 s).
- **Middleware** ([auth/middleware.js](api/src/auth/middleware.js)):
  - `requireAuth` treats the `SERVICE_TOKEN` as role `service` on the default tenant. Otherwise it reads JWT claims `sub`, `role`, `username` and `tenant_id`, plus the POS claims `pos_user_id`, `pos_store_id` and `pos_stores`.
  - `tenantContext` returns 403 when the token has no tenant.
  - Role groups:
    - `STAFF_ROLES`: owner, manager, trainer, cashier
    - `EDITOR_ROLES`: owner, manager, trainer
    - `ADMIN_ROLES`: owner, manager
- **`routePolicy`**:
  - `service` may only call `POST /sms/inbound` and `POST /agent/sms/inbound`.
  - `rider` and unknown roles get 403.
  - `cashier` may read everything, but may write only through `STAFF_WRITES`: chat-view turn, rate and regenerate, `POST /playground/turn`, `GET/POST /messages/:id/feedback`, and `POST /sessions/:id/reset`.
  - Trainers may make all other writes except `ADMIN_WRITES`: custom-tools, settings, scopes, kinds, models (except `models/test-chat`), proposal approval, intent rollback and restore, procedure activation, train-mode, and approving, rejecting or bulk-handling suggestions.
  - Non-admins' `overrides` are reduced to `train_mode` (off or free), `temperature` (0–1), `scope`, `skip_tools` and `max_iterations` (1–8).
- **Per-route role checks.** Simulate requires a trainer or above. `stores/copy` requires owner or manager in both tenants, via `user_memberships()`. `stores/templates` POST requires owner or manager of the source store. `settings/ai-endpoint` is adminOnly.
- **Login flows** ([routes/auth.js](api/src/routes/auth.js)):
  - Local login checks the password with bcrypt, then reads memberships through the SECURITY DEFINER `user_memberships()` and picks the requested `tenant_id` or the first one. It returns 403 when the user has no memberships.
  - POS login: the POS is the identity provider, and credentials are never stored. POS roles map as OWNER→owner, ADMIN→manager, CASHIER and DISPATCHER→cashier, anything else→rider (lines 105–107).
    - The user is upserted as `pos_<id>` and membership is upserted per tenant.
    - Only an owner or manager can provision a tenant for a POS store that has none yet (`provisionTenantForStore`).
    - The token carries `pos_stores`.
  - `POST /auth/switch` issues a new token for another store: POS users choose from their `pos_stores`; other users need a membership.
- **DB tenancy** ([db.js](api/src/db.js)):
  - `withTenant(tenantId, fn)` uses AsyncLocalStorage and validates the id against `^[a-z0-9_-]{3,64}$`.
  - Each `query` runs `BEGIN; set_config('app.tenant_id', $1, true); …; COMMIT`.
  - Code outside a request falls back to `DEFAULT_TENANT_ID` (`tnt_alayon`).
  - RLS only applies when the API connects as `alayon_app`, not as a superuser or table owner ([m002_tenancy.sql](api/src/migrations/m002_tenancy.sql) header).
- **Multi-store routes.**
  - `stores/overview` loops over the caller's memberships and switches with `withTenant` for each one.
  - `stores/copy` uses one transaction and calls `set_config` to switch between tenants. Intents are copied by name as new versions, with `provenance.copied_from`. Active training rows are copied and deduplicated on user_text, intent and kind ([stores.js](api/src/routes/stores.js)).
  - Business-type templates live in tenants named `tpl_<business type>`, and new stores of that type start from them ([pos/tenants.js](api/src/pos/tenants.js); [test/business-template-db.test.js](api/test/business-template-db.test.js)).
- **Caching and runtime.** The per-tenant config cache, locks and the rate limiter use Redis when `REDIS_URL` is set and fall back to in-process otherwise ([config.js](api/src/config.js), [runtime/](api/src/runtime/)).

### Inferences
- **Token scope.** A token is scoped to one tenant. Studio has to call `/auth/switch` to change store, and `/stores/*` is the only cross-tenant API.
- **Role map gaps.** `tenant_users.role` allows 'trainer', but `POS_ROLE_MAP` never produces 'trainer'. POS-federated users can therefore only be owner, manager, cashier or rider unless someone edits the membership by hand. Owners and managers have the same API powers.
- **Duplicate checks.** simulate.js repeats a role check on top of routePolicy. Trainers may POST, while cashiers would already be blocked by routePolicy because `/review/simulate` is not in `STAFF_WRITES`.

### Gaps
- I did not check whether `tenant_users.store_ids` (store-level restriction within a tenant) is enforced anywhere.
- I did not read docs/tenancy.md in full.

---

## 6. What tests exist, and what do they cover?

### Takeaway
There are 28 test files in `api/test/`, run with `node --test` (`npm test`). Unit tests need no DB, Ollama or POS; they stub engines and models. The `*-db.test.js` files and some others need `TEST_ADMIN_DATABASE_URL` and `TEST_DATABASE_URL` (connecting as `alayon_app`) and are skipped otherwise.

### Cited Findings (file: test count, then coverage)

**Pure unit tests** (no database):
- [auth-guard.test.js](api/test/auth-guard.test.js) (19): liveness, forged, expired and wrong-secret tokens, the route policy and write guards.
- [memory.test.js](api/test/memory.test.js) (11): memory schemas, storage mapping, prompt blocks, the price guard, write policy.
- [pos.test.js](api/test/pos.test.js) (10): phone matching, money conversion, product matching, the grounding guard.
- [price-and-grounding.test.js](api/test/price-and-grounding.test.js) (9): strict composition, price questions routed to the catalogue intent, invented phone numbers blocked, dialect following.
- [chat-flow.test.js](api/test/chat-flow.test.js) (8): RAG prefix, settings normalization, strict flow transitions.
- [compose-helpers.test.js](api/test/compose-helpers.test.js) (8): confirm questions, order references, yes/no parsing.
- [stores-loop.test.js](api/test/stores-loop.test.js) (7): language detection, loop record, slot exposure.
- [tool-loop.test.js](api/test/tool-loop.test.js) (7): reads run in parallel, writes refused until confirmed, only one write per turn.
- [intent-draft.test.js](api/test/intent-draft.test.js) (7): drafting with a stubbed model.
- [ai-endpoint.test.js](api/test/ai-endpoint.test.js) (4): URL validation, including blocking metadata addresses.
- [classify-override.test.js](api/test/classify-override.test.js) (4): promoted-match override rules.
- [contact-lock.test.js](api/test/contact-lock.test.js) (4): serialising turns for one contact.
- [alternatives.test.js](api/test/alternatives.test.js) (3)
- [candidates.test.js](api/test/candidates.test.js) (3)
- [pos-product-match.test.js](api/test/pos-product-match.test.js) (3)
- [simulate.test.js](api/test/simulate.test.js) (3, modified): `scriptOf` cleanup and cap, and the summary.
- [slot-answer.test.js](api/test/slot-answer.test.js) (3, new): `slotsAnswered`.
- [custom-tools.test.js](api/test/custom-tools.test.js) (2)
- [ollama-options.test.js](api/test/ollama-options.test.js) (1): numeric-string coercion.

**Database tests:**
- [learning.test.js](api/test/learning.test.js) (17): proposal, cluster, approve, eval gate, rollback; Guided drafts; corrections.
- [tenancy.test.js](api/test/tenancy.test.js) (8): isolation between tenants.
- [memory-db.test.js](api/test/memory-db.test.js) (8, modified): custom tools through an intent sequence, retrieval preview isolation, **simulation runs readable only by the owning store and startable only by trainers and up** (line 142, replacing scenario coverage), the m007 backfill, the knowledge price guard, cashier read-only access, bulk import, and procedure activation.
- [mcp.test.js](api/test/mcp.test.js) (6): role-filtered tools, preview then commit with a confirm token and idempotency key, replay, tenant binding.
- [suggestions-db.test.js](api/test/suggestions-db.test.js) (6): picks wait for review, approval writes memory and moves quality, isolation between stores, re-running a turn that wrote is refused.
- [intent-studio-db.test.js](api/test/intent-studio-db.test.js) (4)
- [business-template-db.test.js](api/test/business-template-db.test.js) (3)
- [memory-usage-db.test.js](api/test/memory-usage-db.test.js) (3)
- [ai-endpoint-db.test.js](api/test/ai-endpoint-db.test.js) (2)
- [test/docker.sh](api/test/docker.sh) is a helper script.

**Removed:** [scenarios-db.test.js](api/test/scenarios-db.test.js), deleted in the working tree.

### Inferences
- Coverage is strongest on safety: auth, tenancy, write confirmation and grounding. The 1,700-line `runAgentChat`, and compose and classify, are tested mostly through helpers and stubs rather than end-to-end with a real model.
- No test covers the shadowed duplicate routes or `/stores/overview` statistics.

### Gaps
- I did not run the test suite, so pass/fail status is unknown.
