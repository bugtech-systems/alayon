# Demo access (local)

Everything runs on this machine only: the ports are published on 127.0.0.1. These are demo accounts from the Alayon POS seed, never real ones.

## Start it

The POS stack (`alayon-pos`, API on port 4000) must be running first. Then, from this folder:

```powershell
docker compose up -d --build
```

Ollama runs on the host with `qwen2.5:7b-instruct` and `nomic-embed-text`.

## Open it

| What | URL | Sign in with |
|---|---|---|
| **Agent Studio (new)** | http://localhost:3101 | An Alayon POS account (below) |
| Sandbox Studio (offline experiments) | http://localhost:3100 | `STUDIO_ADMIN_USERNAME` / `STUDIO_ADMIN_PASSWORD` from `.env` |
| AI API | http://localhost:3200/health | – |
| Alayon POS API | http://localhost:4000/api/v1/health | – |

## POS demo accounts

| POS account | Sign in by | Studio role | What it sees |
|---|---|---|---|
| `owner@alayon.test` | password `Password123!` or PIN `1234` | owner | Every store on the account; Chat and Playground with model picks |
| `cashier@alayon.test` | PIN `1234` | cashier | Alayon Demo Kitchen (restaurant) only; Chat and Playground, rating only |

Riders and other POS roles get "the POS role … has no studio access". A wrong password or PIN gets "invalid POS email or password".

## Stores

The store switcher (top of the sidebar) lists the stores on the POS account. Each store has its own agent:

- **Alayon Demo Kitchen · Water refilling** (`tnt_alayon`): the trained demo water store. It is *inactive* in the POS demo data, which the switcher shows, and it shares its name with the restaurant store. Use this one to try the water agent.
- Opening a store marked "(no agent yet)" as owner or admin starts its agent as a copy of the water template.

## Try these in Chat

Set **Test as customer phone** to `0917 555 0411` (Dela Paz Bakery, a POS customer with history) and send:

- `Magkano po ang refill ng slim na galon?` → the price from the POS catalog (₱30.00)
- `Ilan po ang galon ko na hawak niyo?` → containers held, from the POS (8)
- `Order po ako ng 2 slim bukas` → the total and a yes/no question; `oo` places the order in the POS

Orders placed from Chat are real POS service orders in the demo store: cancel them in the POS (or ask the agent to cancel) when done.

A turn takes about a minute on this machine (a 7B model with little GPU memory).
