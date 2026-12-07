# Alayon POS AI

The customer assistant for Alayon water-refill stores, and the studio used to train it.

| Folder | What it is |
|---|---|
| [`api/`](api) | AI API (Express, Postgres + pgvector, Ollama). Classifies Tagalog, Taglish, Hiligaynon and English messages, runs POS tools behind a confirmation guard, and learns from feedback. |
| [`studio/`](studio) | New Agent Studio (Next.js, port 3101): POS sign-in, store switcher, roles. Screens arrive phase by phase and replace `web/`. |
| [`web/`](web) | Agent Studio. Chat with the agent, rate replies, edit memory and intents, run scenarios and read loop reports. Serves the UI and proxies `/api` to the API. |
| [`docs/`](docs) | How it works and how to run it. |

## Run it

You need Docker, Ollama on the host with `qwen2.5:7b-instruct` and `nomic-embed-text`, and the Alayon POS API on port 4000.

```powershell
Copy-Item .env.example .env   # then fill in the secrets and POS account
```

```powershell
docker compose up -d --build
```

Open http://localhost:3100. Choose **Sandbox (connect API)** in the sidebar and sign in with `STUDIO_ADMIN_USERNAME` and `STUDIO_ADMIN_PASSWORD` from `.env`.

On first boot the API migrates the database, creates that owner, imports the seed in `api/data` (models, 22 intents, 64 training rows) and embeds it.

## Test it

```powershell
docker compose --profile test run --rm api-test
```

```powershell
npm --prefix web test
```

## Read more

- [Architecture](docs/architecture.md): services, the agent loop, memory and how the Studio maps onto the API.
- [Running and operations](docs/running.md): configuration, models, tests, resets and troubleshooting.
- [Studio guide](docs/studio.md): every screen, Live vs Sandbox, modes and feedback.
- [POS integration](docs/pos-integration.md), [Learning loop](docs/learning.md), [Tenancy](docs/tenancy.md), [MCP server](docs/mcp.md), [Steerable agent](docs/steerable-agent.md).
