# Buyer gateway

The standalone installer provides the gateway's Codex route for the operator's ChatGPT plan (no API key). It does not
install the Hermes runtime needed for native Claude subscription access. Native Claude access still works on a gateway
configured with that runtime and a subscription sign-in.

## Install on any Linux machine

Needs python3 (3.9 or newer with venv), curl and, for a service, systemd with user services:

```
curl -fsSL https://raw.githubusercontent.com/gagan114662/dazl/main/ops/install-buyer-gateway.sh | bash
```

It installs the newest `main` under `~/.local/share/dazl-buyer-gateway/releases/<commit>`, creates a private python environment,
creates a service token in `~/.config/dazl-buyer-gateway/secrets.env` (readable by you only, never printed) and starts the gateway on
`127.0.0.1:8901`. Run it again to move to the newest `main`; the previous release stays beside it for a rollback.

Settings, as environment variables when you run the command: `DAZL_REF` (branch or commit), `DAZL_GATEWAY_PORT`, `DAZL_NO_SERVICE=1`
(install without systemd and print the start command), and `DAZL_CODEX_COMMAND` (how to run Codex as a separate user, for example
`sudo -n -H -u dazl-codex codex`). The ChatGPT plan is never called as the gateway's own user.

## Claude Code limits

The gateway requires one model dispatch per Claude completion. Claude Code 2.1.353 sends the requested `max_tokens`
with `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, and `CLAUDE_CODE_MAX_RETRIES=0` stops HTTP retries. It still sends more model requests
when a response ends at `max_tokens`, even with `--max-turns 1`. Stopping after those requests cannot protect the caller's reservation.

The gateway does not dispatch through an unverified CLI, even if an existing installation sets `DAZL_CLAUDE_CODE=1`.
No version is admitted yet. `GET /health` (with the token) reports `claude_code: false`; `plan_handover` still depends on
having native Claude subscription access and the Codex route. A gateway without native Claude access can still report
`codex_test: true` and accept the existing Codex-only transport.

To reproduce the CLI behavior without a sign-in or a model call, run the recorder against an installed Claude Code 2.1.353:

```sh
python3 ops/probe_claude_code_limits.py claude --expect replays
```

The output lists each Messages request and its cap, including for a structured answer. Without `--expect replays`, the probe
requires one dispatch in every case and rejects 2.1.353.

The native Claude route also requires zero retries before sending. A timeout or overload reaches the app instead of being
retried inside the gateway.
