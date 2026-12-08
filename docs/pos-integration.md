# Alayon POS integration

The AI agent reads and writes store data through the **Alayon POS REST API** (`alayon-pos`, `apps/api`), not through its own business tables. The POS stays the single source of truth for customers, prices, orders, balances, containers and inventory. All of the POS's business rules apply to anything the agent does: permissions, the totals check, Sold Out, and the drawer rules.

```
customer SMS / studio ─► AI API (:3200) ─► classify ─► tool ─► POS API (:4000/api/v1) ─► POS Postgres
                                    ▲                              │
                                    └──── compose (grounded on the tool result) ◄──┘
```

## Running locally

| Service | Where | Port | Start |
|---|---|---|---|
| POS API | `alayon-pos` (separate repo) | 4000 | `pnpm --filter api dev` (Postgres on 5433) |
| AI API | `api/` | 3200 | `docker compose up -d` |
| Studio | `web/` | 3100 | `docker compose up -d` |
| Ollama | host | 11434 | needs `qwen2.5:7b-instruct` and `nomic-embed-text` |

The AI database is `alayon_ai` in the `db` container (published on `127.0.0.1:15435`). The API container applies migrations on every start; check them with `docker compose exec api node src/scripts/migrate.js --status`.

Run the API tests, database tests included, with `docker compose --profile test run --rm api-test` (see [running.md](running.md)).

## Environment (`.env`)

| Variable | Meaning |
|---|---|
| `POS_API_URL` | e.g. `http://localhost:4000/api/v1`. Empty means POS integration is off, and the legacy local tools are used. |
| `POS_EMAIL` / `POS_PASSWORD` | POS user the agent signs in as. Use a dedicated staff account with only the permissions the agent needs; locally it is the demo owner. |
| `POS_STORE_ID` | Default POS store for the agent. |
| `POS_TENANT_STORES` | Optional `tenantId:storeId,…` map when one AI deployment serves several stores. |
| `POS_TEMPLATE_TENANT_ID` | Tenant whose agent setup a newly connected store starts from (default `DEFAULT_TENANT_ID`). |

The client (`src/pos/client.js`) keeps one signed-in session per store and renews it on 401. It caches catalog and customer reads for 30 s; any write clears that cache. `/api/health` reports `pos`, and `ok` is false when the POS is configured but unreachable.

## Tools (`src/tools/pos.js`)

Read-only tools:
- `pos.store.info`
- `water.products.list`, `product.inquiry`
- `customer.search`, `customer.profile`
- `account.summary`, `water.profile.get`
- `container.status`
- `payment.history`
- `water.orders.list`, `water.order.status`, `water.next_delivery`
- `water.order.quote`
- `water.inventory`
- `report.dashboard.summary`

Write tools. Each one needs the customer's confirmation first.

| Tool | POS call | Notes |
|---|---|---|
| `water.order.create` | `POST /sales` | A COD refill sale with `serviceOrder` REFILL/DELIVERY (or PICKUP). `source: ONLINE`: no cashier rings up a chat order, so the POS does not ask for an open drawer, the same as storefront orders. The price always comes from the POS. |
| `water.order.cancel` | `PATCH /service-orders/:id/status` | Only while the job is QUEUED. |
| `customer.create` | `POST /customers` | |
| `payment.record` | `POST /customers/:id/payments` | |

**Quote handshake.** `water.order.quote` posts the sale with zero totals. The POS refuses it with 422 and returns its own `details.expected` totals, so nothing is written. Create quotes again right before it posts, so the totals always match what the POS computes.

**Confirmation preview.** A write tool can name a read-only `preview` tool:
- `water.order.create` → `water.order.quote`
- `water.order.cancel` → `water.order.status`

While the agent waits for "yes", it runs the preview, so the question includes the real total or order reference. After "yes", the agent runs exactly the tool and arguments that were confirmed. It does not hand them back to the LLM tool loop.

**Retired tools.** With the POS on, the legacy tools that read the old local business tables are unregistered (`RETIRED_WITH_POS`): `order.create`, `customer.update`, `inventory.adjust`, `report.*`, and so on.

## Agent safeguards added

- **Grounding** (`src/ai/guards/grounding.js`). Every price, total, phone number, order reference and count in a reply must appear in the tool result, slots or knowledge. This includes single-digit counts next to a unit word ("3 galon"). Digits inside UUIDs and timestamps do not count as evidence. If a reply fails the check, a safe hand-off reply is sent instead.
- **Unbacked write claims.** A reply that says an order was placed or a payment recorded, with no successful write tool this turn, is replaced. At the confirmation step, any "has been placed/cancelled" claim becomes a plain yes/no question built from the preview.
- **Explicit order facts** (`explicitOrderSlots`). A count ("3 galon", "2 ka galon"), size (slim/round) or day (bukas/buwas/tomorrow/ngayon) stated in the message overrides stored slots. "5 gallon slim" is read as the container size, not a count.
- **After a write succeeds**, that intent's per-order slots (quantity, size, schedule) are cleared, so they don't carry into the next order. Identity and address stay.
- **Guided flows release when done.** A guided/strict flow only limits the allowed intents while a slot answer or a yes/no is pending. Otherwise the next message is an entry turn in open mode, so a new order right after a cancel is not routed to cancel again.
- **Failed writes.** If the POS refuses a write, the reply always says the request did not go through. The POS's reason, which can name staff, stays in the trace.
- **Today's date.** The composer gets today's date in Asia/Manila, so it does not call today's delivery "tomorrow".
- **Promoted example override.** On an entry turn with nothing pending, a promoted (human-approved) example scoring ≥ 0.95 decides the intent over the classifier's guess.
- **Model resolution.** A model name with no `ai_models` row is skipped, and the next configured alias is used. This stops an intent from sending an unregistered name (for example `alayon-compose-containers`) straight to Ollama.

## Data changes made in the local AI database

- `alayon-classify-*` and `alayon-compose-*` now point to `qwen2.5:7b-instruct`. The previous values are kept in `metadata.previous_model_name`. The 3B classifier misrouted Taglish turns, and running qwen and mistral together swapped models on every turn.
- 11 stale price-sheet RAG rows (₱25/₱35) are deactivated, with `metadata.deactivated_reason`.
- Intents are updated from `data/intents.json`:
  - order_start → order_create with confirmation;
  - order_status, next_delivery and order_cancel added;
  - lookup intents set to `flow_mode` open.
- 40 POS-grounded training examples were added (`data/rag-training.json`, `metadata.data_source = 'pos'`).

## Training studio

The Playground's customer picker lists **POS customers** when POS is on. Their phone is shown as the 10-digit form the agent stores as `contact_number`, so studio turns share sessions with that customer's real messages.

## Signing in with a POS account

The studio login page has a **POS account** tab: POS email with password or PIN (`POST /api/auth/pos-login`). The AI API checks the credentials against the POS, signs the POS session out again, and issues a studio token that carries the POS user id, the open store and the user's store list. No POS password is stored.

| POS role | Studio role |
|---|---|
| OWNER | owner |
| ADMIN | manager |
| CASHIER, DISPATCHER | cashier, shown as Staff: Chat and Playground, rating and feedback; no memory, intent, session or config changes |
| others (riders, …) | no studio access |

Wrong credentials give 401; an unreachable POS gives 503. Studio accounts (`/api/auth/login`) keep working as before.

## One agent per store

Each POS store has its own AI tenant (`tenants.settings.pos_store_id`, id `pos_<store slug>`), with its own intents, training, procedures, settings, conversations and reports. RLS keeps them apart.

- The **store switcher** under the logo (and `POST /api/auth/switch`) opens any store on the user's POS token.
- The first time an owner or admin opens a store without an agent, it is **provisioned**: a tenant is created and the template tenant's settings, SMS templates, intents, active training and procedures are copied into it (`src/pos/tenants.js`). Cashiers cannot provision. Login never provisions on its own: it opens a store that already has an agent.
- Store overview API (`GET /api/stores/overview`): per store, agent on/off, intents, training, 7-day turns, median latency, fallback rate and last scenario run. **Copy training** (`POST /api/stores/copy`) pushes intents (as new versions) and approved examples from the open store to another store you manage.
- The POS client refuses to call the POS for a tenant with no store (`POS_STORE_UNMAPPED`, 409), and refuses a POS session that opened a different store than asked (`POS_STORE_MISMATCH`), so a tenant never reads another store's data.

## Online (storefront) orders

Customer order lookups merge POS service jobs with storefront orders (`/online-orders`), matched by phone, so guests who ordered online can ask about or cancel them. Storefront orders can be cancelled only while `PENDING` (`PATCH /online-orders/:id/status`); service jobs only while `QUEUED`.

## Agent loop records and reports

Every agent reply stores `meta.loop` on its outbound message (`src/langchain/loopRecord.js`):

- per-stage timings;
- routing: intent, classifier intent, action, confidence, and *why* (`routed_by`: classifier, pending_decision, promoted_override, low_confidence_downgrade, flow_restricted);
- retrieval and models used;
- each tool call with ok/error, write flag and duration;
- confirmation state, guards that fired (grounding blocked, unbacked write claim, failed write, fallback model, …);
- language in and out.

The **Agent Loop** page reads these through `/api/analytics/loop/summary`, `/turns` (filters: channel, intent, stage, routed_by, guard, tool, failed tools, language mismatch, fatal, slow turns, session, text), `/turns/:id` and `/export.csv`.

## Scenario runs (real-world POS tests)

`data/scenarios/*.json` holds end-to-end conversations against the live POS: price and balance inquiries, agent-placed orders (confirm, decline, slot filling, status, cancel), storefront order status and cancel, and safety cases (discount injection, bare "yes"). Each scenario runs in a fresh session with train mode off. It checks every turn (intent, stage, tools, reply text, language, latency), then verifies the POS: order created with the right quantity and day, no order on decline, order cancelled. Afterwards it cancels anything it created.

- Studio: **Scenarios** page (owner, manager, trainer). Runs in the background; download the Markdown report.
- CLI: `npm run scenarios -- [--tenant <id>] [--ids a,b] [--category orders] [--label text]`. This writes `reports/scenarios/<run>.json` and `.md`.
- Online-order scenarios are skipped when the store has no storefront or it is closed.

Intent metadata `complete_into` (set on `order_start` → `order_create`) moves a turn straight to the order step once every slot is known and the customer has said they want to order. Confirm questions are built from the POS quote, not by the model. Replies to Filipino or Taglish messages are asked to stay in that language.
