# Alayon AI Studio (`studio/`)

The new Studio: a Next.js app for training, testing and reporting on the AI agent of every Alayon POS store. It replaces the vanilla `web/` Studio: every plan phase (0 to 6) has shipped. It reuses the design tokens and components of `alayon-ai-web`.

## Run

With Docker, from the repository root:

```powershell
docker compose up -d --build studio
```

Open http://localhost:3101 and sign in with an Alayon POS account (email with password or PIN). The old sandbox Studio stays on http://localhost:3100 for offline experiments.

Without Docker (the API on port 3200):

```powershell
cd studio
npm install
$env:API_URL = "http://localhost:3200"; npm run dev
```

## How it is built

| Path | What it does |
| --- | --- |
| `src/app/api/[...path]/route.ts` | Forwards `/api/*` to the AI API (`API_URL`, read at request time). The browser never calls the API directly, so no CORS and the API stays on 127.0.0.1. |
| `src/lib/api/schemas.ts` | zod schemas for the API responses the Studio relies on. A changed API fails here, in one place. |
| `src/lib/api/client.ts` | `api(path, options, schema)`: adds the token, parses errors into `ApiError`, signs out on 401. |
| `src/lib/auth/AuthProvider.tsx` | POS sign-in (`POST /auth/pos-login`), store switch (`POST /auth/switch`), session in localStorage until the token expires. |
| `src/lib/auth/roles.ts` | Capabilities per Studio role. The API enforces the same rules; this only hides what a role cannot use. |
| `src/components/layout/` | Shell, store switcher, auth and role gates, navigation. |
| `src/components/ui/` | Buttons, cards, badges, inputs, fields (from `alayon-ai-web`, on design tokens only). |

## Roles

| POS role | Studio role | Screens |
| --- | --- | --- |
| OWNER | owner | All, across the stores on the account; can pick models per Playground turn |
| ADMIN | manager | All, in their stores; can pick models per Playground turn |
| CASHIER, DISPATCHER | staff (`cashier` in the API) | Chat and Playground; rating and feedback only, no memory, intent or session edits |
| Others | none | No access |

Customers do not sign in yet: Chat is for staff testing for now.

## Chat and Playground

| Screen | API | What it allows |
| --- | --- | --- |
| Chat (`/chat`) | `POST /api/chat-view/turn`, `GET /api/chat-view/session/:id/messages`, `POST /api/chat-view/messages/:id/rate`, `POST /api/chat-view/messages/:id/regenerate` | A plain chat in Open mode with train mode off. Each reply gets thumbs up or down, and the latest reply can be regenerated (refused if it wrote to the POS); a thumbs down sends the customer's message to the review queue. The API refuses overrides, notes and corrections on these routes. |
| Playground (`/playground`) | `POST /api/playground/turn`, `/api/messages/:id/feedback`, `/api/messages/:id/promote`, `/api/playground/session/:id/context` | AI mode (Strict, Open, Training), POS customer, skip tools, temperature; models for owners and managers. Each reply can be rated, corrected (intent, reply, note) or saved as an example (trainers and admins). The right panel shows the Pipeline (7 loop stages, tools, guards, memory retrieved), Flow (flowchart of the turn's path), Logs (raw loop record and trace stages, JSON download) and Session context (intents, pending confirmation, slots, POS customer). |

The API keeps only these overrides from non-admins: `train_mode` (off or free), `temperature` (0 to 1), `scope`, `skip_tools`, `max_iterations` (1 to 8). Model and prompt overrides are dropped.

## Management screens

| Screen | API |
| --- | --- |
| Intents (`/intents`) | `GET/POST/PATCH/DELETE /api/intents`, `POST /api/intents/check`, `GET /api/tools`, `GET /api/learning/intents/:name/versions`, `POST .../versions/:id/restore` |
| Reports (`/reports`) | `GET /api/analytics/loop/summary`, `/turns`; Simulation uses `POST /api/playground/turn` with a fresh session per cell |
| Stores (`/stores`) | `GET /api/stores/overview`, `POST /api/stores/copy`, `POST /api/auth/switch` |
| Models and tools (`/models`) | `GET /api/models/detailed`, `PATCH /api/models/:id`, `POST /api/models/test-chat`, `GET /api/tools`, `GET /api/tools/audit/recent` |
| Settings (`/settings`) | `GET/PATCH /api/settings`, `PUT /api/learning/train-mode` |

## Checks

```powershell
npm run typecheck
npm run lint
npm run build
```
