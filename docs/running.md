# Running and operations

## First run

1. Copy `.env.example` to `.env` and fill in the secrets, the Studio owner login and the POS account.
2. Make sure Ollama runs on the host and has the models: `ollama pull qwen2.5:7b-instruct` and `ollama pull nomic-embed-text`. The seeded `ai_models` rows also name custom models (`alayon-classify-default`, `alayon-compose-default`, …); change them in the database if your host does not have them.
3. Start the POS API on port 4000.
4. `docker compose up -d --build`, then open http://localhost:3100.

`docker compose ps` should show `db` and `api` healthy and `web` up. `docker compose logs -f api` shows the bootstrap: migrations, owner, seed import and embedding.

## Day to day

| Task | Command |
|---|---|
| Start or rebuild | `docker compose up -d --build` |
| Stop | `docker compose down` (data stays in the `pgdata` and `webdata` volumes) |
| API logs | `docker compose logs -f api` |
| Migration status | `docker compose exec api node src/scripts/migrate.js --status` |
| Reset a Studio login password | `docker compose exec -e ALAYON_NEW_PASSWORD=... api node src/scripts/user-password.js --username admin --role owner` |
| psql | `docker compose exec db psql -U postgres alayon_ai` |
| Ollama in a container | `docker compose --profile ollama up -d` and set `OLLAMA_BASE_URL=http://ollama:11434` |

To start from an empty database, `docker compose down -v` removes the volumes; the next `up` migrates and seeds again. Set `SEED_ON_EMPTY=0` on the `api` service to skip the seed.

## Tests

- API, database tests included: `docker compose --profile test run --rm api-test`. It installs dev dependencies in a throwaway container and uses a separate `alayon_ai_test` database, so your data is untouched.
- Studio engine: `npm --prefix web test` (Node 20, no install needed).

## Developing without Docker

- Studio: `node web/server.js` serves on :3100 and proxies to `API_URL` (default `http://127.0.0.1:3200`).
- API: `npm --prefix api ci`, then put `DATABASE_URL`, `ADMIN_DATABASE_URL`, `JWT_SECRET` and the other variables in `api/.env` (pointing at `127.0.0.1:15435` for the compose database) and run `npm --prefix api run dev`.

## Speed

On a CPU-only host a live turn takes one to two minutes (about a minute to classify and another to compose with 7B models). The Studio shows a timer and a Stop waiting button; a stopped turn may still finish and be saved on the server. A GPU, or smaller classify and compose models in `ai_models`, cut this down.

## Troubleshooting

| Symptom | Check |
|---|---|
| Studio says "Sandbox (API offline)" | `docker compose ps`; the `web` service only starts after `api` is healthy. |
| Sign-in fails | The owner is created from `STUDIO_ADMIN_*` on first boot only. Reset it with the password command above. |
| Turns fail with an Ollama error | `curl http://localhost:11434/api/tags` on the host; the model names must match `ai_models`. |
| Tools fail with POS errors | The POS API must be up on :4000 and `POS_EMAIL`/`POS_PASSWORD` valid for `POS_STORE_ID`. |
| Port already in use on Windows | Change `WEB_PORT`, `API_PORT` or `DB_PORT` in `.env`; Windows reserves some ranges (5435 was one). |
