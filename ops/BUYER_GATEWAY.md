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

## When the gateway restarts during a search

A restart refuses connections for a short while. The app does not end the search on the first refused or dropped connection
(`web/lib/llm/gateway-outage.ts`, #2124): it polls `/health` and asks the lost step again with its own reservation once the gateway
answers. The wait is 90 seconds at most for each outage, shared by every question of one search, at most three outages per search
(`DAZL_GATEWAY_OUTAGE_WAIT_MS`, `0` turns it off). It applies on the operator's plans only (the Codex transport, or the Claude plan
with `subscription_auth`); a stalled answer is not a restart and is never asked again. A gateway that stays down longer ends the
research as before, keeping the companies already checked.
