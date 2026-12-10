# Alayon POS AI

The customer assistant for Alayon water-refill stores, and the studio used to train it.

| Folder | What it is |
|---|---|
| [`api/`](api) | AI API (Express, Postgres + pgvector, Ollama). Classifies Tagalog, Taglish, Hiligaynon and English messages, runs POS tools behind a confirmation guard, and learns from feedback. |
| [`web/`](web) | Sandbox and custom prompt simulator (port 3100), plus [Agent Studio](web/studio) (Next.js, port 3101) with POS sign-in, chat, memory, review (with simulation), and reports. |
| [`docs/`](docs) | How it works and how to run it. |

## Run it

You need Docker, Ollama on the host with `qwen2.5:7b-instruct` and `nomic-embed-text`, and the Alayon POS API on port 4000.

```powershell
Copy-Item .env.example .env   # then fill in the secrets and POS account
```

```powershell
docker compose up -d --build
```

Open http://localhost:3101 for Agent Studio and sign in with your POS account. Open http://localhost:3100 for the sandbox. To connect the sandbox to the API, use the Studio admin credentials from `.env`.

Each store can point its agent at its own Ollama-compatible AI server in **Settings → AI server**; otherwise the API uses `OLLAMA_BASE_URL`.

On first boot the API migrates the database, creates that owner, imports the seed in `api/data` (models, 22 intents, 64 training rows) and embeds it.

## Test it

```powershell
docker compose --profile test run --rm api-test
```

```powershell
npm --prefix web test
```

## Read more

- [Demo access](docs/demo-access.md): URLs, POS demo accounts and what to try first.

- [Architecture](docs/architecture.md): services, the agent loop, memory and how the Studio maps onto the API.
- [Running and operations](docs/running.md): configuration, models, tests, resets and troubleshooting.
- [Server deploy](docs/server-deploy.md): pushes to `dev` auto-deploy to the local server through a self-hosted GitHub Actions runner.
- [Studio guide](docs/studio.md): every screen, Live vs Sandbox, modes and feedback.
- [Moving from the sandbox](docs/studio-migration.md), [what was merged from it](docs/studio-merge.md), [performance report](docs/performance.md).
- [POS integration](docs/pos-integration.md), [Learning loop](docs/learning.md), [Tenancy](docs/tenancy.md), [MCP server](docs/mcp.md), [Steerable agent](docs/steerable-agent.md).
