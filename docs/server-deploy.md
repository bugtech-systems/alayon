# Server deploy (dev → alayon.local)

Every push to the `dev` branch rebuilds and redeploys the stack on the local Linux server
`alayon.local` (192.168.1.120). This page covers how that works, the one-time setup, and fixes
for the problems you are likely to hit.

## How it works

```
git push origin dev
   │
   ▼
GitHub Actions: "Deploy dev"  (.github/workflows/deploy-dev.yml)
   │  the job is picked up by a self-hosted runner ON the server
   │  (GitHub's own runners cannot reach a 192.168.x.x address)
   ▼
runner on alayon.local  (~/actions-runner-alayon-pos-ai, label: alayon-pos-ai)
   1. test    npm --prefix web test
   2. deploy  bash scripts/deploy.sh
                git fetch + reset to origin/dev in ~/app/server/alayon
                check .env (and convert Windows line endings)
                check the shared Postgres has pgvector and the alayon_ai database
                docker compose build --pull
                docker compose up -d --remove-orphans
                wait until every container is healthy
   3. smoke   curl the API /health, the Studio /login and the sandbox
```

Runs are queued one at a time (`concurrency: deploy-dev`): a newer push waits for the
running deploy instead of cancelling it in the middle of a migration. You can also start a
deploy by hand from GitHub: **Actions → Deploy dev → Run workflow**.

### What runs where on the server

| Service | Address | Notes |
|---|---|---|
| Agent Studio (Next.js) | http://192.168.1.120:3111 | open from any PC on the LAN |
| Sandbox / old Studio | http://192.168.1.120:3110 | open from any PC on the LAN |
| AI API | 127.0.0.1:3210 | server only; the Studios proxy to it |
| Postgres | `alayon-pos-db-1` (POS stack), database `alayon_ai` | shared with Alayon POS, see below |
| Redis | `redis` service of this stack, no published port | session context, turn locks, config cache; nothing persisted (Postgres keeps the context copy) |
| Ollama | http://192.168.1.140:11434 | another machine on the LAN (`OLLAMA_BASE_URL`) |
| Alayon POS API | :4000 (`alayon-pos` stack) | POS sign-in and tools |

The default ports 3100/3200 are taken on this server by other apps, so the server `.env` moves
this stack to 3110/3111/3210.

| Path on the server | What |
|---|---|
| `~/app/server/alayon` (`/home/alayon/app/server/alayon`) | deploy checkout of `dev` + its `.env` |
| `~/actions-runner-alayon-pos-ai` | GitHub runner for this repo |
| `~/actions-runner` | the other runner, for the `alayon-pos` repo |
| `~/app/server/alayon-pos`, `~/alayon-deploy/.env` | the POS stack and its env |

## Public URLs (Cloudflare Tunnel)

| URL | Goes to | |
|---|---|---|
| https://studio.alayon.store | Agent Studio, `localhost:3111` | sign in with a POS account |
| https://ai-api.alayon.store | AI API, `localhost:3210` | for clients outside the server (SMS gateway, MCP); the Studio itself reaches the API through its own proxy |

The sandbox (:3110) stays LAN-only. `ai.alayon.store` (alayon-spa, :3100) and `api.alayon.store`
(alayon-water-api, :3200) are other apps and are unchanged.

They are two ingress rules in the existing `alayon` tunnel, which also serves the POS
hostnames:

- config: `/etc/cloudflared/alayon.yml` (root-owned), run by `alayon.service`
- credentials: `~/.cloudflared/99eb5546-….json`, Cloudflare login: `~/.cloudflared/cert.pem`

```yaml
  - hostname: studio.alayon.store
    service: http://localhost:3111
  - hostname: ai-api.alayon.store
    service: http://localhost:3210
```

The API must allow the Studio's public origin, because the Studio proxy passes the browser's
Origin on: `EXTRA_CORS_ORIGINS=https://studio.alayon.store,...` in `~/app/server/alayon/.env`.

To change a hostname or add one:

```bash
# 1. DNS record pointing at the tunnel (no sudo; uses ~/.cloudflared/cert.pem)
cloudflared tunnel route dns alayon new-name.alayon.store
# 2. edit a copy, validate, check where a URL lands
cp /etc/cloudflared/alayon.yml ~/cloudflared-staging/alayon.yml   # then edit it
cloudflared tunnel --config ~/cloudflared-staging/alayon.yml ingress validate
cloudflared tunnel --config ~/cloudflared-staging/alayon.yml ingress rule https://new-name.alayon.store
# 3. install it and restart the tunnel (backs up, rolls back if the tunnel does not come up)
bash ~/cloudflared-staging/apply.sh
```

Restarting `alayon.service` drops every `*.alayon.store` site for a few seconds while the tunnel
reconnects. A web page that calls the API directly from another origin needs that origin in
`EXTRA_CORS_ORIGINS`; then run `docker compose up -d api`.

## Shared database

The AI stack does not run its own Postgres on the server. It uses the POS one,
`alayon-pos-db-1`, with a separate database `alayon_ai` inside it. Its migrations create the
`alayon_app` role for row-level security.

The API needs the `vector` extension, which the stock `postgres:16-alpine` image does not
have. [`docker/postgres-pgvector`](../docker/postgres-pgvector/Dockerfile) builds the same
`postgres:16-alpine` image with pgvector compiled in. It keeps the same Alpine/musl base, so
it runs the existing POS data volume unchanged, with no dump/restore and no REINDEX.

How it was switched over (already done on alayon.local, 2026-12-08):

```bash
# 1. back up the whole POS cluster
docker exec alayon-pos-db-1 sh -c 'pg_dumpall -U "$POSTGRES_USER"' \
  | gzip > ~/alayon-deploy/backups/alayon-$(date +%Y%m%d-%H%M%S)-before-pgvector.sql.gz

# 2. build the pgvector image and put it under the tag the POS compose file uses
docker build -t alayon-postgres:16-alpine-pgvector ~/app/server/alayon/docker/postgres-pgvector
docker tag postgres:16-alpine postgres:16-alpine-original        # keep the stock image for rollback
docker tag alayon-postgres:16-alpine-pgvector postgres:16-alpine

# 3. recreate only the POS db container (a few seconds of POS downtime)
cd ~/app/server/alayon-pos
docker compose -p alayon-pos --env-file ~/alayon-deploy/.env -f docker-compose.prod.yml up -d --no-deps --wait db

# 4. the AI database (deploy.sh also creates it when missing)
docker exec alayon-pos-db-1 sh -c 'createdb -U "$POSTGRES_USER" alayon_ai'
```

**Keep this in mind:** the POS compose file still says `image: postgres:16-alpine`. That
works because the local tag now points at the pgvector build, and the POS deploy never
re-pulls it (`build --pull` only refreshes the base images of built services). Running
`docker pull postgres:16-alpine` or `docker compose pull` in the POS folder would bring back the
stock image. The next POS db restart would then lose `vector`: POS keeps working, but this API
fails. To fix that, repeat step 2 and step 3. The lasting fix is a one-line change in the
`alayon-pos` repo, `image: ${POSTGRES_IMAGE:-postgres:16-alpine}`, with
`POSTGRES_IMAGE=alayon-postgres:16-alpine-pgvector` in `~/alayon-deploy/.env`.

Rollback: `docker tag postgres:16-alpine-original postgres:16-alpine` and repeat step 3.

The server `.env` lines that make the AI stack use it:

```ini
COMPOSE_FILE=docker-compose.yml:docker-compose.server.yml   # drops the db service, joins the POS network
DB_HOST=alayon-pos-db-1
DB_ADMIN_USER=alayon            # POS POSTGRES_USER (superuser; runs migrations)
DB_NAME=alayon_ai
POSTGRES_PASSWORD=...           # POS POSTGRES_PASSWORD (must be URL-safe)
POS_NETWORK=alayon-pos_default
```

For local development nothing changes: without `COMPOSE_FILE` and `DB_HOST`, `docker compose
up` still starts its own `pgvector/pgvector:pg16` db.

## One-time setup

You need SSH access as `alayon`, that user's sudo password (only to install the runner as a
service), and admin rights on the `bugtech-systems/alayon` GitHub repo.

### 1. Prerequisites (already present on alayon.local)

```bash
docker --version && docker compose version   # Docker Engine + compose plugin
git --version
node --version                               # 20+, used for the test job
id -nG | grep -w docker                      # the deploy user must be in the docker group
```

On a new Ubuntu server:

```bash
sudo apt-get update && sudo apt-get install -y git curl ca-certificates
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER && newgrp docker
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
```

### 2. Clone and configure

```bash
mkdir -p ~/app/server && cd ~/app/server
git clone --branch dev https://github.com/bugtech-systems/alayon.git alayon
cd alayon && cp .env.example .env && chmod 600 .env    # then fill it in
```

Besides the secrets, POS account and models, the server needs:

```ini
OLLAMA_BASE_URL=http://192.168.1.140:11434
WEB_PORT=3110
STUDIO_PORT=3111
API_PORT=3210
PUBLIC_BIND=0.0.0.0
EXTRA_CORS_ORIGINS=http://192.168.1.120:3111,http://192.168.1.120:3110,http://alayon.local:3111,http://alayon.local:3110
STUDIO_SANDBOX_URL=http://192.168.1.120:3110
# + the shared-database block above
```

If you edit `.env` on Windows and copy it over, that's fine: `deploy.sh` converts CRLF to LF.

### 3. Register the runner

1. On GitHub, go to **bugtech-systems/alayon → Settings → Actions → Runners → New
   self-hosted runner → Linux**. Copy the value after `--token`. It expires after one hour.
2. On the server:

   ```bash
   ssh alayon@192.168.1.120
   bash ~/server-setup.sh <RUNNER_TOKEN>
   ```

   (`~/server-setup.sh` is a copy of [`scripts/server-setup.sh`](../scripts/server-setup.sh).)
   It registers the runner `alayon-pos-ai-server` with the label `alayon-pos-ai` in
   `~/actions-runner-alayon-pos-ai`. It then asks for your sudo password and installs the runner
   as a systemd service, so it survives reboots.
3. Check that the runner shows as **Idle** on the Runners page. On the server:

   ```bash
   systemctl status 'actions.runner.bugtech-systems-alayon.*' --no-pager
   ```

### 4. First deploy

Push to `dev`, or click **Actions → Deploy dev → Run workflow**, or run on the server:

```bash
bash ~/app/server/alayon/scripts/deploy.sh
```

On first boot the API migrates the `alayon_ai` database and creates the Studio owner from
`STUDIO_ADMIN_*`. It then imports the seed (22 intents, 64 training rows) and embeds it through
Ollama. Then open http://192.168.1.120:3111 from any machine on the network.

## Day to day

| Task | Command (on the server, in `~/app/server/alayon`) |
|---|---|
| Deploy dev now | `bash scripts/deploy.sh` |
| Deploy another branch by hand | `DEPLOY_BRANCH=main bash scripts/deploy.sh` |
| Status | `docker compose ps` |
| Logs | `docker compose logs -f api` (or `studio`, `web`) |
| Restart one service | `docker compose restart api` |
| Stop the AI stack (data kept) | `docker compose down` (the POS db keeps running) |
| psql into the AI database | `docker exec -it alayon-pos-db-1 psql -U alayon alayon_ai` |
| Back up the AI database | `docker exec alayon-pos-db-1 pg_dump -U alayon alayon_ai \| gzip > ~/alayon-deploy/backups/alayon_ai-$(date +%F).sql.gz` |
| Runner logs | `journalctl -u 'actions.runner.bugtech-systems-alayon.*' -f` |
| Restart the runner | `cd ~/actions-runner-alayon-pos-ai && sudo ./svc.sh stop && sudo ./svc.sh start` |
| Disk cleanup | `docker system prune -f` (the deploy already prunes dangling images) |

The server checkout is deploy-only. `deploy.sh` resets it to `origin/dev`, so any edit made
directly on the server to a tracked file is lost on the next deploy. To change something,
edit `.env` or commit to `dev`.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Workflow job stays **Queued** ("Waiting for a runner to pick up this job") | The runner is offline or has the wrong label. Check that it is Idle under Settings → Actions → Runners. On the server: `sudo ~/actions-runner-alayon-pos-ai/svc.sh status`. The job asks for the labels `self-hosted, alayon-pos-ai`. |
| `config.sh`: `Http response code: NotFound` / token rejected | The registration token expired (1 hour) or came from another repo. Get a new one from this repo's Runners page. |
| `config.sh`: "A runner exists with the same name" | Run the script again: it passes `--replace`. Or delete the old runner on GitHub. |
| `cannot talk to Docker` / `permission denied ... docker.sock` | `sudo usermod -aG docker alayon`, then restart the runner service (it keeps the old groups until restarted). |
| `.env is missing` / `POSTGRES_PASSWORD is empty` | See setup step 2. The deploy refuses to run without the secrets. |
| `container alayon-pos-db-1 is not running` | The POS stack is down. Start it first (its own deploy, or `docker compose -p alayon-pos --env-file ~/alayon-deploy/.env -f docker-compose.prod.yml up -d db` in `~/app/server/alayon-pos`). |
| `alayon-pos-db-1 has no pgvector` / API log: `could not open extension control file ... vector.control` | The POS db is running the stock image again. Follow steps 2–3 in "Shared database". |
| API log: `password authentication failed for user "alayon"` | `POSTGRES_PASSWORD` in this `.env` must equal the one in `~/alayon-deploy/.env`. |
| API log: `password authentication failed for user "alayon_app"` | `APP_DB_PASSWORD` changed. The bootstrap resets the role's password on every start, so just restart: `docker compose up -d api`. |
| API log: `getaddrinfo ENOTFOUND alayon-pos-db-1` | `COMPOSE_FILE` is missing from `.env`, so the API is not on the POS network. Or `POS_NETWORK` is wrong (`docker network ls`). |
| `Bind for 0.0.0.0:3100 failed: port is already allocated` / containers stuck in "Created" | Another app has the port. Pick free ports in `.env` (`ss -ltnp` lists the used ones) and update `EXTRA_CORS_ORIGINS`. |
| Studio opens from the LAN, but sign-in or every call fails with `CORS: origin ... not allowed` | The browser URL is not in `EXTRA_CORS_ORIGINS`. Add it exactly (scheme, host, port), then run `docker compose up -d api`. |
| https://studio.alayon.store shows Cloudflare error 1033 / 502 | The tunnel is down or the Studio container is not up: `systemctl status alayon.service`, `sudo journalctl -u alayon.service -n 50`, `docker compose ps`. A 404 from the tunnel means the hostname has no ingress rule (`ingress rule https://…` above). |
| Public Studio loads but sign-in fails with `CORS: origin "https://studio.alayon.store" not allowed` | Add it to `EXTRA_CORS_ORIGINS`, then `docker compose up -d api`. |
| Studio not reachable from another PC | Set `PUBLIC_BIND=0.0.0.0` in `.env`. If ufw is on, open the firewall: `sudo ufw allow 3111/tcp && sudo ufw allow 3110/tcp`. |
| `not healthy in time: api(running/starting)` | Read `docker compose logs api`. A slow first boot needs a longer timeout: `HEALTH_TIMEOUT=600 bash scripts/deploy.sh`. |
| Embedding or turns fail with an Ollama error | Check `curl http://192.168.1.140:11434/api/tags` from the server. That PC must be on, with Ollama listening on the LAN (`OLLAMA_HOST=0.0.0.0`), and have the models named in `.env` and `ai_models`. |
| Tools in one store fail with "has no POS account yet" (`POS_STORE_MISMATCH` in the Tool log) | That store belongs to another POS business than `POS_EMAIL`. Its owner or an admin signs in to the Studio once; that creates the store's agent account (see pos-integration.md). `docker compose logs api \| grep "agent account"` shows the result. |
| POS sign-in or tools fail | The `alayon-pos` stack must be up on :4000 (`docker ps`), and `POS_EMAIL`/`POS_PASSWORD`/`POS_STORE_ID` must be valid for it. The API reaches it through `host.docker.internal`. |
| `$'\r': command not found` | A script was saved with Windows line endings. `.gitattributes` keeps `*.sh` LF; for a hand-copied file, run `sed -i 's/\r$//' file`. |
| Disk full during build | `docker system prune -af` removes unused images (volumes and data stay). Then redeploy. |
| Deploy succeeded but nothing changed | Check that you pushed to `dev` (`git log origin/dev -1`). The Deploy step prints the commit it deployed. |

## Notes

- The other runner, in `~/actions-runner` (for `alayon-pos`), was started by hand, not as a
  service, so it stops when the server reboots. To make it permanent, stop the hand-started
  one, then run `cd ~/actions-runner && sudo ./svc.sh install alayon && sudo ./svc.sh start`.
- A self-hosted runner runs whatever the workflow says, with the `alayon` user's Docker access.
  The repo is public, so keep **Settings → Actions → General → Fork pull request workflows** on
  "Require approval for all outside collaborators". Never trigger this workflow on
  `pull_request`.
- Before this setup, the AI stack had its own db container, which got as far as initializing.
  Its empty volume `alayon-pos-ai_pgdata` is still there. Remove it with
  `docker volume rm alayon-pos-ai_pgdata` once you are sure you don't need it.
