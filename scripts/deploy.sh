#!/usr/bin/env bash
# Pulls a branch, rebuilds the Docker images and restarts the stack.
# Run on the server, from anywhere:
#   bash ~/app/server/alayon/scripts/deploy.sh           # deploys dev
#   DEPLOY_BRANCH=main bash scripts/deploy.sh                    # another branch
# The GitHub Actions workflow .github/workflows/deploy-dev.yml runs this on every push to dev.
set -euo pipefail

DEPLOY_DIR="${DEPLOY_DIR:-$HOME/app/server/alayon}"
DEPLOY_BRANCH="${DEPLOY_BRANCH:-dev}"
REPO_URL="${REPO_URL:-https://github.com/bugtech-systems/alayon.git}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-300}"

log() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null || fail "docker is not installed"
docker compose version >/dev/null 2>&1 || fail "the docker compose plugin is missing"
docker info >/dev/null 2>&1 || fail "cannot talk to Docker: add $(id -un) to the docker group and log in again"

# 1. Get the code.
if [ ! -d "$DEPLOY_DIR/.git" ]; then
  log "Cloning $REPO_URL ($DEPLOY_BRANCH) into $DEPLOY_DIR"
  mkdir -p "$(dirname "$DEPLOY_DIR")" || fail "cannot create $(dirname "$DEPLOY_DIR"): run  sudo mkdir -p $(dirname "$DEPLOY_DIR") && sudo chown $(id -un): $(dirname "$DEPLOY_DIR")"
  git clone --branch "$DEPLOY_BRANCH" "$REPO_URL" "$DEPLOY_DIR"
fi
cd "$DEPLOY_DIR"

log "Pulling origin/$DEPLOY_BRANCH"
git fetch --prune origin "$DEPLOY_BRANCH"
# The server copy is deploy-only: local edits to tracked files are discarded.
# .env and other ignored files are kept.
git checkout -B "$DEPLOY_BRANCH" "origin/$DEPLOY_BRANCH"
git reset --hard "origin/$DEPLOY_BRANCH"
git log -1 --format='Deploying %h  %s  (%an, %ar)'

# 2. Check the configuration.
[ -f .env ] || fail "$DEPLOY_DIR/.env is missing. Copy .env.example to .env and fill it in (see docs/server-deploy.md)."
# A .env saved on Windows has CRLF endings, which end up inside the values (passwords, model names).
if grep -q $'' .env; then echo "Converting .env line endings to LF"; sed -i 's/$//' .env; fi
envval() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//'; }
for key in POSTGRES_PASSWORD APP_DB_PASSWORD JWT_SECRET STUDIO_ADMIN_PASSWORD; do
  [ -n "$(envval "$key")" ] || fail "$key is empty in .env"
done

# Shared database: with DB_HOST set to another Postgres container (the POS one), make sure it
# is running, has pgvector, and has the AI database. The API migrations do the rest.
DB_HOST_VAL=$(envval DB_HOST)
if [ -n "$DB_HOST_VAL" ] && [ "$DB_HOST_VAL" != db ]; then
  DB_NAME_VAL=$(envval DB_NAME); DB_NAME_VAL=${DB_NAME_VAL:-alayon_ai}
  log "Checking shared Postgres $DB_HOST_VAL (database $DB_NAME_VAL)"
  [ "$(docker inspect -f '{{.State.Running}}' "$DB_HOST_VAL" 2>/dev/null)" = true ] || fail "container $DB_HOST_VAL is not running (start the POS stack first)"
  pg() { docker exec -i "$DB_HOST_VAL" sh -c 'psql -U "$POSTGRES_USER" -d postgres -Atq'; }
  [ -n "$(echo "SELECT 1 FROM pg_available_extensions WHERE name = 'vector'" | pg)" ]     || fail "$DB_HOST_VAL has no pgvector. Build docker/postgres-pgvector and switch its image (docs/server-deploy.md)."
  if [ -z "$(echo "SELECT 1 FROM pg_database WHERE datname = '$DB_NAME_VAL'" | pg)" ]; then
    echo "creating database $DB_NAME_VAL"; echo "CREATE DATABASE \"$DB_NAME_VAL\"" | pg
  fi
fi

# 3. Build and start.
log "Building images"
docker compose build --pull

# With the ollama profile on (COMPOSE_PROFILES=ollama in .env), start Ollama first and
# pull any missing model, so the API's first-boot embedding has its models.
if docker compose config --services | grep -qx ollama; then
  log "Starting Ollama and checking models"
  docker compose up -d ollama
  for i in $(seq 1 30); do docker compose exec -T ollama ollama list >/dev/null 2>&1 && break; sleep 2; done
  have=$(docker compose exec -T ollama ollama list | awk 'NR>1 {print $1}')
  models=$(grep -E '^(CHAT_MODEL|CLASSIFY_MODEL|COMPOSE_MODEL|FALLBACK_MODEL|OLLAMA_CHAT_MODEL|EMBED_MODEL|OLLAMA_EMBED_MODEL)=' .env | cut -d= -f2- | tr -d '"'"'" | sort -u)
  for m in $models; do
    [ -z "$m" ] && continue
    case "$m" in *:*) want="$m" ;; *) want="$m:latest" ;; esac
    if printf '%s\n' "$have" | grep -qx "$want"; then echo "model $want present"
    else echo "pulling $want (first time can take a while)"; docker compose exec -T ollama ollama pull "$m" 2>&1 | tr '\r' '\n' | tail -n 2; fi
  done
fi

log "Starting the stack"
docker compose up -d --remove-orphans

# 4. Wait until every service with a health check is healthy.
log "Waiting for services to be healthy (up to ${HEALTH_TIMEOUT}s)"
deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
while :; do
  bad=""
  for id in $(docker compose ps -q); do
    state=$(docker inspect -f '{{.Name}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id")
    set -- $state
    if [ "$2" != "running" ] || { [ "$3" != "healthy" ] && [ "$3" != "none" ]; }; then bad="$bad ${1#/}($2/$3)"; fi
  done
  [ -z "$bad" ] && break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    docker compose ps
    docker compose logs --tail=80 api || true
    fail "not healthy in time:$bad"
  fi
  sleep 5
done

docker compose ps
log "Removing dangling images"
docker image prune -f >/dev/null

log "Deployed $(git rev-parse --short HEAD) from $DEPLOY_BRANCH"
