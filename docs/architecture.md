# Architecture

```
 browser ──► studio :3101 ─/api/*─┐
             Agent Studio (Next.js) ├──► api :3200 ──► db (Postgres 16 + pgvector)
 browser ──► web :3100 ───/api/*──┘    agent loop ──► AI server per store (Ollama API),
             old sandbox                              default: Ollama on the host :11434
                                                   ──► Alayon POS API :4000 (business data)
```

Four compose services:

| Service | Image | Job |
|---|---|---|
| `db` | `pgvector/pgvector:pg16` | The AI database `alayon_ai`: intents, training rows with embeddings, sessions, messages, feedback, proposals, procedures, eval runs. Row-level security per tenant. |
| `api` | `api/Dockerfile` | `src/scripts/bootstrap.js` waits for the database, migrates, sets the `alayon_app` password, creates the owner login, starts the server, and on an empty database imports `api/data` and embeds it. |
| `web` | `web/Dockerfile` | Serves the Studio (`web/public`), proxies `/api/*` and `/health` to the API with a 10-minute timeout, and keeps sandbox state and annotations in the `webdata` volume. |
| `ollama` | `ollama/ollama` | Optional (`--profile ollama`). By default the API uses Ollama on the host through `host.docker.internal`. |

Only `127.0.0.1` ports are published. Business data never lives in the AI database: customers, prices, orders, balances and containers come from the POS through tools (see [pos-integration.md](pos-integration.md)).

## One turn through the API

`POST /api/playground/turn` (the Studio's live chat) and the SMS path share one loop in `api/src/agent`:

1. **Understand**: detect the language, look up the customer by contact number.
2. **Plan**: retrieve promoted transitions, knowledge and examples by vector similarity, then classify the intent with the classify model.
3. **Clarify**: if slots are missing, ask for them; if the intent writes to the POS, quote first and wait for a yes (`awaiting: confirmation`).
4. **Process**: run tools. Reads run in parallel; a write runs once and only after the customer confirmed.
5. **Review**: guards check grounding (facts must come from tools or verified knowledge) and the confirmation rule.
6. **Respond**: the compose model writes the reply in the customer's language.
7. **Next**: predict the next intent and persist the turn with its `meta.loop` record (route, tools, guards, timings).

Models per role come from the `ai_models` table (seeded from `api/data/models.json`); the `*_MODEL` variables in `.env` are the fallback.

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
`api/src/pos/tenants.js` `provisionTenantForStore`, which copies the agent setup (settings,
intents, approved training, procedures) from the template for the store's business type
(`tpl_<type>`, saved through the store template API) or else the default template. `POST /api/stores/copy`
copies intents and examples between two stores; `POST /api/stores/templates` saves one.

## Memory

| Memory | Stored as | Used for |
|---|---|---|
| Procedures | `ai_procedures` (drafted from good conversations, published by a reviewer) | How to carry out an intent, step by step |
| Knowledge | `ai_training` rows of kind `rag` and `faq` | Verified facts and policies for the classifier and composer |
| Examples | `ai_training` rows of kind `example`, `promoted`, `feedback` | How customers phrase things, transitions between intents, reply style |

Feedback (`POST /api/messages/:id/feedback` with `up`, `down` or `correction`) adjusts these and can raise proposals that a person approves. See [learning.md](learning.md).

Every reply records the memory ids that shaped it in `meta.loop.memory`.
`api/src/memory/usage.js` counts, per record, the replies that used it in the last 90 days and
their ratings; examples get a retrieval weight `1 + 0.2 × (good − bad) / (good + bad + 3)`.
`GET /api/memory/usage?ids=` serves the counts, and the feedback response carries `learned`,
the before and after for each record the rated reply used.

## Studio modes and the API

The Studio's three modes map to per-turn overrides on the same loop:

| Studio mode | Override sent | Effect |
|---|---|---|
| Strict | `train_mode: off`, `strict_grounding: true`, `observe_learning: false`, `temperature: 0` | Requires confident routing and matching training evidence. Builds replies from verified tool messages, approved knowledge, or fixed prompts. |
| Open | `train_mode: off`, `observe_learning: false` | Uses catalog intents and their allowed tools. Explicit feedback is still available. |
| Training | `train_mode: free`, `temperature: 0.7` by default | Explores more varied responses and can draft intent or procedure changes for human review. |

Feedback adjusts the ranking of examples attached to rated turns. Strict mode checks the original similarity score when enforcing the retrieval threshold.

Agent Studio always runs the real agent. The old sandbox's **Sandbox** source runs its own in-browser engine (`web/public/engine`) on a copy of `api/data`, for offline demos only.
