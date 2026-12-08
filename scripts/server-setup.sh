#!/usr/bin/env bash
# One-time server setup for the dev auto-deploy. Run it on the server as the deploy user
# (alayon), not as root. It asks for your sudo password.
#
#   bash server-setup.sh <RUNNER_TOKEN>
#
# Get <RUNNER_TOKEN> from GitHub: repo Settings > Actions > Runners > New self-hosted runner
# (the value after --token). It expires after one hour.
set -euo pipefail

TOKEN="${1:-}"
REPO_URL="https://github.com/bugtech-systems/alayon"
RUNNER_DIR="${RUNNER_DIR:-$HOME/actions-runner-alayon-pos-ai}"
RUNNER_NAME="${RUNNER_NAME:-alayon-pos-ai-server}"
APP_PARENT=/app/server
ME=$(id -un)

[ "$ME" != root ] || { echo "Run as the deploy user, not root."; exit 1; }
[ -n "$TOKEN" ] || { echo "usage: bash $0 <RUNNER_TOKEN>"; exit 1; }

echo "==> Creating $APP_PARENT owned by $ME"
sudo mkdir -p "$APP_PARENT"
sudo chown "$ME:$ME" /app "$APP_PARENT"

id -nG "$ME" | grep -qw docker || { echo "==> Adding $ME to the docker group"; sudo usermod -aG docker "$ME"; }

if [ ! -x "$RUNNER_DIR/config.sh" ]; then
  echo "==> Downloading the GitHub Actions runner into $RUNNER_DIR"
  mkdir -p "$RUNNER_DIR" && cd "$RUNNER_DIR"
  v=$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest | grep -oP '"tag_name":\s*"v\K[^"]+')
  curl -fsSL -o runner.tgz "https://github.com/actions/runner/releases/download/v$v/actions-runner-linux-x64-$v.tar.gz"
  tar xzf runner.tgz && rm runner.tgz
fi
cd "$RUNNER_DIR"

if [ -f .runner ]; then
  echo "==> Runner already registered ($(grep -o '"agentName": *"[^"]*"' .runner))"
else
  echo "==> Registering runner $RUNNER_NAME with label alayon-pos-ai"
  ./config.sh --unattended --url "$REPO_URL" --token "$TOKEN" \
    --name "$RUNNER_NAME" --labels alayon-pos-ai --work _work --replace
fi

echo "==> Installing the runner as a systemd service (starts on boot)"
sudo ./svc.sh install "$ME" || true
sudo ./svc.sh start
sudo ./svc.sh status | head -12 || true

echo
echo "Done. The runner shows as Idle under Settings > Actions > Runners."
