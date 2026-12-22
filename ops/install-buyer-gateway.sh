#!/usr/bin/env bash
# Install the buyer gateway (ops/hermes_buyer_gateway.py) from GitHub on any Linux machine with python3 (3.9 or newer, with venv)
# and curl. One command, nothing else needed from this repository:
#
#   curl -fsSL https://raw.githubusercontent.com/gagan114662/dazl/main/ops/install-buyer-gateway.sh | bash
#
# It downloads the files of one commit of main into ~/.local/share/dazl-buyer-gateway/releases/<commit>, makes a private python
# environment with aiohttp, creates a service token if there is none (printed nowhere: it lives in
# ~/.config/dazl-buyer-gateway/secrets.env, readable by you only) and starts the gateway on 127.0.0.1 as a systemd user service,
# its port held by a socket unit. Running it again installs the newest main next to the old release and switches to it, letting
# the calls the old one is running finish first (not the first time over a gateway installed without the socket unit: that one is
# stopped the old way, so run it then with no search running); the old release stays for a rollback.
# Settings (environment): DAZL_REF (branch or commit, default main), DAZL_GATEWAY_PORT (default 8901), DAZL_NO_SERVICE=1 (install
# and check only, do not touch systemd), DAZL_CLAUDE_CODE=1 and DAZL_CODEX_COMMAND (written to the service when set at install).
# Sign-ins are yours to make as the service user afterwards: `claude auth login` for the Claude plan; the ChatGPT plan is called as a
# separate user through DAZL_CODEX_COMMAND and is never run as the gateway's own user.
set -euo pipefail

repo="${DAZL_REPO:-gagan114662/dazl}"
ref="${DAZL_REF:-main}"
port="${DAZL_GATEWAY_PORT:-8901}"
base="${DAZL_INSTALL_HOME:-$HOME}"
root="$base/.local/share/dazl-buyer-gateway"
conf="$base/.config/dazl-buyer-gateway"

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing: $1" >&2; exit 1; }; }
need curl; need python3
python3 -c 'import sys, venv; assert sys.version_info >= (3, 9)' 2>/dev/null || { echo "python3 3.9 or newer with venv is required" >&2; exit 1; }

sha="$(curl -fsS -H 'Accept: application/vnd.github.sha' "https://api.github.com/repos/$repo/commits/$ref")"
case "$sha" in [0-9a-f]*) [ "${#sha}" -eq 40 ] || { echo "unexpected commit answer" >&2; exit 1; } ;; *) echo "unexpected commit answer" >&2; exit 1 ;; esac

release="$root/releases/$sha"
mkdir -p "$release/ops" "$conf"
for f in hermes_buyer_gateway.py free_buyer_sources.py; do
  curl -fsS "https://raw.githubusercontent.com/$repo/$sha/ops/$f" -o "$release/ops/$f.part"
  mv "$release/ops/$f.part" "$release/ops/$f"
done

if [ ! -x "$root/venv/bin/python" ]; then
  python3 -m venv "$root/venv"
  "$root/venv/bin/pip" install --quiet aiohttp
fi

if [ ! -f "$conf/secrets.env" ]; then
  umask 077
  printf 'DAZL_HERMES_GATEWAY_TOKEN=%s\n' "$(python3 -c 'import secrets; print(secrets.token_hex(32))')" > "$conf/secrets.env"
fi
chmod 600 "$conf/secrets.env"

ln -sfn "$release" "$root/current"

extra=""
[ -n "${DAZL_CLAUDE_CODE:-}" ] && extra="${extra}Environment=DAZL_CLAUDE_CODE=${DAZL_CLAUDE_CODE}
"
[ -n "${DAZL_CODEX_COMMAND:-}" ] && extra="${extra}Environment=DAZL_CODEX_TEST=1
Environment=\"DAZL_CODEX_COMMAND=${DAZL_CODEX_COMMAND}\"
"

# A restart must not cut a running call (#2124): systemd holds the port (the socket unit), so a question sent while the
# gateway restarts waits for the new process instead of being refused; KillMode=mixed sends the stop to the gateway alone,
# so the claude or codex run of a call in progress is not stopped under it; and the gateway gets longer than its own
# 120 s wait for running calls (DRAIN_MAX_S in ops/hermes_buyer_gateway.py) before systemd stops it by force.
socket_unit="[Unit]
Description=dazl buyer gateway port

[Socket]
ListenStream=127.0.0.1:$port

[Install]
WantedBy=sockets.target
"

unit="[Unit]
Description=dazl buyer gateway
After=network-online.target dazl-buyer-gateway.socket
Requires=dazl-buyer-gateway.socket

[Service]
EnvironmentFile=$conf/secrets.env
Environment=DAZL_GATEWAY_PORT=$port
${extra}ExecStart=$root/venv/bin/python $root/current/ops/hermes_buyer_gateway.py
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=150

[Install]
WantedBy=default.target
"

if [ "${DAZL_NO_SERVICE:-}" = "1" ] || ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then
  echo "installed $sha without a service. Start it with:"
  echo "  set -a; . $conf/secrets.env; set +a; DAZL_GATEWAY_PORT=$port $root/venv/bin/python $root/current/ops/hermes_buyer_gateway.py"
  exit 0
fi

mkdir -p "$base/.config/systemd/user"
printf '%s' "$socket_unit" > "$base/.config/systemd/user/dazl-buyer-gateway.socket"
printf '%s' "$unit" > "$base/.config/systemd/user/dazl-buyer-gateway.service"
systemctl --user daemon-reload
systemctl --user enable dazl-buyer-gateway.socket dazl-buyer-gateway.service >/dev/null 2>&1
if ! systemctl --user is-active --quiet dazl-buyer-gateway.socket; then
  # A gateway installed before the socket unit holds the port itself: it stops before the socket can take the port.
  systemctl --user stop dazl-buyer-gateway.service
  systemctl --user start dazl-buyer-gateway.socket
fi
systemctl --user restart dazl-buyer-gateway.service

set -a; . "$conf/secrets.env"; set +a
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS -H "Authorization: Bearer $DAZL_HERMES_GATEWAY_TOKEN" "http://127.0.0.1:$port/health" >/dev/null 2>&1; then
    echo "installed $sha; the gateway answers on 127.0.0.1:$port"
    exit 0
  fi
  sleep 1
done
echo "installed $sha but the gateway did not answer; read: journalctl --user -u dazl-buyer-gateway" >&2
exit 1
