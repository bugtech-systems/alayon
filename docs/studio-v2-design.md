# Agent Studio v2 — design system and platform spec

Status: proposal (2026-12-10). Phases 1 (Scenarios removed, Review › Simulate), 2 (session context in Redis, TurnContext, Playground › Context) 3 (pipeline stages, Extract role, ResponsePlan and answer templates) 4 (agent profile, Agent model role, Models page as role pickers) and 5 (typed procedures, Training proposals, Review inbox and sessions) are implemented. Scope: the Studio (`web/studio`) and the agent loop (`api/src/langchain`).
This spec extends what exists; it doesn't replace it. Each section ends with **Changes from today**.
Terms follow [`CONTEXT.md`](../CONTEXT.md). The design review of 2026-12-11 answered the open questions; its decisions are in §14 and in [`docs/adr/`](adr/).

> A self-improving, multi-tenant AI agent studio: businesses train an agent from their own
> conversations, review what it proposes, and publish procedures, knowledge and examples
> that change how the agent behaves on the next turn.

---

## 1. Principles

1. **One loop, everywhere.** Chat, Playground, SMS, simulation and eval go through one
   pipeline (`runTurn`). Modes and settings change parameters, never the shape of the loop.
2. **Context is a contract.** Every stage reads the same `TurnContext` and writes back a typed
   result. Nothing reaches into the session ad hoc.
3. **The agent proposes, a person disposes.** Training never changes live behavior until a
   reviewer approves. Write tools always ask the customer to confirm.
4. **Simple settings with a visible effect.** Each setting maps to named runtime parameters,
   and the Studio shows that mapping.
5. **Replies show their work.** Every final reply is built from the process it ran, the tool
   results it used and a template, never free-written facts.
6. **Store first.** Every key, row, tool and model choice is scoped to one Store. In code a Store
   is a tenant (`pos_<slug>`). "Tenant" is an implementation word only and never appears in the UI.

---

## 2. Information architecture

```
Chat        Chat · Playground
Train       Memory · Intents · Review
Build       Tools · Models
Insight     Reports
Settings    Agent · Stores · AI server
```

| Screen | Job | Replaces |
|---|---|---|
| Chat | Live test as a customer, rate replies | same |
| Playground | Modes, pipeline inspector, context inspector, training controls | same, plus **Context** tab (§5) |
| Memory | Procedures, Knowledge, Examples (phrasings become an Example type) | 4 tabs → 3 |
| Intents | Catalog, flow map, intent editor (slots, procedure, tools, flow) | same; procedure editing moves into the intent |
| Review | One inbox: proposals, session picks, simulate, approve | Review + Scenarios + Reports › Simulation |
| Tools | SQL, API and MCP tools: create, generate, test, bind | Models and tools › Tools |
| Models | Default model per pipeline role | Models and tools › Models (registry editing removed) |
| Reports | Live agent analytics | Reports minus Simulation/Scenarios tabs |
| Settings | Agent profile (§9), Learning mode, stores, AI server | same, simplified |

### Removing Scenarios

Scenarios (personas, goals, scenario × mode grid) are dropped. What they gave is covered better
by **Review › Simulate** (§7.4), which replays *real* session turns against a proposal and
against a regression set built from approved examples.

| Remove | Notes |
|---|---|
| `web/studio/src/app/(studio)/scenarios/`, `components/scenarios/*`, `lib/api/scenarios.ts` | nav entry in `components/layout/nav.ts` |
| `components/reports/ScenarioRuns.tsx`, Reports › Scenarios tab | |
| `api/src/routes/scenarios.js`, `api/src/evals/scenarios.js`, `api/src/scripts/scenarios.js` | keep `evals/simulate.js`; Review › Simulate uses it |
| `scenarios.run` capability | fold into `review.work` |
| `m011_scenarios` tables | export each scenario's customer lines into the Regression set of its Store's Template (§7.4), then a new migration drops the tables one release later |
| Sandbox Studio (`web/server.js`, `web/public`, `web/test`, `web/Dockerfile`, the `web` compose service, the :3100 smoke check, `STUDIO_SANDBOX_URL`) | deleted now ([ADR 0001](adr/0001-delete-the-sandbox-studio.md)); its iteration chips, per-stage timings and retrieved-memory panel move into Playground › Context |
| `channel: 'scenario'` in `turn.js` | becomes `channel: 'simulation'` |

---

## 3. The agent pipeline

Seven fixed stages. Each is a function `(ctx: TurnContext) => StageResult`. A stage may
**short-circuit** to Respond (e.g. Clarify asks for a slot). Each stage has one model role (§8)
or none.

```
 ┌───────────┐  ┌──────┐  ┌─────────┐  ┌──────────────────────────┐  ┌───────┐  ┌─────────┐  ┌──────┐
 │Understand │→ │ Plan │→ │ Clarify │→ │ Process (agentic loop)   │→ │ Guard │→ │ Respond │→ │ Next │
 └───────────┘  └──────┘  └─────────┘  │  think → act → observe ↺ │  └───────┘  └─────────┘  └──────┘
  classify       procedure  ask slots   └──────────────────────────┘   grounding   compose     predict
  + extract      + memory   / confirm      agent role                   rules       role        intent
```

| Stage | Reads | Writes | Model role | Short-circuits when |
|---|---|---|---|---|
| **Understand** | message, history, slots, recent intents | `intent`, `candidates[]`, `extracted_slots`, `language` | `classify`, `extract` | ambiguous (gap < threshold) → "Which did you mean?" |
| **Plan** | intent, procedure, memory | `plan` (procedure steps resolved to this turn), `memory_used` | — (retrieval) | no procedure + Learning mode → draft proposal (§6) |
| **Clarify** | intent slot requirements, slot ledger | `missing[]`, `awaiting` | — | required slots missing, or a write tool needs a yes |
| **Process** | plan, slots, tool results | `tool_runs[]`, updated slots | `agent` | step limit, a write without confirmation, error budget |
| **Guard** | draft facts, tool results, knowledge | `guards[]` (pass/fail) | — | ungrounded fact → strip or fall back |
| **Respond** | everything above, template | `reply`, `response_plan` | `compose` | — |
| **Next** | flow, intent, slots | `next_intent`, follow-ups | — | terminal intent |

### 3.1 The agentic loop (Process)

```
for step in 1..maxSteps (default 4):
  think   agent model gets: goal, plan step, slot ledger, tool results so far, allowed tools
  act     emits one tool call (or "done")
  check   args validated against the tool's input schema; slots fill missing args;
          write tool → stop and set awaiting=confirmation with a ConfirmCard
  observe result appended to ctx.tool_results (and Redis, §4); extracted values update slots
  stop    when the procedure's goal check passes, the model says done, or limits hit
```

Rules: reads may run in parallel; a write runs once, only after a yes (existing
`resolveConfirmationDecision`); a repeated identical call is refused (`repeatGuard`); every
step is recorded in `meta.loop.steps[]` for the Playground Flow tab.

**Changes from today:** `langchainAgent.js` (≈1,700 lines) is split along these stages into
`pipeline/{understand,plan,clarify,process,guard,respond,next}.js` around one `runPipeline(ctx)`.
`classify.js`, `toolLoop.js`, `compose.js`, `flowRouter.js` already map onto stages and move
largely as they are. Slot extraction gets its own model role instead of riding the classifier.

As built (phase 3): `runPipeline` runs eight stage modules in `api/src/langchain/pipeline/`
(`context`, `understand`, `plan`, `clarify`, `process`, `respond`, `guard`, `next`; the loading
half of Understand became its own `context` stage) over one turn state, moved verbatim from
`runAgentChat` and pinned by an end-to-end test recorded before the move. `trace.pipeline` and
`meta.loop.pipeline` hold each stage's time and outcome. Extract runs only when `extract_model`
is set and differs from Classify, so existing stores make no extra call. Answer templates are a
new `metadata.reply_template`, rendered in code; the older `response_template` stays as
guidance to the model. The write-behind session store and rolling summary are still open.

---

## 4. Session data and context in Redis

Redis holds the **hot** session; Postgres (`ai_sessions`, `ai_messages`) stays the durable
record, written at the end of each turn. Without `REDIS_URL` the existing in-memory fallback
(`runtime/redis.js`) applies. Keys use the existing `tkey(tenant, …)` prefix.

| Key (`t:{tenant}:s:{session}:…`) | Type | Holds | Cap / TTL |
|---|---|---|---|
| `state` | hash | `current_intent`, `awaiting`, `pending_action`, `turn`, `mode`, `customer_id`, `language` | 24 h sliding |
| `slots` | hash | current slot values (JSON per field: `value, source, turn, intent, confidence`) | 24 h |
| `slots:log` | stream | every slot change: set, corrected, cleared, with turn and source | 200 entries |
| `intents` | list | last 5 **intent frames**: `{intent, turn, slots_extracted, missing, outcome}` | 5 |
| `tools` | list | accumulated tool results: `{id, tool, args, ok, summary, data, turn, fresh_until}` | 20, per-tool freshness |
| `msgs` | list | last 12 messages | 12 |
| `summary` | string | rolling summary of older turns (compose model, every 6 turns) | 24 h |
| `lock` | string | per-contact lock (existing `locks.js`) | 30 s |

As built (phase 2): the slots, slot log, intent frames and tool results live in one JSON key,
`t:{tenant}:s:{session}:ctx`, written once per turn (the per-contact lock already serializes
turns), and Postgres keeps a copy in `flow_state.context` instead of Redis being the only
copy of anything. `state`, `msgs` and the summary stay in `ai_sessions` for now; the
write-behind session store and the rolling summary are left for the pipeline split (phase 3).

Redis is optional ([ADR 0004](adr/0004-redis-optional-until-scale-out.md)). Compose runs it by
default as the hot cache, but the API must work without `REDIS_URL`, because Postgres keeps the
durable copy. Redis becomes required only when a deployment runs more than one API process.

Tool freshness comes from the tool definition (`cache_ttl`): a balance lookup may be fresh
for 60 s, a product list for 10 min. Stale results stay in context marked `stale: true` so
the agent re-reads instead of quoting them.

### 4.1 TurnContext — always built, always the same shape

```ts
type TurnContext = {
  tenant: { id: string; profile: AgentProfile };            // §9
  session: { id: string; turn: number; mode: 'strict'|'open'|'training'; channel: string };
  customer: { id?: string; name?: string; phone?: string } | null;
  message: { text: string; language: string };
  history: { summary: string; recent: Msg[] };
  slots: {
    values: Record<string, SlotValue>;     // everything known this session
    log: SlotChange[];                     // how it got there
  };
  intents: {
    current: { name: string; required: SlotSpec[]; filled: string[]; missing: string[] } | null;
    recent: IntentFrame[];                 // last 5: intent + the slots it extracted
    candidates: { name: string; score: number; source: 'classifier'|'memory'|'flow' }[];
  };
  tool_results: ToolResult[];              // accumulated, with freshness
  memory: { procedure?: Procedure; knowledge: Knowledge[]; examples: Example[] };
  awaiting: null | { kind: 'slots'|'confirmation'|'choice'; detail: unknown };
};
```

**Prompt assembly order** (fixed, truncated from the bottom up when over budget):
profile → current intent and its slot requirements → missing slots → slot values →
recent intent frames → fresh tool results (summaries; full data only for the current step) →
procedure → knowledge → examples → history summary → recent messages → message.

The four context rules from the brief are enforced here, not left to prompts:
slot values and history are always present; accumulated tool results are always present
(summarized); recent intents carry their extracted slots so a switch from `order.create` to
`order.status` reuses `phone`; the current intent's requirements and what's missing are
always stated.

**Changes from today:** sessions live in `ai_sessions` columns (`slots`, `flow_state`,
`pending_action`, `recent_replies`) read from Postgres each turn. Redis becomes the read path;
`session.js` becomes a write-behind repository. Tool results gain a session-level
accumulator (today `buildToolContext` only sees the current turn's runs).

---

## 5. Learning mode: intent proposals

In Learning mode, when Understand finds no intent above threshold — or a cluster of unplaced
messages forms (`learning/cluster.js`) — the agent drafts an **IntentProposal** and keeps the
conversation going with its best safe answer (or the fallback).

```ts
type IntentProposal = {
  name: string;                    // e.g. "delivery.reschedule"
  description: string;
  goal: string;                    // the outcome that means "done"
  slots: SlotSpec[];               // name, type, required, prompt, example, validation
  procedure: Procedure;            // §6.1
  tools: { name: string; args_from: Record<string, string> }[];   // arg ← slot
  flow: { next: string[]; complete_into?: string; fallback?: string; terminal: boolean };
  examples: { text: string; language: string }[];
  response_template: string;       // §10
  evidence: { session_id: string; message_ids: string[] };
  confidence: number;
  status: 'draft'|'proposed'|'customized'|'simulated'|'approved'|'rejected';
};
```

The draft also checks the catalog: if a close intent exists, it proposes an **improvement**
(added phrasings, a new slot, a procedure step) rather than a new intent, shown as a diff.

**Changes from today:** `intents/draft.js` and Review › Proposals › Draft intent already fill
the intent form. v2 makes the procedure and response template first-class parts of the draft
and lets Learning mode draft during the turn, not only from clusters afterward.

As built (phase 5): `api/src/learning/propose.js` builds the proposal. `draftTrainingProposal` drafts the
intent form with the model, picks **new_intent** or **improvement** (`closeIntent`: the best catalog
candidate above 0.2, never fallback or help_menu) and builds a typed procedure from the draft
(`procedureFromDraft`: ask per required slot, confirm before the first write, tool steps, respond).
It is stored in `suggested.proposal` next to `suggested.intent_draft`. In Learning mode (guided, free)
the plan stage drafts it in the background after the reply (`trace.recovery.proposal_drafting`);
Chat records the message but does not draft. `recordProposal` skips a message rejected in the last
30 days and any turn removed from learning.

---

## 6. Agent memory: Procedures, Knowledge, Examples

| Kind | What it is | Used by | Created from |
|---|---|---|---|
| **Procedure** | Goal, steps, sequence of processes and tool calls for one intent | Plan, Process | approved proposals; edited in the intent |
| **Knowledge** | Verified facts and policies (prices, hours, rules) | Understand, Guard, Respond | approved session picks, manual entry |
| **Example** | A message → intent → reply pair; types: `phrasing`, `exchange`, `correction` | Understand (phrasings), Respond (style) | ratings, corrections, picks |

### 6.1 Procedure

```ts
type Procedure = {
  intent: string;
  goal: string;                       // checked at the end of Process
  preconditions: string[];            // e.g. "customer identified"
  steps: {
    n: number;
    action: 'ask'|'tool'|'confirm'|'branch'|'respond';
    slot?: string;                    // ask
    tool?: string; args_from?: Record<string,string>;   // tool
    when?: string;                    // branch condition over slots/tool results
    goto?: number;
    note?: string;
  }[];
};
```

The Intents editor gets a **Procedure** tab drawn as a step list with a mini flowchart (reusing
`FlowMap`). Memory › Procedures lists them across intents with usage and rating.

**Changes from today:** `memory/schemas.js` already has `goal` and ordered `steps`; v2 adds
the typed `action`, `args_from` and `when` so the agent loop can follow a procedure step by
step. Phrasings stop being a separate tab.

As built (phase 5): migration `m012_typed_procedures` adds `action`, `slot`, `when_expr` and `goto_step`
to `ai_procedure_steps` and `learned_as` to `ai_procedures`. `ProcedureStep` (`memory/schemas.js`)
accepts `args_from` as `args_map` and checks each action's fields; `parseCondition` reads `when`
(`slots.`, `tool.`, `customer.` paths, `== != >= <= > <`, `and`/`or`). `langchain/procedureRun.js`
walks a typed procedure: the plan stage stops at the first ask (that slot is asked first) or at a
confirm or write (confirmation required), and the process stage runs the tool steps in order with
`{{slots.x}}` arguments, refusing an unconfirmed write (`trace.stages.procedure.run`). Procedures
with no typed step behave as before. The Intents editor Procedure tab is not built; procedures are
edited in Memory › Procedures and in the Review proposal.

---

## 7. Review: one inbox

```
 Sources                          Work                               Outcome
 ─────────                        ─────                              ───────
 Sessions  (pick / remove turns) ─┐
 Unplaced messages (clusters)    ─┤→  Propose → Customize → Simulate → Approve → Procedure
 Ratings & corrections           ─┤                                    │         Knowledge
 Learning mode proposals         ─┘                                    └ Reject   Example
```

### 7.1 Sessions

Open any conversation (live, playground, simulation). Each turn has: **Include** (default),
**Remove** (excluded from learning — wrong data, test noise, PII), and **Use as evidence**
for a proposal. Removing a turn also lowers the retrieval weight of anything learned only
from it. Bulk: remove a whole session from learning.

### 7.2 Propose

From selected turns, **Propose** asks the model what to learn: new intent, intent change,
procedure, knowledge or example. Each proposal states *why* (evidence turns quoted) and *what
changes*.

### 7.3 Customize

The proposal opens in the same editor as the thing it creates (Intent editor, Procedure
steps, Knowledge form, Example form), with drafted fields marked. A **diff** against the
current version is always visible.

### 7.4 Simulate

Replaces Scenarios. Runs on fresh `simulation` sessions (never writes to the POS; stops at
the confirmation card):

- **Evidence replay**: the turns the proposal came from, with and without the change.
- **Regression set**: each Template has one, its Stores inherit it and may add their own lines.
  A run picks up to 30 lines of nearby intents (by embedding), to catch the change stealing
  their traffic. Approving a Proposal that changes an intent or a procedure replays it
  first. If a line that used to pass now fails, the approval is blocked unless the **Owner**
  (not a Manager) overrides it and gives a reason.
- **What-if**: type a message and see both versions side by side.

Result: pass/fail per message, the intent picked, slots extracted, tools called and reply,
old vs new. The existing eval gate on approval stays and reuses these runs.

### 7.5 Approve or reject

Approve writes the artifact **in the model's own words**: the model restates the approved
content as it understood it ("When a customer asks to move a delivery, I need the order
number and the new date, check the slot with `delivery_slots`, then confirm…"). The reviewer
sees this **Learned as** text before publishing and can edit it. Rejected proposals keep the
note and suppress the same cluster for 30 days.

Roles:
- Trainers propose and customize. A Trainer's direct edit to an intent or memory item also
  becomes a Proposal (origin *person*).
- Owners and Managers approve. Their own direct edits apply at once as a new version.
- Only an Owner grants the Trainer role, per person, per Store, in Studio
  ([ADR 0002](adr/0002-trainer-role-lives-in-studio.md)).

Every Proposal has an **origin** (*person*, *agent* or *template*) and a **kind**. "Suggestion"
is no longer a separate concept. When an Operator updates a Template, its existing Stores get the
changes as Proposals with origin *template*, approved Store by Store. A **Held reply** shows in
the inbox as a filter but is not a Proposal: it gates one customer message. Anyone who can chat
(Staff included) may release it. If nobody does within the Store's timeout (default 10 minutes),
it expires unsent and the customer is told someone will get back to them.

**Changes from today:** four tabs (Proposals, Held replies, Suggestions, Rated replies) become
one list with filters by source and status; Held replies stays as a filter. Suggestions and
proposals share one status model.

As built (phase 5): `api/src/learning/inbox.js` and `routes/review.js` serve `GET /review/inbox`
(sources training, unplaced, held, pick, rating; statuses open, approved, rejected),
`GET /review/sessions[/:id/turns]`, `POST /review/turns/:id/exclude`, `POST /review/sessions/:id/exclude`,
`POST /review/propose`, `POST /review/proposals/:id/draft` and `POST /review/proposals/:id/learned-as`.
Removed turns are kept in `ai_learning_exclusions`; removing one deactivates the `ai_training` rows
learned from it (marked `excluded_from_learning`) and rejects its open proposals and picks, and
including it reactivates only those rows. Approve (`/learning/proposals/:id/approve`) takes
`procedure` and `learned_as`. The Studio Review page has Inbox, Sessions and Simulate. Not built:
a what-if regression run per proposal (use Simulate).

---

## 8. Models: defaults per pipeline role only

The Models page shows one picker per role, plus a **Test** button per row. Nothing else.

| Role | Stage | Default today |
|---|---|---|
| Classify | Understand: intent | `classify_model` |
| Extract | Understand: slots | (new; falls back to Classify) |
| Agent | Process: loop and tool calling (needs tool-calling support) | `default_model` |
| Compose | Respond: final reply | `compose_model` |
| Embeddings | Retrieval (system, owners only) | `embed_model` |

Picker lists installed models from the store's AI server, flags ones without tool calling for
the Agent role, and shows median latency from the last 100 turns.

**Changes from today:** the model registry editor (system instruction, temperature, top P per
model) and per-intent model overrides go away; tone and creativity live in the Agent profile
(§9). `normalizeRuntimeSettings` keeps reading old columns as aliases. Install from Ollama
stays, under AI server.

As built (phase 4): `api/src/routes/modelRoles.js` serves the pickers (`GET /models/roles`,
`PUT /models/roles/:role`, `POST /models/roles/:role/test`). Picking a tag installed on the AI
server registers it in `ai_models` (`metadata.registered_by: role_picker`); embeddings are
owner-only and never empty. Empty roles report the model they run on (`effective`). The Agent
role falls back to Compose, so stores that set nothing behave as before. Per-intent models are
not removed: they are hidden in the intent editor unless set, and a store's pick for the role
now beats them. The registry editor and test chat left the Studio; their endpoints stay.

---

## 9. Agent profile (simplified settings)

Seven settings, each with a visible effect.

| Setting | Values | Drives |
|---|---|---|
| **Persona** | name + one-line role ("Alayon's order assistant") | system prompt header |
| **Tone** | Warm · Neutral · Formal | compose instructions, greeting/closing templates |
| **Language style** | Taglish · Filipino · English · Match customer | `response_style`, language detection use |
| **Reply length** | Short · Medium · Detailed | `max_response_length` 240 / 480 / 900 |
| **Creativity** | Precise · Balanced · Expressive | temperature 0 / 0.3 / 0.7 (compose only) |
| **Understanding** | Strict · Balanced · Exploratory | confidence 0.55/0.35/0.25, ambiguity gap 0.08/0.04/0.02, `rag_min_score` |
| **When unsure** | Ask · Hand off · Fallback text | fallback branch + text |

Plus Learning mode (Off · Guided · Free) and the agent on/off switch. A **Preview** pane under
the form re-renders one stored reply with the new settings so the effect is visible before
saving. Advanced numbers stay readable (owners) but aren't the primary controls.

As built (phase 4): `api/src/langchain/agentProfile.js` holds the choices and their numbers;
the profile is stored in `ai_settings.metadata.profile` and saving writes the derived columns,
so the pipeline reads the same settings as before. When unsure defaults to Hand off (today's
behavior); Ask clears the tool and asks one question; Fallback text sends `fallback_message`
without composing. Preview rewrites the latest stored reply from its recorded compose prompt
(`POST /settings/preview`). Stores without a saved profile get one inferred from their numbers.

---

## 10. Final response contract

Respond never free-writes. It fills a **ResponsePlan**, then renders it with the intent's
template in the profile's tone and language.

```ts
type ResponsePlan = {
  did: string[];          // the process: "Checked your account", "Found 2 open orders"
  found: { label: string; value: string; source: string }[];  // tool results, grounded
  answer: string;         // the direct answer
  needs?: string[];       // missing slots, phrased as questions
  confirm?: { action: string; summary: Record<string,string> };
  next?: string[];        // follow-ups from flow.next
};
```

Template per intent (from the proposal or Examples), e.g. `order.status`:

```
{{greeting}} {{did | join}}.
{{#found}}• {{label}}: {{value}}
{{/found}}{{answer}}
{{#next}}Gusto n'yo po bang {{.}}?{{/next}}
```

Rendered: *"Na-check ko po ang account n'yo. • Order #1042: out for delivery, ETA 3:00 PM.
Darating po ito ngayong hapon. Gusto n'yo po bang i-track ang rider?"*

Guard checks every `found.value` against `ctx.tool_results` or knowledge; anything without
a source is dropped.

Decided 2026-12-11: only intents with tools must carry `did` and `found`; chit-chat may skip
them. Templates use **plain placeholders only** (`{{name}}`, `{{a.b}}`), so Trainers can edit
them without learning a template language. A list placeholder renders in one fixed shape:
`{{did}}` joins its items, and `{{found}}` renders one "• label: value" line per item. An
empty value renders as nothing.

**As built (2026-12-11):** `templateSyntaxError` in `responsePlan.js` refuses sections
(`{{#…}}`, `{{^…}}`, `{{/…}}`), filters (`| join`) and `{{.}}`. The intents API (create, bulk,
update) and the intent editor both enforce it. A line whose placeholders all render empty is
dropped. Stored templates that still use sections keep rendering until they are rewritten.
Example: `{{did}}.` / `{{found}}` / `{{answer}}` on three lines.

---

## 11. Tools: SQL, API, MCP

One definition for all three kinds, stored per tenant, bound to intents and procedure steps.

```ts
type ToolDefinition = {
  name: string;                    // snake_case, unique per tenant
  kind: 'sql'|'api'|'mcp';
  description: string;             // what the agent sees
  effect: 'read'|'write';          // write ⇒ always confirm
  inputs: SlotSpec[];              // typed args; maps from slots
  output: { summary_template: string; fields: string[] };  // for ResponsePlan.found
  cache_ttl_s: number;             // freshness in Redis (§4)
  config:
    | { kind: 'sql'; connection: string; query: string; params: string[]; row_limit: number }
    | { kind: 'api'; connection: string; method: 'GET'|'POST'; path: string }
    | { kind: 'mcp'; connection: string; tool: string };
  status: 'draft'|'tested'|'active';
};
```

**Connections** (DSN, base URL, MCP server, credential env name) stay operator-defined, as in
`CUSTOM_TOOL_CONNECTORS` today. Stores define tools *on* a connection; they never enter
secrets or arbitrary hosts. This keeps the SSRF and credential boundary where it is.

### 11.1 Text-to-SQL builder

1. Pick a read-only connection. The builder introspects its schema (tables, columns, FKs,
   sample values for enum-like columns) and caches it.
2. Describe the tool: "Open orders for a customer by phone, newest first."
3. The Agent model drafts a parameterized `SELECT` plus inputs and output fields.
4. **Validation** before it can be saved: parses as a single `SELECT` (no DDL/DML, no
   multiple statements, no `pg_*`/`information_schema` outside introspection), every user
   value is a `$n` parameter, `LIMIT` ≤ `row_limit`, and the tenant predicate the connection
   requires is present. Runs in a read-only transaction with a 3 s statement timeout
   (existing runner behavior).
5. **Test** with sample args → rows, summary preview.
6. Bind to an intent or procedure step; map each input to a slot.

The agent may also *propose* a SQL tool in Learning mode when a procedure step needs data no
tool returns; it goes through Review like any proposal.

**Changes from today:** connectors are env-only and tools are bound to fixed queries. v2 keeps
connections in env and moves tool definitions to a `ai_tools` table with versions, the
builder, test runs and status.

---

## 12. Design system extensions

The base tokens in `web/studio/src/app/globals.css` (deep ocean + aqua, dark-first) and the
`components/ui/*` primitives stay. v2 adds semantic tokens and composite components.

### 12.1 New tokens

```css
:root {
  /* Pipeline stages — one hue each, used in StageRail, Flow, Reports */
  --stage-understand: #60a5fa;  --stage-plan: #c084fc;   --stage-clarify: #fbbf24;
  --stage-process:    #22b0d6;  --stage-guard: #f472b6;  --stage-respond: #34d399;
  --stage-next:       #94a3b8;

  /* Memory kinds */
  --mem-procedure: #c084fc;  --mem-knowledge: #60a5fa;  --mem-example: #34d399;

  /* Tool kinds */
  --tool-sql: #fbbf24;  --tool-api: #22b0d6;  --tool-mcp: #c084fc;

  /* Review status (map onto existing semantic tokens) */
  --status-draft: var(--muted);     --status-proposed: var(--info);
  --status-simulated: var(--purple); --status-approved: var(--success);
  --status-rejected: var(--danger);

  /* Diff */
  --diff-add-bg: rgba(52,211,153,.12);  --diff-del-bg: rgba(248,113,113,.12);

  /* Spacing and motion (formalize what components already use) */
  --space-1: 4px; --space-2: 8px; --space-3: 12px; --space-4: 16px; --space-6: 24px; --space-8: 32px;
  --dur-fast: 120ms; --dur-base: 200ms; --ease-out: cubic-bezier(.2,.8,.2,1);
}
```

Colour is never the only signal: every stage, kind and status also has an icon and a label.
Check each new hue for 3:1 against `--surface` and `--surface-2` before shipping.

### 12.2 New components

| Component | Purpose | Key props | States | A11y |
|---|---|---|---|---|
| **StageRail** | The 7 stages of one turn, with time and outcome | `stages: StageResult[]`, `active`, `onSelect` | idle, running, ok, short-circuit, error | `role="list"`; each stage a button with `aria-current`; arrow keys move |
| **ContextInspector** | Live `TurnContext`: slots, intent frames, tool results, memory used | `ctx`, `turn`, `diffFrom?` | loading, empty, stale-highlighted | tree with `role="tree"`; copy JSON |
| **SlotLedger** | Slot values with source, turn and history; missing slots for the current intent | `values`, `log`, `required` | filled, missing, corrected, stale | table; missing announced as "required, missing" |
| **IntentFrameList** | Last 5 intents and what each extracted | `frames` | current, completed, abandoned | list |
| **ToolResultCard** | One tool run: args, summary, data, freshness | `run`, `expanded` | ok, error, stale, write-pending | disclosure button |
| **ProposalCard** | One review item with evidence and status | `proposal`, `onOpen` | the 6 statuses | status in text, not only colour |
| **DiffView** | Current vs proposed for intents, procedures, knowledge | `before`, `after`, `mode: 'split'|'inline'` | — | additions/deletions also marked `+`/`−` |
| **ProcedureSteps** | Editable step list with action types | `steps`, `tools`, `slots`, `onChange` | view, edit, invalid step | reorder with keyboard (Alt+↑/↓) |
| **SimResultGrid** | Old vs new per message | `rows`, `filter` | running, pass, fail, changed | table with summary row |
| **LearnedAs** | The model's restatement before publish | `text`, `editable` | draft, edited | textarea with label |
| **ToolBuilder** | Kind picker → config → test → bind | `connections`, `onSave` | draft, generating, invalid, tested | stepper with `aria-current="step"` |
| **SqlPreview** | Generated SQL with validation results | `sql`, `checks[]` | valid, warning, blocked | checks listed as text |
| **ModelRolePicker** | One role, one model, test, latency | `role`, `models`, `value` | ok, missing tool-calling, unreachable | select with description |
| **ProfileSlider** | 3-step setting with live preview | `label`, `options`, `value`, `effect` | — | `role="radiogroup"` |

### 12.3 Patterns

- **Inspector layout**: chat left, inspector right with tabs Pipeline · Flow · Context · Logs.
  Context is new and default when Learning mode is on.
- **Review workspace**: inbox list left; right pane steps through Evidence → Customize →
  Simulate → Learned as, with Approve/Reject fixed at the bottom.
- **Editor + diff**: any editor opened from a proposal shows the diff in a collapsible strip
  above the form.
- **Every write is a card**: tool writes, approvals and deletions go through a confirm card
  that names the action and target.

---

## 13. Rollout

| Phase | Ships | Depends on |
|---|---|---|
| 0 | Hardening: delete the sandbox; CI gates on API tests, Studio typecheck, lint and production build; Business type read from the POS on every sign-in with a Template-mismatch warning; block reply alternatives with unverified numbers; guard against internal words in replies; leave `simulation` out of Store stats; fix the docs | — (added 2026-12-11; runs before the next phase) |
| 1 | Remove Scenarios; Review › Simulate on `evals/simulate.js`; nav update | — |
| 2 | Redis session store + `TurnContext` builder; Context inspector | — |
| 3 | Pipeline split into stages; Extract role; ResponsePlan + templates | 2 |
| 4 | Agent profile; Models page reduced to role pickers | 3 |
| 5 | Typed procedures; Learning mode in-turn proposals; unified Review | 3 |
| 6 | `ai_tools` table, Tool builder, Text-to-SQL | 3 |

Phases 1 and 2 can run in parallel; 4, 5 and 6 can run in parallel after 3.

## 14. Decisions (2026-12-11)

The design review answered the former open questions:

1. **Scenario data:** export it into each Template's first Regression set, then drop the tables one release later.
2. **Redis:** optional until the API scales out to more than one process ([ADR 0004](adr/0004-redis-optional-until-scale-out.md)).
3. **Connections:** only Operators add them. Owners define tools on existing connections.
4. **`did` + `found`:** required only for intents with tools.
5. **Template language:** plain placeholders only (§10, built).

Further decisions:

- A hardening phase 0 runs before the next phase (§13).
- The sandbox Studio is deleted now ([ADR 0001](adr/0001-delete-the-sandbox-studio.md)).
- **Answer mode** (Strict, Open) is set per turn. Each Store has a default per Channel, and Playground and Simulate may override it.
- **Learning mode** (Off, Guided, Free; was "Train Mode" / "Training Mode") is set per Store.
- The POS owns the Business type ([ADR 0003](adr/0003-pos-owns-business-type.md)). Studio re-reads it on every sign-in, warns on a Template mismatch, and lets the Owner decide whether to re-seed. Re-seeding archives what the Store learned on its own and offers it back as Proposals.
- Only Operators save Templates.
- Proposals, Held replies, Regression gating and the Trainer grant follow §7.4 and §7.5.
