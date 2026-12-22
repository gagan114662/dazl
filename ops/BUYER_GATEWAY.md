# Buyer gateway

`ops/hermes_buyer_gateway.py` answers the app's model requests on the operator's own Claude and ChatGPT plans (no API key).

## Install on any Linux machine

Needs python3 (3.9 or newer with venv), curl and, for a service, systemd with user services:

```
curl -fsSL https://raw.githubusercontent.com/gagan114662/dazl/main/ops/install-buyer-gateway.sh | bash
```

It installs the newest `main` under `~/.local/share/dazl-buyer-gateway/releases/<commit>`, creates a private python environment,
creates a service token in `~/.config/dazl-buyer-gateway/secrets.env` (readable by you only, never printed) and starts the gateway on
`127.0.0.1:8901`. Run it again to move to the newest `main`; the previous release stays beside it for a rollback.

Settings, as environment variables when you run the command: `DAZL_REF` (branch or commit), `DAZL_GATEWAY_PORT`, `DAZL_NO_SERVICE=1`
(install without systemd and print the start command), `DAZL_CLAUDE_CODE=1` (call the Claude plan through Claude Code), and
`DAZL_CODEX_COMMAND` (how to run Codex as a separate user, for example `sudo -n -H -u dazl-codex codex`).

Sign in afterwards as the service user: `claude auth login` for the Claude plan. The ChatGPT plan is never called as the gateway's
own user. `GET /health` (with the token) reports `claude_code`, `codex_test`, `plan_handover` and when each plan is spent.
