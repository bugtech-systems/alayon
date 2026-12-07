# Alayon AI Studio (`studio/`)

The new Studio: a Next.js app for training, testing and reporting on the AI agent of every Alayon POS store. It replaces the vanilla `web/` Studio once it reaches parity (plan phase 6). It reuses the design tokens and components of `alayon-ai-web`.

## Run

With Docker, from the repository root:

```powershell
docker compose up -d --build studio
```

Open http://localhost:3101 and sign in with an Alayon POS account (email with password or PIN). The old Studio stays on http://localhost:3100 until the switch-over.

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
| OWNER | owner | All, across the stores on the account |
| ADMIN | manager | All, in their stores |
| CASHIER, DISPATCHER | client (`cashier` in the API) | Client Chat only |
| Others | none | No access |

A trainer role comes with plan phase 1 or later, once it is decided how the POS marks trainers.

## Checks

```powershell
npm run typecheck
npm run lint
npm run build
```
