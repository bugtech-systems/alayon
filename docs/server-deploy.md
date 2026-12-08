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
                git fetch + reset to origin/dev in /app/server/alayon-pos-ai
                check .env
                docker compose build --pull
                start Ollama, pull any missing models
                docker compose up -d --remove-orphans
                wait until every container is healthy
   3. smoke   curl the API /health, the Studio /login and the sandbox
```

Runs are queued one at a time (`concurrency: deploy-dev`): a newer push waits for the
running deploy instead of cancelling it in the middle of a migration. You can also start a
deploy by hand from GitHub: **Actions → Deploy dev → Run workflow**.

### What runs where on the server

| Service | URL from the LAN | Bound to |
|---|---|---|
| Agent Studio (Next.js) | http://192.168.1.120:3111 | 0.0.0.0 |
| Sandbox / old Studio | http://192.168.1.120:3110 | 0.0.0.0 |
| AI API | http://127.0.0.1:3210 (server only) | 127.0.0.1 |
| Postgres + pgvector | 127.0.0.1:15436 (server only) | 127.0.0.1 |
| Ollama (container) | 127.0.0.1:11434 (server only) | 127.0.0.1 |
| Alayon POS API (separate `alayon-pos` stack) | :4000 | already running |

The usual ports 3100/3200 are taken on this server by other apps, so the server `.env` moves
this stack to 3110/3111/3210/15436.

## One-time setup

You need: SSH access as `alayon`, that user's sudo password, and admin rights on the
`bugtech-systems/alayon` GitHub repo.

### 1. Install the prerequisites (already present on alayon.local)

```bash
docker --version && docker compose version   # Docker Engine + compose plugin
git --version
node --version                               # 20+, used for the test job
id -nG | grep -w docker                      # the deploy user must be in the docker group
```

If any are missing on a new Ubuntu server:

```bash
sudo apt-get update && sudo apt-get install -y git curl ca-certificates
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER && newgrp docker
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
```

### 2. Get a runner registration token

On GitHub: **bugtech-systems/alayon → Settings → Actions → Runners → New self-hosted runner →
Linux**. Copy the value after `--token` in the "Configure" box. It expires after one hour.

### 3. Run the setup script on the server

```bash
ssh alayon@192.168.1.120
bash ~/server-setup.sh <RUNNER_TOKEN>
```

(`~/server-setup.sh` is a copy of [`scripts/server-setup.sh`](../scripts/server-setup.sh).)
It asks for your sudo password, then:

- creates `/app/server` owned by `alayon`
- registers a runner named `alayon-pos-ai-server` with the label `alayon-pos-ai`
- installs it as a systemd service, so it survives reboots

Check it: the runner shows as **Idle** on the Runners page, and on the server

```bash
systemctl status 'actions.runner.bugtech-systems-alayon.*' --no-pager
```

### 4. Put the `.env` in place

The deploy never touches `.env` (it is git-ignored), so it must be on the server before the
first deploy:

```bash
mkdir -p /app/server/alayon-pos-ai
cp ~/alayon-pos-ai.env /app/server/alayon-pos-ai/.env
chmod 600 /app/server/alayon-pos-ai/.env
```

For a fresh server, start from `.env.example` and set at least:

```ini
POSTGRES_PASSWORD=...        # node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
APP_DB_PASSWORD=...
JWT_SECRET=...
SERVICE_TOKEN=...
STUDIO_ADMIN_USERNAME=admin
STUDIO_ADMIN_PASSWORD=...
POS_API_URL=http://host.docker.internal:4000/api/v1
POS_EMAIL=... / POS_PASSWORD=... / POS_STORE_ID=...

# server-specific
WEB_PORT=3110
STUDIO_PORT=3111
API_PORT=3210
DB_PORT=15436
PUBLIC_BIND=0.0.0.0
EXTRA_CORS_ORIGINS=http://192.168.1.120:3111,http://192.168.1.120:3110,http://alayon.local:3111,http://alayon.local:3110
STUDIO_SANDBOX_URL=http://192.168.1.120:3110
COMPOSE_PROFILES=ollama
OLLAMA_BASE_URL=http://ollama:11434
```

### 5. First deploy

Either push to `dev`, or **Actions → Deploy dev → Run workflow**, or on the server:

```bash
bash /app/server/alayon-pos-ai/scripts/deploy.sh
```

If `/app/server/alayon-pos-ai` has no checkout yet, the script clones it. The first run
takes a while: images build from scratch and Ollama downloads `qwen2.5:7b-instruct` (~4.7 GB)
and `nomic-embed-text`. On first boot the API migrates the database, creates the Studio owner
and imports and embeds the seed.

Then open http://192.168.1.120:3111 from any machine on the network.

## Day to day

| Task | Command (on the server, in `/app/server/alayon-pos-ai`) |
|---|---|
| Deploy dev now | `bash scripts/deploy.sh` |
| Deploy another branch by hand | `DEPLOY_BRANCH=main bash scripts/deploy.sh` |
| Status | `docker compose ps` |
| Logs | `docker compose logs -f api` (or `studio`, `web`, `db`, `ollama`) |
| Restart one service | `docker compose restart api` |
| Stop everything (data kept) | `docker compose down` |
| Runner logs | `journalctl -u 'actions.runner.bugtech-systems-alayon.*' -f` |
| Restart the runner | `cd ~/actions-runner-alayon-pos-ai && sudo ./svc.sh stop && sudo ./svc.sh start` |
| Disk cleanup | `docker system prune -f` (the deploy already prunes dangling images) |

The server checkout is deploy-only: `deploy.sh` resets it to `origin/dev`, so edits made
directly on the server to tracked files are lost on the next deploy. Change `.env`, or commit
to `dev`.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Workflow job stays **Queued** ("Waiting for a runner to pick up this job") | The runner is offline or has the wrong label. Check it is Idle under Settings → Actions → Runners; on the server `sudo ~/actions-runner-alayon-pos-ai/svc.sh status`. The job asks for labels `self-hosted, alayon-pos-ai`. |
| `config.sh`: `Http response code: NotFound` / token rejected | The registration token expired (1 hour) or came from another repo. Get a new one from this repo's Runners page. |
| `config.sh`: "A runner exists with the same name" | Re-run with the same name: the script passes `--replace`. Or delete the old runner on GitHub. |
| `cannot create /app/server` / `Permission denied` | `/app/server` must be owned by the deploy user: `sudo mkdir -p /app/server && sudo chown alayon: /app /app/server`. |
| `cannot talk to Docker` / `permission denied ... docker.sock` | `sudo usermod -aG docker alayon`, then restart the runner service (it keeps the old groups until restarted). |
| `.env is missing` / `POSTGRES_PASSWORD is empty` | Step 4 above. The deploy refuses to run without the secrets. |
| `Bind for 127.0.0.1:3200 failed: port is already allocated` | Another app has the port. Pick free ports in `.env` (`ss -ltnp` lists used ones) and add the new Studio/sandbox URLs to `EXTRA_CORS_ORIGINS`. |
| Studio opens from the LAN but sign-in or every call fails with `CORS: origin ... not allowed` | The browser URL is not in `EXTRA_CORS_ORIGINS`. Add it exactly (scheme, host, port), then `docker compose up -d api`. |
| Studio not reachable from another PC | `PUBLIC_BIND=0.0.0.0` in `.env`, and the firewall: `sudo ufw allow 3111/tcp && sudo ufw allow 3110/tcp` if ufw is on. |
| `not healthy in time: api(running/starting)` | Look at `docker compose logs api`. The usual causes: a wrong `APP_DB_PASSWORD` after the database was first created with another one (the volume keeps the old password; either restore it or `docker compose down -v` to start over, which deletes the data), or a slow first boot (raise `HEALTH_TIMEOUT=600`). |
| Turns fail with an Ollama error / model not found | `docker compose exec ollama ollama list`. Pull missing ones: `docker compose exec ollama ollama pull qwen2.5:7b-instruct`. The seeded `ai_models` all point at `qwen2.5:7b-instruct`. |
| Live turns take 1–2 minutes | The server has no GPU, so 7B models run on CPU. Expected; see [running.md](running.md#speed). |
| POS sign-in or tools fail | The `alayon-pos` stack must be up on :4000 (`docker ps`), and `POS_EMAIL`/`POS_PASSWORD`/`POS_STORE_ID` valid for it. The API reaches it through `host.docker.internal`. |
| `scripts/deploy.sh: line 1: $'\r': command not found` | The script was saved with Windows line endings. `.gitattributes` keeps `*.sh` LF; if you copied it by hand, run `sed -i 's/\r$//' scripts/deploy.sh`. |
| Disk full during build | `docker system prune -af` (removes unused images; volumes and data stay), then redeploy. |
| Deploy succeeded but nothing changed | Check you pushed to `dev` (`git log origin/dev -1`), and the run's Deploy step prints the commit it deployed. |

## Notes

- There is a second, older runner in `~/actions-runner` that belongs to the `alayon-pos` repo.
  It was started by hand (not a service), so it stops when the server reboots. To make it
  permanent: `cd ~/actions-runner && sudo ./svc.sh install alayon && sudo ./svc.sh start`
  (stop the hand-started one first).
- A self-hosted runner runs whatever the workflow says with the `alayon` user's Docker access.
  The repo is public: keep **Settings → Actions → General → Fork pull request workflows** on
  "Require approval for all outside collaborators", and never trigger this workflow on
  `pull_request`.
