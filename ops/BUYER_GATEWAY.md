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
## Restarts and stops

A gateway asked to stop (SIGTERM, which is how systemd stops it) finishes the calls it is running before it exits, so a restart
does not end a search in progress with no leads (#2124):

- `/health` keeps answering 200, with `"draining": true`, and the search bridge (`ops/transport_launcher.py`) keeps answering,
  including a search it is still working on when the calls are done.
- A new `/api/hermes/analyze` waits until the running calls are done, but no longer than until 10 s before its caller gives up
  (from `X-Dazl-Deadline-Ms`; its 15 s queue wait without one) or 10 s before the gateway's own wait below runs out. Then it
  gets 429 `gateway_refused`, the answer a full gateway gives. The app asks again about 2 s later, by then usually of the next
  process (not while the old one is still finishing a search on the launcher's bridge, below); if it is refused twice more it
  leaves that one question unanswered at no charge.
- Every answer to `/health`, a question or a search closes its connection, and the gateway waits for connections a caller
  kept open to close rather than closing them itself, since a question may already be on its way down one.
- All of this takes at most 120 s (`DRAIN_MAX_S`, the app's own wait for an answer); then it closes its ports and exits.
- Its ports stay served until it is done. Under the launcher, a slow search on the bridge therefore keeps the model port
  answering busy after the calls are done, and a question retried meanwhile can be skipped at no charge. A port closed
  earlier would leave such a question waiting at systemd's socket instead, where nothing can answer it busy before its
  caller gives up and counts it as possibly billed. The bridge takes new searches while stopping, so steady search traffic
  holds the launcher's stop to the full 120 s; searches still running then are cut, and the app drops those batches at no
  charge.

The unit that runs it must allow this. `install-buyer-gateway.sh` writes these settings; a hand-written unit needs them too:

- A socket unit holds the port (`ListenStream=127.0.0.1:<port>`) and the service `Requires=` it. A question sent while one
  process leaves and the next starts then waits for the next one instead of being refused. The gateway takes the socket systemd
  passes it by port number, so start it with the file's own main (`python hermes_buyer_gateway.py`, or
  `runpy.run_path(<file>, run_name='__main__')`) and `DAZL_GATEWAY_PORT`; a unit that calls `web.run_app` itself cannot use the
  socket and cuts running calls on stop.
- `KillMode=mixed`, so the stop reaches the gateway alone and not the `claude` or `codex` run of a call in progress.
- `TimeoutStopSec=150`, longer than `DRAIN_MAX_S`, before systemd stops it by force.
- `transport_launcher.py` and `hermes_buyer_gateway.py` from the same release: the launcher runs its two ports through the
  gateway's `serve`. Its socket unit lists both ports (a `ListenStream=` line each), so a search sent during a restart also
  waits for the next process.

The first install of these units over a gateway installed before them stops the old gateway the old way, cutting any call it
is running: run it when `/health` shows no call running (see below). Later installs and restarts let running calls finish.
To move the gateway to another port, stop both units (below) before installing with the new `DAZL_GATEWAY_PORT`: a running
socket unit keeps the old port, and the gateway refuses to start on a socket it was not configured for.

To stop a gateway, stop its units: `systemctl --user stop dazl-buyer-gateway.socket dazl-buyer-gateway.service` (without the
socket, the next question starts it again). Never stop it with `kill` or `pkill` by name: a gateway started through Hermes has
Hermes in its command line, so a kill aimed at Hermes processes stops it too, and SIGKILL cuts its running calls with nothing
logged by the gateway. Before planned work on the gateway host, `started` minus `finished` in `/health`'s `admission` is the
number of calls running.
