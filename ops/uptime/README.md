# Alerts and uptime for production (issue #1088)

Three free pieces. None needs a new account beyond a Telegram bot the operator already owns.

## 1. One alert destination: `OPS_ALERT_WEBHOOK_URL`

Every sender uses it: the app's error hook (`web/lib/ops/errors.ts`), the backup check, the scheduler check and the
uptime probe below. It is one https URL:

| destination | URL | what is sent |
|---|---|---|
| Telegram bot | `https://api.telegram.org/bot<token>/sendMessage?chat_id=<chat id>` | `{ chat_id, text }`: the alert as a short readable block |
| Slack-style webhook or a relay | any other https URL | the structured JSON plus a `text` summary |

The bot token is a secret: it goes into the env files below (mode 600), never into the repository, an issue or a log
(the senders log the HTTP status only). Get the chat id by sending the bot a message and reading
`https://api.telegram.org/bot<token>/getUpdates` once.

Where to set it (Hermes; the app picks it up at the next deploy, the timers at their next run):
- the app: `OPS_ALERT_WEBHOOK_URL=...` in the run env (`/home/ubuntu/dazl-pr16-run.env`), then deploy;
- the backup check: the line `OPS_ALERT_WEBHOOK_URL=...` in `/etc/dazl-backup/env`;
- the scheduler check: its unit's env file (`ops/scheduler/`);
- the uptime probe: `/etc/dazl-uptime/env` (the system install below) or `~/.config/dazl-uptime/env` (the user unit).

**Send a test alert** (one command; it probes nothing and does not touch the app). One message, "dazl test alert from
`<host>` ...: alerts reach this destination", must arrive; exit 1 and the reason in words when it does not:

```bash
sudo /usr/local/lib/dazl-uptime/send-test-alert.sh                    # the installed probe's destination (/etc/dazl-uptime/env)
ops/uptime/send-test-alert.sh ~/.config/dazl-uptime/env               # the user-unit install
OPS_ALERT_WEBHOOK_URL='<the URL>' ops/uptime/send-test-alert.sh -     # any machine with a checkout, no env file
```

`SENTRY_DSN` stays unset: it is a new external data destination and the owner has not confirmed it.

## 2. External uptime checks: `probe.mjs`

Runs every minute on a machine that is **not** the production box (the PC that already runs Hermes is fine): prod
health, the prod scheduler's own state, staging health and the two deep health addresses (2c). A check is DOWN after 2 failures in a row (about 2 minutes),
alerts once, reminds every hour while it stays down and says when it is back. Why not a hosted checker: Better Stack
and UptimeRobot are free too, but each is a new account and a new place that holds the alert destination; this is one
file on a machine we already run. If that machine is off, nothing watches: keep it on, or add a hosted checker later.

**Install as a system timer** (any Linux machine with systemd and Node 20+ on root's `PATH`; once, as root, from a
reviewed checkout):

```bash
sudo ops/uptime/install.sh                             # probe + unit + timer; creates an empty /etc/dazl-uptime/env (root, 600); enables the timer
sudoedit /etc/dazl-uptime/env                          # OPS_ALERT_WEBHOOK_URL=<the alert URL> (and, only to move or switch off the engine check, UPTIME_ENGINE_DEEP_URL: 2c)
sudo /usr/local/lib/dazl-uptime/send-test-alert.sh     # the test message arrives
systemctl list-timers dazl-uptime.timer                # next run within a minute
journalctl -u dazl-uptime.service -n 5                 # one JSON line per run: every check "up": true
```

The installer requires a readable `health-smoke.mjs` one directory above `install.sh`. It stops before copying files
or enabling the timer if it cannot read the judge. `ops/owner/install-downtime-alert.sh` packages both together.

The probe runs as a throwaway unprivileged user (`DynamicUser`) and reads public URLs only. Run `install.sh` again
after `probe.mjs` or `health-smoke.mjs` changes. It may be installed on the production box itself when there is no
second machine: it then still catches the app, Caddy, the certificate and DNS failing (it goes out to
`https://dazl.ai` and back), but **not the box being off or unreachable**, so a second machine or a hosted checker is
still wanted for that.

**Install as a user timer** (no root; a desktop or another server): the header of `dazl-uptime.service` (copy both `probe.mjs` and `health-smoke.mjs`, which it imports), or one cron line.

## 2b. Stalled workspaces (#1090)

`/api/health/scheduler` carries `stalls` (`web/lib/ops/stalls.ts`), counts only: `needs_reconnect` (mailboxes that
need the user to reconnect), `held_over_24h` (workspaces with autopilot on whose waiting first touches have all been
held for a day or more) and `scans_stuck` (scans still running past their deadline). They do not change that
endpoint's status. The probe's scheduler check reads them: while any is above zero it sends one alert ("work is
stalled for some workspaces: 2 mailbox(es) need reconnect, ..."), then one a day (`--stall-remind-s`, 86400) until all
are zero. Nothing to install beyond the probe; read them by hand with
`curl -s https://dazl.ai/api/health/scheduler | python3 -c 'import json,sys; print(json.load(sys.stdin)["stalls"])'`.

## 2c. Deep health: can a search really run? (dazl-qa#31)

The plain health checks answer ok while a search cannot run. Two deeper addresses say whether one can, and the probe
and the off-server check (`.github/workflows/offhost-uptime.yml`, jobs `deep-app` and `deep-engine`) now ask both:

| check | address | components |
|---|---|---|
| `prod-deep` | `https://dazl.ai/api/health/deep` | `db_write`, `scan_progress`, `provider_credential` |
| `engine-deep` | `https://api.dazl.ai/dazl/health/deep` (the lead engine) | `database`, `credential`, `workers` |

The alert names the component in plain words and says which kind of trouble it is. It never says "DOWN" (the plain
checks say that) and carries nothing from the answer but component names:

- `dazl prod-deep is RED: database write failed`, `... no scan has progressed (2 stuck past the limit)`,
  `... provider credential missing`, `... model provider refused the key`,
  `... model provider account is out of credit`, `dazl engine-deep is RED: engine workers not running`;
- `is SLOW (not confirmed red): no answer in 10000 ms`: the address did not answer in time, or the only failing
  components ran out of their own time. Level `warn`;
- `is UNREACHABLE: connection failed`; `is UNREADABLE: HTTP 502 and the answer is not a JSON object` (a proxy's page).

Counting is the probe's usual: nothing after one failure, one alert after 2 in a row, a reminder every hour, one
"GREEN again". While a check is already alerted, a component that newly turns red is told once more ("is now RED")
when two runs in a row saw it, each component at most once per outage. A check that stays SLOW is never called red:
its hourly reminder says how long it has lasted. The off-server check tries three times in a minute and keeps one
fact per job (was it red last run), so it tells a change of component only with its hourly reminder; when GitHub
cannot say how the last run ended, only the first run of an hour speaks.

**The engine's address** is `UPTIME_ENGINE_DEEP_URL` in the probe's env file (a second line beside
`OPS_ALERT_WEBHOOK_URL`), or `--engine-deep`; `UPTIME_ENGINE_DEEP_URL=off` switches that check off. For the
off-server check it is the repository variable `ENGINE_DEEP_HEALTH_URL` (`gh variable set ENGINE_DEEP_HEALTH_URL
--body off`). Each check is asked on its own: an engine that cannot be reached never hides the app's result, and a
value that is not an https address is told as that check's failure ("the engine address is not usable") while the
others still run. The address is printed in alerts and logs: never put a token or `user:password@` in it.

**Nothing is restarted.** A red deep check tells someone; whether it should also restart the app or the engine is
the owner's decision and is not built. **To take effect on the box, run `install.sh` again** (it copies `probe.mjs`;
the env file is kept): `node /usr/local/lib/dazl-uptime/probe.mjs --print-checks` then lists `prod-deep` and
`engine-deep`. The off-server check needs nothing: it runs from the default branch.

### What turns `provider_credential` red (dazl-qa#31, #32)

On 2026-12-08 the model account ran out of credit, no search could run, and this check stayed green: it only looked
for a key being present. It is now red in three cases (`web/lib/ops/health-deep.ts`):

| reason | when | words in the alert |
|---|---|---|
| `missing` | no operator key and no saved workspace key | provider credential missing |
| `refused` | the provider rejected the app's own key (401/403) | model provider refused the key |
| `out_of_credit` | the provider refused because the account cannot pay | model provider account is out of credit |

Where the last two come from:

1. **The app's real calls.** Every model call a scan, a draft or the free website read makes (the discovery lane
   included) records what the provider said about the key (`web/lib/ops/model-credential.ts`: a class and counts only,
   in the `work_queue_meta` table, written a couple of seconds after the call, never during it). The check is red
   when the operator's key (`trial` = a free scan, `platform` = outside a scan) is refused:
   - at once when the provider says the key is invalid or the account cannot pay (credit balance, billing, usage limit);
   - at the second refusal in a row when the provider refuses a permission (a 403 of its own);
   - never for a rate limit, an overloaded provider, a rejected request, or a 401/403 that is not the provider's own
     answer (a proxy's page).

   It stays red **until a call with that key succeeds**, or the refusal is 24 hours old with nothing newer: then it
   is not red and the answer's `note` says `last refused at <time>, not re-checked`. The answer carries one sentence,
   for example `the model provider refused the last 3 calls with the trial key: credit balance too low`.
   A paying customer's own saved key being refused is that customer's matter: it is counted (`calls.customer`) and
   never turns the check red.
2. **An optional no-cost check**, for when nothing is running. Off unless `DAZL_HEALTH_MODEL_PROBE=anthropic` is in the
   app's environment. Then the app asks the provider for its list of models (no tokens, no charge) at most once every
   `DAZL_HEALTH_MODEL_PROBE_EVERY_S` seconds (default 300, 60 to 3600), gives up after 1.5 s, and keeps the answer in
   between. An invalid key or an account that cannot pay is red; no answer, a rate limit, a server fault or a
   refused permission is `inconclusive` and never red. An ok answer also ends a rejected-key red from (1): the key is
   accepted now. It does not end an out-of-credit one.
   Not verified against the live provider: whether an account with **no credit** is refused on that request. If the
   provider still lists models for an empty account, only (1) shows the empty account.

After credit is added the check stays red until one real call succeeds (run one search) or 24 hours pass. After a
key is replaced it turns green at the next successful call, or at the no-cost check's next ok when that is on. The alert words above are in this probe and in `.github/workflows/offhost-uptime.yml`; a probe that has not
been installed again since (`ops/owner/install-downtime-alert.sh`) still tells it as RED, with the older words
`provider credential check failed`. The AWS check (`ops/offhost-aws/`) tells it as DOWN naming `provider_credential`.
None of the three treats it as SLOW.

## 2d. Proving on staging that a refused model key and a dead worker reach a person (dazl-qa#32)

Not done yet. These steps break staging on purpose; do them only on staging, with the owner's go-ahead, when nobody
is testing there. Staging's deep health is **not** one of the probe's default checks, so the probe is run by hand
against it with its own state file. Everything below needs a release that contains this change on staging
(`curl -s https://staging.dazl.ai/api/health` shows the commit).

Before starting:

1. On the box, check that alerts arrive and that a person reads that place:
   `sudo /usr/local/lib/dazl-uptime/send-test-alert.sh`. Ask the owner to confirm the test message was seen. Without
   this, nothing below proves anything.
2. `curl -s https://staging.dazl.ai/api/health/deep` answers 200 with `provider_credential.ok: true`. Note
   `checks.provider_credential.calls`.
3. The hand-run probe command used in every step (two runs a minute apart make one alert; the state file is new).
   `/etc/dazl-uptime/env` is the installed probe's own env file (root only), holding `OPS_ALERT_WEBHOOK_URL`:

   ```
   sudo sh -c 'set -a; . /etc/dazl-uptime/env; set +a; node /usr/local/lib/dazl-uptime/probe.mjs \
     --state /root/staging-proof.json --check staging-deep=https://staging.dazl.ai/api/health/deep=deep'
   ```

   The installed probe must be the one from this change to use the new words (`ops/owner/install-downtime-alert.sh`
   installs it again); an older one says `provider credential check failed` instead, still as RED.

### A. A refused model key

1. Save the current key's last 4 characters (the swap script prints them) so the right key can be put back.
2. Put a key the provider will refuse in place of staging's operator key:
   `DAZL_SSH_HOST=<box> ops/owner/swap-anthropic-key.sh staging` and paste a well-formed key that is not valid (a
   revoked one). The script restarts staging and keeps the old env file beside it as `.before-key-swap-<time>`.
3. Deep health is still green: nothing has called the provider yet. That is expected, and is what (2) above is for.
4. Start one free search on staging, signed in as the acceptance account. It ends failed with "key rejected".
5. Within about 20 s (the record is written 2 s after the call; the answer is cached 15 s)
   `curl -s https://staging.dazl.ai/api/health/deep` answers 503 with
   `"failing":["provider_credential"]`, `"reason":"refused"` and
   `"detail":"the model provider refused the last call with the trial key: key rejected"`. Check the answer has no
   part of the key in it.
6. Run the hand-run probe twice, a minute apart. The second run sends
   `dazl staging-deep is RED: model provider refused the key (...)`. Separately, the failed search itself sends one
   message through the app's own alert (`scan-failed:key_rejected`, dazl-qa#32) if staging's `OPS_ALERT_WEBHOOK_URL`
   is set. Record the time of the failed search and the time each message arrived: "within minutes" is the claim.
7. Put the real key back: copy the `.before-key-swap-<time>` file back over the env file and restart staging (the
   script's own undo), or run the swap script again with the real key.
8. Deep health is **still red**: it stays red until a call succeeds (or 24 hours pass). Start one free search; a
   few seconds after its first model call is answered, deep health answers 200 again. Run the probe once more: it sends `GREEN again`.
9. Optional, the no-cost check: add `DAZL_HEALTH_MODEL_PROBE=anthropic` to staging's env file, restart, repeat steps
   2 and 5 **without** starting a search. Deep health should turn red within 15 s of the first request after the
   restart, with `"probe":"key_rejected"`. Remove the setting afterwards unless the owner wants it kept.

Out of credit cannot be staged without an account that really has none; it is covered by tests only
(`web/test/model-credential.test.ts`, `web/test/model-credential-runner.test.ts`, `web/test/health-deep.test.ts`).

### B. A dead worker

A clean stop (`systemctl stop`) is not a dead worker: the process hands its search back to the queue and nothing is
stuck. The proof needs a process killed in the middle of a search.

1. Find which process runs searches on staging: `dazl-staging-worker.service` when `DAZL_SCAN_SHARED_QUEUE=1` is in
   staging's env file, else the app itself (`dazl-staging.service`). Check, do not assume.
2. Start one search on staging and wait until its status shows it running.
3. Kill that process hard: `sudo systemctl kill -s KILL dazl-staging-worker` (or `dazl-staging`). If systemd
   restarts it at once (`Restart=on-failure`), that is fine: the killed search's claim is still not renewed.
4. For about 3 minutes (the reaper's limit, `limit_s` in the answer, 195 s by default) nothing is red. After it,
   `curl -s https://staging.dazl.ai/api/health/deep` answers 503 with `"failing":["scan_progress"]` and `"stuck":1`,
   until something reads the search's status or the next tick runs the reaper, which ends it as `timeout`.
5. Two messages are expected; record which arrived and when:
   - from the hand-run probe (run it every minute from the kill): `dazl staging-deep is RED: no scan has progressed
     (1 stuck past the limit)`, only if two runs in a row see it stuck before the reaper ends the search. Do not open
     the search's page meanwhile: a status read runs the reaper;
   - from the app, when the reaper ends the search: one `scan-failed:timeout` alert (dazl-qa#32, #2181).
   If only the second arrives, say so: the window in which deep health shows a stuck search can be shorter than two
   probe runs, and that is a finding about the probe's counting, not a pass.
6. `systemctl is-active dazl-staging dazl-staging-worker`; start whatever is not running. Deep health answers 200.

What these steps do not show: production. The production probe and the AWS check ask production's deep health every
minute and need no hand run, but neither has yet been seen sending a real alert.

## 3. Server-action probes

Bots POST requests with a `Next-Action` header at every path. The app has no server actions, so `web/proxy.ts` answers
them with a plain 400 and one request-log line; before, each one printed a "Failed to find Server Action" stack trace
in the prod log (706 in 41 h). Nothing to configure.
