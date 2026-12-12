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
| `POS_API_URL` | e.g. `http://localhost:4000/api/v1`. Inside the API container a `localhost` / `127.0.0.1` URL is read as `host.docker.internal` (set `POS_API_URL_NO_REWRITE=1` to keep it). Empty means POS integration is off; the default tools then answer that the store system is not connected. |
| `POS_EMAIL` / `POS_PASSWORD` | Shared POS user the agent signs in as in `POS_STORE_ID`'s business. Other businesses' stores use their own agent account (below). Locally it is the demo owner. |
| `POS_AGENT_KEY` | Optional key that encrypts the per-store agent passwords. Default: derived from `JWT_SECRET`. Changing either means each owner signs in once more to set the accounts up again. |
| `POS_AGENT_EMAIL_DOMAIN` | Email domain of the per-store agent accounts (default `agent.alayon.store`). |
| `POS_STORE_ID` | Default POS store for the agent. |
| `POS_TENANT_STORES` | Optional `tenantId:storeId,…` map when one AI deployment serves several stores. |
| `POS_DATABASE_URL` | Read-only connection to the POS database, used by SQL custom tools. |
| `POS_TEMPLATE_TENANT_ID` | Tenant whose agent setup a newly connected store starts from (default `DEFAULT_TENANT_ID`). |

The client (`src/pos/client.js`) keeps one signed-in session per store and renews it on 401. It caches catalog and customer reads for 30 s; any write clears that cache. `/api/health` reports `pos`, and `ok` is false when the POS is configured but unreachable.

## The agent's POS account in each store (`src/pos/agentAccounts.js`)

A POS user opens only stores of its own business. The shared `POS_EMAIL` account therefore cannot work in another owner's store: the POS opens a different store, and the client refuses the call with `POS_STORE_MISMATCH` rather than read the wrong store.

Each store therefore gets its own agent account:

- When an owner or admin signs in to the Studio with their POS account, the AI uses that sign-in, before signing it out, to create a staff user **Alayon AI Assistant** (`ai-<store id>@agent.alayon.store`, role ADMIN, random password) in each store they manage. A store whose account already exists has its password reset instead.
- The store being opened is set up before the sign-in returns (up to 12 s). The others finish in the background, using `POST /auth/switch-store` on the same sign-in.
- The password is kept AES-256-GCM encrypted in `pos_agent_accounts` (migration `m023`). The POS client signs in as that user for the store. Every API process reloads the table each minute.
- The `POS_STORE_ID` store keeps the shared account.
- Without signing out: **Models and tools → Servers → Alayon POS connection** (`GET/POST /api/pos/connection`) shows the live sign-in check and connects the open store with an owner's or admin's POS sign-in.
- Until a store is connected, its tools answer: "this store's AI assistant has no POS account yet. The store owner or an admin signs in to the Studio once with their POS account to connect it". The same applies after the owner deactivates or removes the account on the POS Staff page.

## Default tools (`src/tools/defaults.js`)

Every store gets the **Alayon Studio default tools**: thin wrappers over the Alayon POS API, listed with their endpoints in [pos-api-endpoints.md](pos-api-endpoints.md). Each tool declares the business types it serves (`business_types`); a store only sees the tools for its type. The type comes from the tenant setting `pos_business_type` (written when the store connects) or from the signed-in POS merchant. When the type is unknown, every default tool is offered. The Studio **Models → Tools** tab lists them with their type badges and POS endpoints.

| Tool | Business types | POS call |
|---|---|---|
| `store_information` | all | `GET /merchant/me`, `GET /payment-methods` |
| `product_informations` | all | `GET /catalog` (price tiers included) |
| `bulk_pricing` | WHOLESALE, RETAIL | `GET /catalog` |
| `laundry_price_list` | LAUNDRY | `GET /catalog` |
| `inventory_levels` | all (staff) | `GET /inventory`, `GET /water/containers` for refilling |
| `customers_lists`, `customer_profile` | all | `GET /customers` |
| `customer_account`, `customer_statement` | all | `GET /customers/:id/statement`, … |
| `order_history`, `order_status` | all | `GET /service-orders`, `GET /online-orders`, `GET /sales` |
| `order_quote` | all but LAUNDRY | `POST /sales` (quote handshake) |
| `order_cancel_check` | all | `GET /service-orders` |
| `next_delivery` | WATER_REFILLING, LPG_REFILLING, LAUNDRY | `GET /service-orders` |
| `recurring_deliveries`, `container_balance` | WATER_REFILLING, LPG_REFILLING | `GET /water/subscriptions`, `GET /water/containers` |
| `staff_lists` | all | `GET /users` (no contact details or pay) |
| `sales_summary` | all (staff) | `GET /dashboard/summary` |

Write tools. Each one needs the customer's confirmation first.

| Tool | POS call | Notes |
|---|---|---|
| `order_create` | `POST /sales` | COD sale, `source: ONLINE`. Refilling stores get a `serviceOrder` REFILL/DELIVERY (or PICKUP); other stores get a `delivery` line; restaurants send to the kitchen. The price always comes from the POS. |
| `order_cancel` | `PATCH /service-orders/:id/status` | Only while the job is QUEUED. |
| `laundry_pickup_schedule` | `POST /service-orders/pickups` | LAUNDRY only. |
| `customer_create` | `POST /customers` | |
| `payment_record` | `POST /customers/:id/payments` | |

**Quote handshake.** `order_quote` posts the sale with zero totals. The POS refuses it with 422 and returns its own `details.expected` totals, so nothing is written. Create quotes again right before it posts, so the totals always match what the POS computes.

**Confirmation preview.** A write tool can name a read-only `preview` tool:
- `order_create` → `order_quote`
- `order_cancel` → `order_cancel_check`

While the agent waits for "yes", it runs the preview, so the question includes the real total or order reference. After "yes", the agent runs exactly the tool and arguments that were confirmed. It does not hand them back to the LLM tool loop.

**No platform tools.** The store-facing tools are only the default tools above and the store's custom tools. Requests for staff (talk_to_staff, reservation, booking) have no tool; the reply says staff will follow up in the chat (migration `m016_remove_platform_tools.sql`). Training mode's `learn.*` tools stay internal and are not listed.

**Renamed and removed tools.** The old dotted tools (`water.*`, `account.*`, `subscription.*`, `galoan.*`, `referral.*`, `report.*`, …) are gone. Migration `m015_default_tools.sql` rewrites saved intents, procedure steps and training replies to the new names (`RENAMED_TOOLS` in `defaults.js`); intents whose tool has no replacement lose their tool.

**SQL custom tools** query the Alayon POS database, not the AI database. Set `POS_DATABASE_URL` to a read-only POS database user. Every POS table in a query is replaced by a store-scoped view (`src/pos/sqlSchema.js`), so a query only sees the current store's rows; secrets (`RefreshToken`, password hashes, …) read as empty, and schema-qualified names are refused. Table and column names are Prisma's quoted CamelCase (`"Sale"."totalCents"`); money is in centavos.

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
- Store overview API (`GET /api/stores/overview`): per store, agent on/off, intents, training, 7-day turns, median latency and fallback rate. **Copy training** (`POST /api/stores/copy`) pushes intents (as new versions) and approved examples from the open store to another store you manage.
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

## Simulations (no POS writes)

The scripted live-POS scenario runs (`npm run scenarios`, the Studio Scenarios page) were removed in Studio v2. To check the agent, use Agent Studio › **Review › Simulate**: it replays a real conversation, or typed messages, in each AI mode on fresh sessions and marks turns whose intent changed. A simulation stops at the confirmation question, so it never writes to the POS. The scenario files in `data/scenarios` stay only as seed data for the offline sandbox. A test that places and cancels real POS orders now has to be run by hand in Chat.
