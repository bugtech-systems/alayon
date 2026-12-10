# Alayon Studio frontend: pages, navigation and UI components

Scope: the Next.js app in `web/studio` as it is in the current working tree on branch `dev`, including uncommitted changes. All paths are relative to the repo root `C:/Users/bugte/systems/alayon-pos-ai`. Citations use `file:line`. In the working tree the Scenarios page has been deleted (uncommitted) and replaced by Review › Simulate.

---

## Q1. What routes/pages exist, what is each for, and what sub-tabs/panels does each have?

### Takeaway
There are 11 route files: `/login`, `/` (redirect only), the API proxy `/api/[...path]`, and 8 screens in the `(studio)` group: chat, playground, memory, intents, review, reports, models, settings. Review now has five tabs: Proposals, Held replies, Suggestions, Rated replies and Simulate. The `/scenarios` route and its components are deleted in the working tree.

### Cited Findings

**App shell and non-screen routes**
- Root layout: title "Alayon AI Studio", dark color scheme (`themeColor #081420`), and everything is wrapped in `<Providers>` — [web/studio/src/app/layout.tsx:5-19](web/studio/src/app/layout.tsx)
- `Providers` = a TanStack `QueryClient` (staleTime 30 s, no refetch on window focus, no retry on 4xx `ApiError`, at most 2 retries otherwise) wrapping `AuthProvider` — [web/studio/src/app/providers.tsx:7-22](web/studio/src/app/providers.tsx)
- `(studio)/layout.tsx` wraps every screen in `<AuthGate><Shell>` — [web/studio/src/app/(studio)/layout.tsx:4-9](web/studio/src/app/(studio)/layout.tsx)
- `/` (`(studio)/page.tsx`) renders nothing. It calls `router.replace(homeFor(role))`, which sends roles with `chat.playground` to `/playground` and everyone else to `/chat` — [web/studio/src/app/(studio)/page.tsx:8-13](web/studio/src/app/(studio)/page.tsx); [web/studio/src/lib/auth/roles.ts:50-52](web/studio/src/lib/auth/roles.ts)
- `/login`: sign in with an Alayon POS account.
  - A Password/PIN radio toggle, a "POS email" field and a password or PIN field. The PIN must be 4–8 digits.
  - Error messages are mapped by status: 401 wrong credentials, 502/503 POS or API unreachable, 404 POS sign-in not configured, 429 too many attempts.
  - Honors `?next=` (relative paths only); otherwise goes to `homeFor(role)`.
  - Footer: "Owners and admins train the agent. Cashiers and dispatchers test it…"
  - [web/studio/src/app/login/page.tsx:16-121](web/studio/src/app/login/page.tsx)
- `/api/[...path]` is a server proxy. It forwards GET/POST/PUT/PATCH/DELETE to `${API_URL || http://localhost:3200}/api/...` and drops hop-by-hop headers. `maxDuration` is 600 s because agent turns can take minutes. An unreachable upstream returns 502 `{error:'the AI API is not reachable'}` — [web/studio/src/app/api/[...path]/route.ts:5-48](web/studio/src/app/api/[...path]/route.ts)
- `next.config.ts`: `output: 'standalone'`, `reactStrictMode`, `experimental.cpus: 1` — [web/studio/next.config.ts](web/studio/next.config.ts)

**/chat — plain customer-style chat (`chat.view`)** — [web/studio/src/app/(studio)/chat/page.tsx](web/studio/src/app/(studio)/chat/page.tsx)
- Purpose (from the code comment): "a plain chat with this store's agent, for staff testing and customers. The only feedback is thumbs up or down" (lines 2-3).
- Toolbar:
  - "Chatting with <store>'s agent".
  - For POS staff only: a "Test as customer phone" input, locked once a session exists.
  - "New conversation" and a "Session details" toggle.
  - (lines 126-141)
- Session details panel: session id, intent and scope, "Waiting for", and collapsible JSON for conversation context (slots and context) and the customer (lines 142-155).
- Messages use `Bubble`. Each agent reply has RateButtons (thumbs up/down, plus "Regenerate" on the latest reply only) (lines 167-178, 220-254).
- FollowUpCard under the latest reply:
  - When awaiting confirmation: "Yes, go ahead" / "No, cancel", which send "Oo, tuloy po" / "Hindi na po".
  - When awaiting slot or answer: a small form with one input per requested slot, sent as `name: value` lines (lines 20-23, 194-218).
- States:
  - Loading: `Loading rows=2`.
  - Error: `LoadError` with retry.
  - Empty: "Say hello to the agent".
  - Pending reply: `Typing` with a Stop button that aborts the request.
  - Inline errors, e.g. "Stopped waiting…" and "Your rating was not saved" (lines 72-73, 113, 159-182).
- The session id is kept in localStorage per screen and tenant (`useChatSession('chat', tenant)`) — [web/studio/src/lib/useChatSession.ts:7-14](web/studio/src/lib/useChatSession.ts)

**/playground — training/test bench (`chat.playground`)** — [web/studio/src/app/(studio)/playground/page.tsx](web/studio/src/app/(studio)/playground/page.tsx)
- Layout has three columns at xl: Run setup | Conversation | Turn details inspector. Below `lg` the inspector becomes a drawer (lines 244-378).
- Run setup (`RunSetup`) — [web/studio/src/components/playground/RunSetup.tsx:23-110](web/studio/src/components/playground/RunSetup.tsx):
  - CustomerPicker searches POS customers and is locked once a session exists.
  - Session id display, "New session", and "Reset state" (clears intents, slots and pending confirmation).
- AI mode, skip tools, temperature and the per-role model pickers are no longer in the Playground column. They are read from per-browser "Playground defaults" (`readPlaygroundOptions(tenant)`) that are edited on Settings (lines 168-173) — [web/studio/src/lib/playgroundOptions.ts:3-15](web/studio/src/lib/playgroundOptions.ts)
- AI modes:
  - Strict: train_mode off, strict_grounding, temperature 0.
  - Open: train_mode off, observe_learning false.
  - Training: train_mode free, temperature 0.7.
  - [web/studio/src/lib/api/turns.ts:54-58](web/studio/src/lib/api/turns.ts)
- Each reply bubble shows a footer with intent, confidence, duration, mode and a "held for review" badge. Clicking the bubble selects that turn for the inspector (lines 273-288).
- Under each reply:
  - `FeedbackBar`: Good, Bad, Annotate (right intent, better reply, note), "Save as example" if the user has `memory.edit`, a "Sent to Review" link, and a "What the agent learned" panel showing weight changes — [web/studio/src/components/playground/FeedbackBar.tsx:18-176](web/studio/src/components/playground/FeedbackBar.tsx)
  - `Alternatives` (trainers and up): "Show alternatives" writes 2 more replies. "Pick this one" is disabled for flagged alternatives (`claims_write`, `staff_only_offer`, `unverified`, …) — [web/studio/src/components/playground/Alternatives.tsx:15-75](web/studio/src/components/playground/Alternatives.tsx)
- Chat cards under the latest turn (lines 309-320):
  - `ChoiceCard` "Which did you mean?": top 3 candidates when the turn is ambiguous or below the threshold (default 0.55). Picking one re-runs the turn — [cards/ChoiceCard.tsx](web/studio/src/components/playground/cards/ChoiceCard.tsx)
  - `SlotCard`: a form built from the intent's slot_schema (choices, boolean Yes/No, number min/max, regex, example) — [cards/SlotCard.tsx](web/studio/src/components/playground/cards/SlotCard.tsx)
  - `ConfirmCard`: shows the pending POS write and its args, with Confirm, Change details (focuses the composer) and Cancel — [cards/ConfirmCard.tsx](web/studio/src/components/playground/cards/ConfirmCard.tsx)
  - `NextStepsCard`: a checklist plus a one-tap follow-up using the next intent's first approved phrasing — [cards/NextStepsCard.tsx](web/studio/src/components/playground/cards/NextStepsCard.tsx)
- Inspector tabs: Pipeline | Flow | Logs | Session context (lines 353-377).
  - **Pipeline** (`PipelinePanel`):
    - Intent, confidence and routed-by badges.
    - Intent candidates as score bars with a threshold line and "Use this intent" (re-run). Re-run is allowed only on the latest turn and never on a turn that wrote to the POS (lines 154-155).
    - Loop stages; tool calls (read/write, ok/failed, args); guards and unverified numbers; memory retrieved (procedure, facts, examples, phrasings, price check); models.
    - [web/studio/src/components/playground/PipelinePanel.tsx:19-223](web/studio/src/components/playground/PipelinePanel.tsx)
  - **Flow** (`TurnFlow`): an SVG flowchart of the loop. Steps: customer message → Understand → Plan → Details missing? → Write needs a yes? → Process → Review → Respond → Next. The taken path is drawn solid; skipped branches are faded — [web/studio/src/components/playground/TurnFlow.tsx:27-126](web/studio/src/components/playground/TurnFlow.tsx)
  - **Logs** (`LogsPanel`): a filter box, collapsible JSON entries (meta.loop, timings, tool runs, session, analysis, trace stages), copy-to-clipboard and a JSON download — [web/studio/src/components/playground/LogsPanel.tsx:11-70](web/studio/src/components/playground/LogsPanel.tsx)
  - **Session context** (`SessionPanel`):
    - Intent chain (prev → current → next), with scope, awaiting, turns, confidence, train mode and language.
    - Pending confirmation, with "Clear it".
    - A slots editor (edit, remove and add slots, only with `session.edit`).
    - The POS customer snapshot.
    - [web/studio/src/components/playground/SessionPanel.tsx:15-130](web/studio/src/components/playground/SessionPanel.tsx)
- States:
  - History loading skeleton.
  - Empty "Start a test conversation".
  - Inspector empty "No turn selected".
  - Error and notice lines; the notice says "Ran again as X. The pick is waiting in Review." (lines 263-266, 326-327, 366-367, 208).
  - The composer offers quick replies (Yes/No) when awaiting confirmation without a pending action (lines 331-332).

**/memory — the agent's knowledge (`memory.edit`)** — [web/studio/src/app/(studio)/memory/page.tsx](web/studio/src/app/(studio)/memory/page.tsx)
- Four kinds: Procedures ("Steps and POS tools for an intent"), Knowledge ("Verified facts and policies"), Examples ("Replies to copy for tone and template"), Phrasings ("How customers say each intent") (lines 24-28).
- Header text: "Prices, balances and stock are never stored here: the agent reads them live from the POS" (lines 48-49).
- Below the header: summary cards per kind (count and needs-review) that double as tab buttons, a `RetrievalPreview` card, and then Tabs (lines 37-73).
- `RetrievalPreview`: enter a "Sample prompt" and click "Search memory". It calls `POST /rag/search {user_text, k: 8}` — [web/studio/src/components/memory/RetrievalPreview.tsx:19-39](web/studio/src/components/memory/RetrievalPreview.tsx)
- Shared Toolbar: intent filter, text search, "Import / export" (BulkSheet: download JSON, paste or load a JSON array, import with a "partial" option), and an Add button — [web/studio/src/components/memory/shared.tsx:75-184](web/studio/src/components/memory/shared.tsx)
- `RowActions` on records: on/off toggle, and delete with a confirm step ("Delete" / "Keep") — [web/studio/src/components/memory/RowActions.tsx:10-37](web/studio/src/components/memory/RowActions.tsx)
- Usage line per record: "Replies in the last 90 days that used this, and how they were rated" — [shared.tsx:31-35](web/studio/src/components/memory/shared.tsx)
- **ProceduresTab**: grouped per intent, with versions and status.
  - Only drafts can be edited. Other versions offer "New draft from this"; read-only users get "View".
  - "Activate" requires `review.approve`. Non-active versions can be deleted.
  - The sheet editor has: intent, goal, preconditions (chips), and up to 30 steps. Each step has instruction, POS tool, "Needs first", argument mapping (`{{slots.x}}`), on success / on failure go-to-step, and "Then hand over to" intent. Steps can be moved up/down or removed.
  - [web/studio/src/components/memory/ProceduresTab.tsx:27-267](web/studio/src/components/memory/ProceduresTab.tsx)
- **KnowledgeTab**: one fact per record, with a needs-review filter. Fields: Subject, Fact (no prices, balances or stock), Source (POS, Store policy, by hand), Scope, applicable Intents (chips), Valid from/until and Verified by — [web/studio/src/components/memory/KnowledgeTab.tsx:23-149](web/studio/src/components/memory/KnowledgeTab.tsx)
- **ExamplesTab**: fields are Intent, Stage, Language (taglish/tagalog/english/any), Customer says, Reply, an optional Template with placeholder validation (`{{slots.*}}`, `{{tool.*}}`, `{{customer.*}}`), Tone chips (max 8) and Quality — [web/studio/src/components/memory/ExamplesTab.tsx:30-157](web/studio/src/components/memory/ExamplesTab.tsx); [web/studio/src/lib/api/memory.ts:183-199](web/studio/src/lib/api/memory.ts)
- **PhrasingsTab**: grouped per intent, with an "after <prev_intent>" badge. An inline add form takes intent, text (max 400 characters) and language — [web/studio/src/components/memory/PhrasingsTab.tsx:17-85](web/studio/src/components/memory/PhrasingsTab.tsx)
- Each tab has Loading, LoadError and an Empty state with guidance text, e.g. "No facts yet… Prices and balances come from the POS" (KnowledgeTab:44-48).

**/intents — intent catalog and editor (`intents.edit`)** — [web/studio/src/app/(studio)/intents/page.tsx](web/studio/src/app/(studio)/intents/page.tsx)
- Left side: a search box ("Search name, scope, tool"), a List / Flow map toggle and "New" (if the user can edit).
- The list is grouped by scope. Each row shows a tool badge (yellow for write tools), slot count and version; inactive intents are struck through (lines 60-110).
- Flow map (`FlowMap`): an SVG layered by BFS over `next_intents` links. Write intents are marked and inactive ones are dashed. Selecting a node highlights its incoming and outgoing links — [web/studio/src/components/intents/FlowMap.tsx:2-119](web/studio/src/components/intents/FlowMap.tsx)
- Right side: `IntentForm`. With nothing selected it shows the Empty state "Pick an intent" (lines 118-134).
- `IntentForm` tabs: Basics | Slots (n) | Tools | Replies | Flow | Examples (n) | Versions (existing intents only) — [web/studio/src/components/intents/IntentForm.tsx:36, 235-242](web/studio/src/components/intents/IntentForm.tsx)
  - The "Check" button runs the API intent checks. Errors and notes appear as per-tab badges, and model-drafted tabs are marked with ✦ (lines 168-214, 228).
  - Save / Create / a custom seed label (e.g. "Approve intent" when opened from Review). Saving creates a new version (lines 2-4, 229).
  - Basics: Name (snake_case, fixed after creation), Title, "When it applies", Scope (datalist), Priority 0–100, Confidence threshold, Reply temperature, Reply model, Conversation style (Guided/Open) and an active flag (lines 248-289).
  - Tools: Main POS tool; argument → slot mapping, where `contact_number`/`customer_id` are filled automatically; "Other tools the agent may call here"; confirmation required (forced on for write tools); confirmation question template (lines 297-338).
  - Replies: reply instructions, reply template, fallback message, exit prompt (lines 346-355).
  - Flow: next intents, "Becomes this intent when complete", "If unsure, hand over to", terminal flag (lines 363-384).
  - Examples: a textarea with one example per line (line 391).
  - Delete button (lines 400-403).
  - Versions: a list with "Restore", which asks for confirmation with `window.confirm` (lines 429-448).
- `SlotsEditor`: up to 12 slots. Each has name, type, required, label, example answer, the question the agent asks, meaning, min/max, and up/down/remove. A badge shows which tool argument the slot feeds — [web/studio/src/components/intents/SlotsEditor.tsx:12-92](web/studio/src/components/intents/SlotsEditor.tsx)

**/review — training work queue (`review.work`)** — [web/studio/src/app/(studio)/review/page.tsx](web/studio/src/app/(studio)/review/page.tsx)
- Tabs (lines 69-81), with yellow count badges driven by `/learning/summary` and pending suggestions:
  - Proposals (count = pending + ready + eval_failed)
  - Held replies (drafts.pending)
  - Suggestions (pending picks)
  - Rated replies
  - Simulate
- Deep links: `?tab=` opens a tab, and `?session=` preselects a conversation in Simulate (lines 51-56, 80).
- **Proposals** (lines 122-331):
  - Status filter: Open, Ready (clustered), Failed the eval gate, Approved, Rejected, All. "Group similar" clusters messages.
  - The list shows utterance, status, suggested name, cluster size and customer count, and a "drafted" badge.
  - Detail view: confidence, eval gate results (new-intent accuracy, regression accuracy, misrouted messages) and the messages in the group.
  - "Draft intent" / "Draft again" (up to a minute) and "Open draft".
  - "Reject with a note" (owners and managers).
  - The DraftSheet reuses `IntentForm`, seeded from the draft, with the submit label "Approve intent". It also shows the suggested procedure and knowledge needed.
  - Empty state: "Nothing to review".
- **Held replies** (lines 337-372): Guided Train Mode drafts. The reply text is editable; the button reads "Send reply" or "Send corrected reply", plus "Discard". Empty state: "No held replies".
- **Rated replies** (lines 381-449):
  - Filter: Thumbs down, Corrections, Thumbs up, All.
  - Each row: intent, "should be X", channel, author, customer text, agent reply, better reply, note.
  - "Save as example" (needs `memory.edit`) with intent and language pickers. The language is guessed from Tagalog word heuristics (lines 452-457).
- **Suggestions** (`SuggestionsTab`):
  - Status filter. Grouped as Intent picks, Preferred replies, Corrected replies, each with an "On approval:" effect explanation.
  - Per-row Approve/Reject; checkbox bulk approve/reject with "Select all" per group (approvers only).
  - The `LearnedDiff` "What the agent learned" panel shows new memory, quality before → after, example weight before → after, and the original reply's rating.
  - [web/studio/src/components/review/SuggestionsTab.tsx:17-185](web/studio/src/components/review/SuggestionsTab.tsx)
- **Simulate** (`SimulateTab`, new and untracked) — [web/studio/src/components/review/SimulateTab.tsx](web/studio/src/components/review/SimulateTab.tsx):
  - Source radio: "Replay a conversation" (a select of recent sessions with turns > 0 that are not tagged `simulation`) or "Type messages" (a textarea with one message per line; `message => intent` sets an expected intent; prefilled with two Taglish samples) (lines 31-95).
  - "Modes to compare": checkboxes for Strict, Open and Training (default Strict and Open), then "Run simulation". The button is disabled without `review.work` or while a run is in progress (lines 97-112).
  - A "Recent" run list with status badges: Running, All matched, Changes found, Error (lines 26-27, 116-126).
  - RunView: per-mode summary (matched/checked intents, turns, asked, fallbacks, median time) and a progress line "x of y replays finished…" (lines 136-174).
  - ReplayTable: one row per customer message (with "before: <intent>") and one column per mode. Each cell shows intent, "changed", stage badge, time and reply. The footer has "Ended" reasons and an "open in Reports" link to `/reports?session=` (lines 176-231).
  - Runs and the run detail poll every 3 s while running (lines 38-46).
  - Empty state: "No simulations yet".
  - The header text says nothing is written to the POS and a run stops at the confirmation question (lines 61-65).

**/reports — live agent analytics (`reports.view`)** — [web/studio/src/app/(studio)/reports/page.tsx](web/studio/src/app/(studio)/reports/page.tsx)
- A single view. The Simulation tab is gone: "Simulations moved to Review › Simulate; old ?tab= links land here on the live report" (line 91).
- Filters:
  - Range: 24 h / 7 d / 30 d.
  - Mode: All, Strict, Open, Training, "Guided SMS".
  - Intent (options come from the overview summary).
  - Session filter from `?session=`, with "Clear session filter" and "Replay in Review › Simulate" for non-simulation sessions (lines 153-170).
- Sections:
  - Stats: Turns, Sessions, Fallback rate (marked bad above 20%), Confirmations approved/asked.
  - Conversations (`IntentLanes`): one lane per session and one block per turn, coloured by outcome (answered, asked, fell back). Clicking a block selects that turn; clicking a session filters to it.
  - Selected turn: "Turn input and output", which reuses the Playground's `TurnFlow` (as FlowChart) and `PipelinePanel`.
  - "Modes compared" (only when no mode filter is set).
  - "Turns over time" (ActivityColumns).
  - "Intent patterns" (TransitionHeatmap).
  - "Intents handled" (HBars).
  - "Where the time goes" (median per stage).
  - "Feedback" (Good / Bad / Corrected).
  - "All matching turns", paginated 25 at a time with Previous/Next and a "Session" button per row.
  - (lines 174-226)
- States: Loading, LoadError with retry, Empty "No turns in this range" (lines 171-173).
- Charts are hand-built SVG components, not recharts: [web/studio/src/components/reports/charts.tsx:2-3, 32-177](web/studio/src/components/reports/charts.tsx); [web/studio/src/components/reports/IntentLanes.tsx:2-4](web/studio/src/components/reports/IntentLanes.tsx)

**/models — "Models and tools" (`system.manage`)** — [web/studio/src/app/(studio)/models/page.tsx](web/studio/src/app/(studio)/models/page.tsx)
- Tabs: Models (with a count badge) | Tools | Tool log (lines 345-360).
- Models tab:
  - **ModelList**: badges for default, chat/embeddings, installed or "not in Ollama", inactive. An Active switch, "Edit" and "New model". An Ollama error banner appears when Ollama does not answer.
  - **ModelSheet**: Name (read-only after creation), Base model (an installed Ollama tag), Description, System instruction, Temperature 0–2, Context length, Top P.
  - **ProcessModels** ("Process defaults"): default reply, intent classification, reply composition, fallback and embeddings model selects. Each saves immediately.
  - **TestChat** ("Test a model"): talks to the model directly, without intents, memory or tools.
  - **InstallModel** ("Install from Ollama"), which also lists the installed tags.
  - (lines 30-264)
- Tools tab: `CustomTools` (editors only) plus "All tools" (read/write badge, which intents use each tool, arguments with required ones starred) (lines 267-304).
- `CustomTools`: Tool name (saved with a prefix), Connector (from server-configured HTTP/MCP/SQL connectors), Description for the agent. Edit, and delete with a confirm step — [web/studio/src/components/settings/CustomTools.tsx:2-112](web/studio/src/components/settings/CustomTools.tsx)
- Tool log tab: a table with When / Tool / Phase / Channel / Result / Time. It auto-refreshes every 15 s (lines 306-334).

**/settings — agent settings (`chat.playground` to view; `system.manage` to edit)** — [web/studio/src/app/(studio)/settings/page.tsx](web/studio/src/app/(studio)/settings/page.tsx)
- Left column:
  - "Agent" card: switches for "Agent on" and "Reply automatically"; a Train Mode radio (Off, Guided, Free, each with help text); a link to Models and tools.
  - `AiServerCard`: AI API URL, "Test connection", Save, "Use server default" — [web/studio/src/components/settings/AiServerCard.tsx:2-68](web/studio/src/components/settings/AiServerCard.tsx)
  - `StoresCard`, editors only: "Copy training" (intents and/or approved examples from one store to another) and "Business template" (save or replace the open store as the template for its business type) — [web/studio/src/components/settings/StoresCard.tsx:2-95](web/studio/src/components/settings/StoresCard.tsx)
  - (lines 46-73)
- Right column:
  - "How the agent replies" (`AgentSettingsForm`): reply style with presets, creativity slider 0–1.5, longest reply, confidence needed to act, ambiguity gap, trained examples per reply, "When it cannot help" text, hand-off to staff. Save and "Undo changes" — [web/studio/src/components/settings/AgentSettingsForm.tsx:47-152](web/studio/src/components/settings/AgentSettingsForm.tsx)
  - "My Playground defaults" (`PlaygroundSettings` → `RunOptions`): AI mode, Skip tools, Temperature, and Classify/Compose model pickers for owners and managers only. Saved in localStorage per store — [web/studio/src/components/settings/PlaygroundSettings.tsx:7-13](web/studio/src/components/settings/PlaygroundSettings.tsx); [RunSetup.tsx:133-183](web/studio/src/components/playground/RunSetup.tsx)

**Removed (uncommitted deletion): Scenarios**
- `git status` shows these deleted:
  - `web/studio/src/app/(studio)/scenarios/page.tsx`
  - `components/scenarios/{PersonaEditor,ScenarioEditor,SimMatrix,lines}`
  - `components/reports/{ScenarioRuns,Simulation}.tsx`
  - `lib/api/scenarios.ts`
  - API side: `api/src/routes/scenarios.js`, `evals/scenarios.js`, `scripts/scenarios.js`
  - Source: git status in the session context, and `git diff --stat` (12 studio files, 1058 deletions).
- The nav entry `{ href: '/scenarios', label: 'Scenarios', icon: Target, hint: 'Goals, personas and simulations per mode', needs: 'scenarios.run' }` and the `scenarios.run` capability were removed. `review.work` now covers "run simulations" — `git diff` of [nav.ts](web/studio/src/components/layout/nav.ts) and [roles.ts](web/studio/src/lib/auth/roles.ts)
- The design doc gives the rationale: "Scenarios (personas, goals, scenario × mode grid) are dropped… covered better by Review › Simulate", and `scenarios.run` is folded into `review.work` — [docs/studio-v2-design.md:50-65](docs/studio-v2-design.md)
- The user guide says Simulate "replaces the old Scenarios page and Reports › Simulation" — [docs/studio.md:13](docs/studio.md)

### Inferences
- The `(studio)` route group has 8 screens. Settings has no dedicated nav capability: viewing needs `chat.playground` and editing needs `system.manage`, so cashiers ("Staff") can open Settings read-only, mainly to set their Playground defaults.
- The Playground no longer has a "Customize agent" button. Both the Settings page comment and docs/studio.md still say "the Playground's Customize agent opens the same form" ([settings/page.tsx:3, 77](web/studio/src/app/(studio)/settings/page.tsx); [docs/studio.md:10](docs/studio.md)). A grep found `AgentSettingsForm` used only on Settings. The docs and comments look stale.
- docs/studio.md says the Playground has the mode, customer, skip tools, temperature and model controls. In code, only the customer and session controls remain in the Playground column; the rest moved to Settings › My Playground defaults.

### Gaps
- I did not read every line of `IntentForm`, `ProceduresTab`, `ExamplesTab` and `AgentSettingsForm`. Field lists come from the label/hint lines extracted by grep, so minor fields or validation rules may be missing.
- No `loading.tsx`, `error.tsx` or `not-found.tsx` route files exist (the Glob found none). Loading and error handling is done per component.

---

## Q2. Which components make up each page, and what interactions do they support?

### Takeaway
Pages are built from a small set of in-house UI primitives under `components/ui`: Button, Badge, Card, Tabs, Sheet, Field, Input, Select, Switch, ChipInput, Empty, State (Loading/LoadError/FormStatus) and Stat. Feature folders on top of them are chat, playground (+cards), memory, intents, review, reports, settings and layout. Editors open in a right-side `Sheet`. Destructive actions use a two-step inline confirm, except intent version restore, which uses `window.confirm`.

### Cited Findings
- UI primitives (files under `components/ui`): Badge, Button, Card, ChipInput, Empty, Field, Input, Select, Sheet, Stat, State, Switch, Tabs — Glob of [web/studio/src/components/ui/](web/studio/src/components/ui)
- `Tabs` is accessible: arrow keys move between tabs, and each panel is labelled by its tab. Tabs can carry a `badge` — [web/studio/src/components/ui/Tabs.tsx:5-12](web/studio/src/components/ui/Tabs.tsx)
- `Sheet` is a side dialog: focus moves into it, Escape closes it, and the page behind is inert. It is full width on phones and a right panel from `md` up — [web/studio/src/components/ui/Sheet.tsx:2-3](web/studio/src/components/ui/Sheet.tsx)
- `Page` / `PageHeader` set the max-width container, title, description and actions slot. A `fill` variant is used for split panes — [web/studio/src/components/layout/Page.tsx:4-49](web/studio/src/components/layout/Page.tsx)
- Chat components: `Bubble` (direction, text, time, footer, selectable), `Composer` (send, disabled, placeholder, quickReplies), `Typing` (elapsed time and Stop) — used in [chat/page.tsx:11-13](web/studio/src/app/(studio)/chat/page.tsx) and [playground/page.tsx:13-15, 331-332](web/studio/src/app/(studio)/playground/page.tsx)
- Pipeline view-model: `lib/pipeline.ts` `viewTurn()` turns a turn result into stages, candidates, tools, guards, hits and models. The Playground and Reports both use it — [playground/page.tsx:11, 178](web/studio/src/app/(studio)/playground/page.tsx); [reports/page.tsx:19, 60-69](web/studio/src/app/(studio)/reports/page.tsx)
- Component reuse across pages:
  - `IntentForm` is used in Intents and in the Review DraftSheet — [review/page.tsx:324-327](web/studio/src/app/(studio)/review/page.tsx)
  - `TurnFlow` and `PipelinePanel` are used in the Playground and Reports — [reports/page.tsx:17-18](web/studio/src/app/(studio)/reports/page.tsx)
  - `RunOptions` (from RunSetup) is used in Settings — [PlaygroundSettings.tsx:5](web/studio/src/components/settings/PlaygroundSettings.tsx)
  - `useAgentSettings` is used in Settings and in Models' ProcessModels — [models/page.tsx:24, 42](web/studio/src/app/(studio)/models/page.tsx)
- Two-step confirms:
  - Memory RowActions: trash icon → "Delete" / "Keep" — [RowActions.tsx:23-33](web/studio/src/components/memory/RowActions.tsx)
  - Procedure delete: → "Confirm delete" — [ProceduresTab.tsx:103-109](web/studio/src/components/memory/ProceduresTab.tsx)
  - Custom tool delete — [CustomTools.tsx:81-85](web/studio/src/components/settings/CustomTools.tsx)
  - Intent version restore uses `window.confirm` — [IntentForm.tsx:446](web/studio/src/components/intents/IntentForm.tsx)
- Pickers and filters by page:
  - Playground: customer search listbox — [RunSetup.tsx:52-110](web/studio/src/components/playground/RunSetup.tsx)
  - Memory: intent filter and text search — [shared.tsx:75-101](web/studio/src/components/memory/shared.tsx)
  - Intents: search — [intents/page.tsx:64](web/studio/src/app/(studio)/intents/page.tsx)
  - Review: proposal status, rating and suggestion status filters
  - Reports: range, mode, intent and session filters
  - Logs: text filter — [LogsPanel.tsx:50-51](web/studio/src/components/playground/LogsPanel.tsx)
- `ChipInput` (with suggestions and a max) is used for tone, intents, preconditions, "needs first", other tools and next intents — e.g. [ExamplesTab.tsx:151](web/studio/src/components/memory/ExamplesTab.tsx), [IntentForm.tsx:330, 364](web/studio/src/components/intents/IntentForm.tsx)
- Shell interactions:
  - Sidebar collapse (stored in localStorage `alayon.studio.sidebar-collapsed`).
  - Mobile drawer that closes on navigation.
  - Store switcher.
  - Sign out.
  - The top bar shows the active nav label and hint, the store name and a tenant-id badge.
  - [web/studio/src/components/layout/Shell.tsx:17-121](web/studio/src/components/layout/Shell.tsx)
- `StoreSwitcher`:
  - A select of the user's POS stores. Rider stores are excluded, inactive ones are hidden unless current, and labels are disambiguated by business type ("(inactive in POS)", "(no agent yet)").
  - Switching calls `/auth/switch`, then `qc.clear()` "nothing cached for one store may show in another", then routes to home.
  - [web/studio/src/components/layout/StoreSwitcher.tsx:17-99](web/studio/src/components/layout/StoreSwitcher.tsx)

### Inferences
- The design leans on one editor per entity type, reused in place: drafting from Review opens the same IntentForm as the Intents screen. This matches design principle 7.3 "Customize … opens in the same editor as the thing it creates" in [docs/studio-v2-design.md:269-273](docs/studio-v2-design.md).

### Gaps
- I did not read the internals of `Composer`, `Bubble`, `Typing`, `ChipInput` and `Field`. Their props come from call sites only.

---

## Q3. Which API endpoints does each page call (lib/api functions → HTTP paths)?

### Takeaway
All calls go through `api()` in `lib/api/client.ts`. It fetches `/api<path>` (proxied to the AI API), adds `Bearer <token>`, signs the user out on 401 and throws `ApiError(status, message)`. Endpoint groups are wrapped in objects (`chatView`, `playground`, `suggestions`, `memory`, `catalog`, `intentsApi`, `settingsApi`, `aiEndpointApi`, `modelsApi`, `storesApi`, `simulateApi`). Several pages also call `api()` inline: Review proposals, held and rated replies; Reports; model create/edit and Ollama pull; custom tools; RAG search; feedback lookup.

### Cited Findings
- Client: `fetch('/api'+path)` with `authorization: Bearer`, JSON body, optional zod schema parse. On 401 with a token it calls `onUnauthorized()` (sign out) — [web/studio/src/lib/api/client.ts:25-49](web/studio/src/lib/api/client.ts)

**Auth (AuthProvider)** — [web/studio/src/lib/auth/AuthProvider.tsx:64-88](web/studio/src/lib/auth/AuthProvider.tsx)
- signIn → `POST /auth/pos-login` `{email, password|pin, store_id?}`, unauthenticated.
- switchStore → `POST /auth/switch` `{pos_store_id}|{tenant_id}`
- refreshStores → `GET /auth/stores`

**Chat** (`chatView`, [turns.ts:29-46](web/studio/src/lib/api/turns.ts))
- turn → `POST /chat-view/turn` `{message, session_id, contact_number}`
- messages → `GET /chat-view/session/:id/messages`
- details → `GET /chat-view/session/:id/details`
- rate → `POST /chat-view/messages/:id/rate` `{rating}`
- regenerate → `POST /chat-view/messages/:id/regenerate`

**Playground** (`playground`, [turns.ts:205-230](web/studio/src/lib/api/turns.ts))
- turn → `POST /playground/turn` (`return_trace: true`, `overrides`)
- customers → `GET /playground/customers?limit=50&q=`
- intents → `GET /playground/intents`
- models → `GET /playground/models`
- context → `GET /playground/session/:id/context`
- patchSession → `PATCH /playground/session/:id`
- reset → `POST /sessions/:id/reset`
- feedback → `POST /messages/:id/feedback`
- rerun → `POST /playground/turns/:id/rerun`
- alternatives → `POST /playground/turns/:id/alternatives` `{count}`
- pick → `POST /playground/turns/:id/pick` `{alternative_id}`
- sessionSuggestions → `GET /playground/session/:id/suggestions`
- promote → `POST /messages/:id/promote` (`kind: 'promoted'`)
- Inline: FeedbackBar loads the existing annotation with `GET /messages/:id/feedback` — [FeedbackBar.tsx:42-47](web/studio/src/components/playground/FeedbackBar.tsx)
- NextStepsCard calls `memory.phrasings({intent, active:true})` — [cards/NextStepsCard.tsx:15-20](web/studio/src/components/playground/cards/NextStepsCard.tsx)

**Review**
- `suggestions` ([turns.ts:233-242](web/studio/src/lib/api/turns.ts)):
  - list → `GET /learning/suggestions?status=&kind=`
  - approve → `POST /learning/suggestions/:id/approve`
  - reject → `POST /learning/suggestions/:id/reject` `{note}`
  - bulk → `POST /learning/suggestions/bulk` `{ids, action}`
- Inline in review/page.tsx:
  - `GET /learning/summary` (line 60)
  - `GET /learning/proposals[?status=]` (129)
  - `GET /learning/proposals/:id` (133)
  - `POST /learning/proposals/cluster` (142)
  - `POST /learning/proposals/:id/draft` (205)
  - `POST /learning/proposals/:id/reject` `{note}` (209)
  - `POST /learning/proposals/:id/approve` `{...form, procedure_steps, knowledge_needed}` (304)
  - `GET /learning/drafts?status=pending` (338)
  - `POST /learning/drafts/:id/send` `{reply}` (350)
  - `POST /learning/drafts/:id/discard` (351)
  - `GET /learning/feedback?rating=&limit=200` (383)
  - Also `memory.saveExample` for Rated replies (411)
  - Source: [review/page.tsx](web/studio/src/app/(studio)/review/page.tsx)
- DraftSheet also loads `intentsApi.list`, `intentsApi.tools` and `playground.models` (lines 294-296).
- `simulateApi` (new) — [web/studio/src/lib/api/simulate.ts:31-39](web/studio/src/lib/api/simulate.ts):
  - start → `POST /review/simulate` `{session_id? | messages?, modes, label?}` → `{run_id, runs}`
  - runs → `GET /review/simulations?limit=10`
  - run → `GET /review/simulations/:id`
  - sessions → `GET /sessions?limit=40`, filtered client-side to drop the `simulation` tag and keep turn_count > 0
  - The backend counterpart is the untracked `api/src/routes/simulate.js` (git status).

**Memory** (`memory`, [memory.ts:114-149](web/studio/src/lib/api/memory.ts))
- summary → `GET /memory/summary`
- usage → `GET /memory/usage?ids=` (max 200)
- procedures → `GET /memory/procedures?…`; saveProcedure → `POST /memory/procedures` or `PUT /memory/procedures/:id`; activateProcedure → `POST …/:id/activate`; deleteProcedure → `DELETE …/:id`
- knowledge, examples, phrasings → `GET /memory/{knowledge|examples|phrasings}?…`
- saveKnowledge / saveExample / savePhrasing → `POST /memory/<type>` or `PUT /memory/<type>/:id`
- setActive → `PATCH /memory/:type/:id {is_active}`
- remove → `DELETE /memory/:type/:id`
- exportAll → `GET /memory/:type/export`
- import → `POST /memory/:type/import {records, partial}`
- `catalog.tools` → `GET /tools` ([memory.ts:162-163](web/studio/src/lib/api/memory.ts))
- RetrievalPreview: `POST /rag/search {user_text, k:8}` ([RetrievalPreview.tsx:22-25](web/studio/src/components/memory/RetrievalPreview.tsx))

**Intents** (`intentsApi`, [studio.ts:103-114](web/studio/src/lib/api/studio.ts))
- list → `GET /intents?limit=1000`
- create → `POST /intents`
- update → `PATCH /intents/:id`
- remove → `DELETE /intents/:id`
- check → `POST /intents/check {…, editing}`
- versions → `GET /learning/intents/:name/versions`
- restore → `POST /learning/intents/:name/versions/:vid/restore`
- tools → `GET /tools`

**Settings** — [studio.ts:140-206](web/studio/src/lib/api/studio.ts)
- `settingsApi.get` → `GET /settings`; `patch` → `PATCH /settings`; `trainMode` → `PUT /learning/train-mode {train_mode}`
- `aiEndpointApi`: `GET /settings/ai-endpoint`, `PUT /settings/ai-endpoint {url}`, `POST /settings/ai-endpoint/test {url}`
- `storesApi`: `GET /stores/overview`, `POST /stores/copy`, `GET /stores/templates`, `POST /stores/templates {from_tenant, replace}`

**Models and tools**
- `modelsApi` ([studio.ts:179-187](web/studio/src/lib/api/studio.ts)): list → `GET /models/detailed`; update → `PATCH /models/:id`; testChat → `POST /models/test-chat {model, system, messages}`; toolAudit → `GET /tools/audit/recent?limit=100`
- Inline in [models/page.tsx:86, 130-131](web/studio/src/app/(studio)/models/page.tsx): `POST /models/ollama/pull {name}` (may return NDJSON, of which the last line is parsed), `PATCH /models/:id`, `POST /models`
- ProcessModels saves with `settingsApi.patch`.
- CustomTools: `GET /custom-tools`, `PUT /custom-tools/:name {connector, description}`, `DELETE /custom-tools/:name` — [CustomTools.tsx:31-39](web/studio/src/components/settings/CustomTools.tsx)

**Reports** (inline, `endpoint = '/analytics/loop'`, [reports/page.tsx:41, 114-137](web/studio/src/app/(studio)/reports/page.tsx))
- `GET /analytics/loop/summary?days=` (overview)
- `GET /analytics/loop/summary?days&mode&intent&session_id`
- `GET /analytics/loop/turns?…&limit=25&offset=`
- `GET /analytics/loop/turns?…&limit=300` (lanes)
- Three per-mode summaries for strict, open and training.

### Inferences
- Review and Reports call many endpoints inline with ad-hoc TypeScript types rather than through `lib/api` wrappers or zod schemas. Memory is the only area that validates responses with zod (`memory.ts` uses `z.object`). Typed contracts are inconsistent across the client.

### Gaps
- I did not verify that each endpoint exists in `api/src/routes`. That belongs to the backend research scope.

---

## Q4. How is navigation ordered/grouped, and which roles can see which pages?

### Takeaway
The nav has four groups: Chat (Chat, Playground), Train (Memory, Intents, Review), Insight (Reports) and Business (Models and tools, Settings). Items are filtered by capability. There are four Studio roles. Owner and manager have every capability. Trainer is "EDITOR": everything except approve, system and model override. Cashier/"Staff" gets only chat.view and chat.playground. The API enforces the same rules; the UI only hides what a role cannot use.

### Cited Findings
- `NAV_GROUPS` order, with each item's `needs` — [web/studio/src/components/layout/nav.ts:21-50](web/studio/src/components/layout/nav.ts):
  - **Chat**:
    - `/chat` Chat (MessagesSquare), "Talk to the agent as a customer and rate replies", `chat.view`
    - `/playground` Playground (FlaskConical), "Pipeline, logs and session context", `chat.playground`
  - **Train**:
    - `/memory` Memory (BookOpenText), `memory.edit`
    - `/intents` Intents (BrainCircuit), "Intent catalog and versions", `intents.edit`
    - `/review` Review (Inbox), "Proposals, held replies, rated turns and simulations", `review.work`
  - **Insight**:
    - `/reports` Reports (ChartNoAxesCombined), "Agent loop, coverage and feedback", `reports.view`
  - **Business**:
    - `/models` "Models and tools" (Boxes), `system.manage`
    - `/settings` Settings (Settings2), "Agent and Playground settings", `chat.playground`
- `NavItem` also has an optional `phase?: number` ("Plan phase that builds the screen (shown until it ships)"). No current item sets it — [nav.ts:15-16](web/studio/src/components/layout/nav.ts)
- Capabilities and role sets — [web/studio/src/lib/auth/roles.ts:18-39](web/studio/src/lib/auth/roles.ts):
  - Capabilities: `chat.view`, `chat.playground`, `session.edit`, `models.override`, `memory.edit`, `intents.edit`, `review.work` ("Work the review queue and run simulations (not approve)"), `review.approve` ("Approve proposals, roll back, activate procedures"), `reports.view`, `system.manage` ("Models, tools, settings, Train Mode").
  - EDITOR = chat.view, chat.playground, session.edit, memory.edit, intents.edit, review.work, reports.view
  - owner = manager = EDITOR + review.approve + system.manage + models.override
  - trainer = EDITOR
  - cashier = chat.view + chat.playground
- POS role → Studio role: OWNER→owner, ADMIN→manager, CASHIER/DISPATCHER→cashier (labelled "Staff"). "Customers (signing in later) get Chat only" — [roles.ts:5-16](web/studio/src/lib/auth/roles.ts)
- Enforcement:
  - The Shell filters groups by `can(role, item.needs)` and drops empty groups — [Shell.tsx:30-33](web/studio/src/components/layout/Shell.tsx)
  - `RoleGate` shows "Your role cannot open this screen" with "Go to my start screen" on direct URL access — [AuthGate.tsx:33-49](web/studio/src/components/layout/AuthGate.tsx)
  - `AuthGate` redirects signed-out users to `/login?next=` and shows a spinner until ready — [AuthGate.tsx:12-30](web/studio/src/components/layout/AuthGate.tsx)
  - Comment: "The API enforces the same rules on every request; this only hides what a role cannot use" — [roles.ts:1-2](web/studio/src/lib/auth/roles.ts)
- In-page gating:
  - Playground: `canPickModels` = models.override; `canEditSession` = session.edit; `canPromote` = memory.edit; `canTrain` is hard-coded as owner, manager or trainer (re-run, alternatives, intent picks) — [playground/page.tsx:99-103](web/studio/src/app/(studio)/playground/page.tsx)
  - Memory: canEdit = memory.edit; canActivate = review.approve — [memory/page.tsx:34-35](web/studio/src/app/(studio)/memory/page.tsx)
  - Intents: canEdit = intents.edit; canRestore = review.approve — [intents/page.tsx:25-26](web/studio/src/app/(studio)/intents/page.tsx)
  - Review: draft and group need review.work; approve/reject proposals and suggestions need review.approve; held send needs review.work; rated save needs memory.edit; Simulate needs review.work — [review/page.tsx:76-80](web/studio/src/app/(studio)/review/page.tsx)
  - Models and Settings: editing needs system.manage — [models/page.tsx:338](web/studio/src/app/(studio)/models/page.tsx); [settings/page.tsx:26](web/studio/src/app/(studio)/settings/page.tsx)
  - StoresCard is shown only to editors (system.manage) — [settings/page.tsx:73](web/studio/src/app/(studio)/settings/page.tsx)
  - AiServerCard queries only when canEdit — [AiServerCard.tsx:18](web/studio/src/components/settings/AiServerCard.tsx)
- Resulting visible nav:
  - Owner/manager: all 8 items.
  - Trainer: everything except Models and tools.
  - Staff: Chat, Playground, Settings (read-only).
  - Derived from the nav.ts and roles.ts tables above.
- The design doc proposes a different future IA: Chat · Train · **Build** (separate Tools and Models) · Insight · Settings — [docs/studio-v2-design.md:28-48](docs/studio-v2-design.md)

### Inferences
- `canTrain` in the Playground is a hard-coded role list, not a capability. It is the same set that holds `review.work`, but changing roles.ts would not change it.
- The current IA covers only rollout phase 1 of the v2 spec ("Remove Scenarios; Review › Simulate…; nav update"). The planned Tools/Models split, unified Review inbox and Context inspector are not built — [docs/studio-v2-design.md:496-507](docs/studio-v2-design.md)

### Gaps
- The `trainer` role has no POS role mapped to it in the roles.ts comment, so I could not tell how a user becomes a trainer. That lives in the backend `routes/auth.js`, which I did not read.

---

## Q5. What state management, data-fetching and UI library patterns are used?

### Takeaway
The stack is Next 16.3.6 App Router, React 19.2.8, TanStack Query v5 for all server state, zod v4 for some response schemas, Tailwind CSS v4 with CSS-variable theme tokens, lucide-react icons and clsx. There is no global state library: auth lives in React context backed by a small localStorage store, and local UI state uses `useState`. Every page is a client component (`'use client'`). recharts is a dependency, but the Reports charts are hand-written SVG.

### Cited Findings
- Dependencies: `@tanstack/react-query ^5.104`, `clsx`, `lucide-react`, `next 16.3.6`, `react/react-dom 19.2.8`, `recharts ^3.10.1`, `zod ^4.6.5`. Dev dependencies: tailwindcss v4 with `@tailwindcss/postcss`, eslint-config-next, typescript 5. Dev server on port 3101. Node >= 20 — [web/studio/package.json](web/studio/package.json)
- Theme: `globals.css` starts with `@import "tailwindcss"` and maps CSS variables in `@theme inline` (`--color-background`, `--color-brand-500`, …). It uses a system font stack and defines custom keyframes (shimmer, fade-up, slide-in-right, …) — [web/studio/src/app/globals.css:1, 57-92, 213-250](web/studio/src/app/globals.css)
- Auth state:
  - `AuthProvider` context: `{ready, session, currentStore, signIn, switchStore, refreshStores, signOut}`.
  - The session (`token`, `user`, `stores`) is kept in localStorage key `alayon.studio.session` and dropped when the JWT `exp` has passed.
  - The provider registers a token getter and the 401 handler with the API client.
  - [AuthProvider.tsx:9-108](web/studio/src/lib/auth/AuthProvider.tsx)
- localStorage keys:
  - `alayon.studio.session`
  - `alayon.studio.sidebar-collapsed` ([Shell.tsx:17](web/studio/src/components/layout/Shell.tsx))
  - `alayon.studio.{chat|playground}.session.<tenant>` ([useChatSession.ts:8-10](web/studio/src/lib/useChatSession.ts))
  - `playground-options:<tenant>` ([playgroundOptions.ts:5, 14](web/studio/src/lib/playgroundOptions.ts))
  - All are read through `createLocalStore` / `useLocalStore` in [web/studio/src/lib/localStore.ts](web/studio/src/lib/localStore.ts)
- TanStack Query patterns:
  - Query keys are namespaced per feature and often include the tenant: `['chat-view', tenant, sessionId]`, `['pg-turns', tenant, sid]`, `['memory', …]`, `['intent-catalog']`, `['loop-reports', …]`, `['simulate', 'runs']`.
  - Optimistic or direct cache writes use `qc.setQueryData` (chat/playground turns, ratings, session patches).
  - Mutations invalidate related keys, e.g. FeedbackBar → `memory-usage`, Review → `learning-summary`.
  - Polling: Simulate every 3 s while running; Tool log every 15 s.
  - Long agent calls are cancelled with `AbortController`.
  - The cache is cleared on store switch.
  - Sources: [chat/page.tsx:33-115](web/studio/src/app/(studio)/chat/page.tsx), [playground/page.tsx:106-117, 179](web/studio/src/app/(studio)/playground/page.tsx), [SimulateTab.tsx:38-46](web/studio/src/components/review/SimulateTab.tsx), [models/page.tsx:307](web/studio/src/app/(studio)/models/page.tsx), [StoreSwitcher.tsx:48](web/studio/src/components/layout/StoreSwitcher.tsx)
- Standard states: `Loading` (skeleton rows), `LoadError what=… onRetry`, `FormStatus error/ok`, and `Empty icon title description action` are used consistently across pages — e.g. [review/page.tsx:166-168](web/studio/src/app/(studio)/review/page.tsx), [settings/page.tsx:51, 67](web/studio/src/app/(studio)/settings/page.tsx); component files [ui/State.tsx](web/studio/src/components/ui/State.tsx), [ui/Empty.tsx](web/studio/src/components/ui/Empty.tsx)
- URL state: `useSearchParams` inside `<Suspense>` for `/login?next=`, `/review?tab=&session=` and `/reports?session=` — [login/page.tsx:124-130](web/studio/src/app/login/page.tsx), [review/page.tsx:44-56](web/studio/src/app/(studio)/review/page.tsx), [reports/page.tsx:87-95](web/studio/src/app/(studio)/reports/page.tsx)
- Accessibility patterns appear throughout: `aria-pressed` toggles, `role="radiogroup"`/`radio`, `aria-live` chat regions, `role="alert"` errors, and `aria-label`s on SVG charts and flowcharts — e.g. [TurnFlow.tsx:75-76](web/studio/src/components/playground/TurnFlow.tsx), [chat/page.tsx:158](web/studio/src/app/(studio)/chat/page.tsx)
- Deployment: the browser only talks to the Next server; `/api/*` is proxied using `API_URL` read at request time. A Dockerfile is present in `web/studio` — [next.config.ts](web/studio/next.config.ts); directory listing of `web/studio`

### Inferences
- recharts looks like an unused dependency. A grep found no imports, and the Reports charts are custom SVG ([charts.tsx:2-3](web/studio/src/components/reports/charts.tsx)).
- Because there are no route-level `loading.tsx`/`error.tsx` files and everything is a client component, the first paint of each screen is the `AuthGate` spinner followed by per-component skeletons. There is no server-side data fetching.

### Gaps
- I did not read the `Composer`, `Bubble` or `ui/State.tsx` implementations, so exact skeleton or typing animations are not described.
- I did not check `eslint.config.mjs`, `tsconfig.json` or the Dockerfile in detail.
