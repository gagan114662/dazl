# Deploying the Next.js app (web/) on the EC2 box

Run one Node process per release. The v2 deploy keeps the previous release running for rollback.

## Lead quality release review

Read the [root repository rules](../../AGENTS.md) before reviewing a discovery release. A healthy deploy is not proof of lead quality. Keep the old finder as the comparison baseline, replay recorded fixtures at no cost in PR checks, and release any change to the active finder only after approved evidence shows no regression with all holds intact.

## Env vars
Required (`/api/ready` answers 503 until every one is set and well-formed, so `ops/safe_launch.py` will not cut over without them):
- `DB_PATH` - SQLite file. On production this must resolve to the database v2 backs up (`PROD_DB`, default `/home/ubuntu/dazl-data/dazl-pr16.db`). Use a separate file for previews and staging.
- `DAZL_MASTER_KEY` - base64 of exactly 32 random bytes (`openssl rand -base64 32`). Encrypts customer API keys. Losing it makes stored keys unreadable. Do not rotate casually.
- `PUBLIC_BASE_URL` - https://dazl.ai
- `STRIPE_SECRET_KEY` - sk_test_ until you go live, then sk_live_
- `STRIPE_PRICE_PRO` - the Pro price ID (copy it from the Stripe dashboard)
- `STRIPE_WEBHOOK_SECRET` - whsec_ for https://dazl.ai/api/billing/webhook (or https://dazl.ai/api/stripe, the same handler)

The v2 deploy merges the live environment with the run file (`PROD_RUN_ENV`, default
`/srv/dazl-prod/dazl-pr16-run.env`) and writes the result to the new release's `.release.env`, the only env file
`ops/prod/run-release.sh` loads. Restarting a `dazl-prod@<port>` instance reloads that release's `.release.env`, not
the run file, so an edit to the run file reaches the app only with the next deploy.

Signed-in searches use `/app#new-search` even when a separate home page
sets `HOME_SEARCH_FORM=on`. See [search entry points](../lib/search-entry.ts).

Home's conversation (#2552, #2591 row 4) is off by default. `DAZL_TALK_ENABLED=1` makes signed-in Home one
conversation with dazl, with voice input where the browser offers speech recognition, and opens `POST /api/talk`.
Unset, Home keeps its search box and that route answers 404. The app reads it per request, so a restart applies it.

Account deletion (#359): `DAZL_TOMBSTONE_LEDGER` - an append-only file outside the database and backup directories (for example /var/lib/dazl-ledger/tombstones.jsonl, owned by the app user, which appends to it, and made append-only by root with `chattr +a`: `ops/backup/install-prod.sh` sets the flag, #1089); keep a copy off-host with the backups (set the same path as `DAZL_TOMBSTONE_LEDGER` in `/etc/dazl-backup/env` and create the file empty at provisioning: `ops/backup/offhost-copy.sh` then ships an encrypted copy after every backup and `dazl-backup-check` alerts when it lags). Unset = the settings page refuses account deletion (503); export still works. docs/TENANT-LIFECYCLE.md.
Optional: `OPS_ALERT_WEBHOOK_URL` (https; receives each scrubbed error record, throttled; see `lib/ops/errors.ts`), `SENTRY_DSN` (https; the same records as Sentry events, throttled; `SENTRY_ENVIRONMENT` optional), `DAZL_SCAN_SHARED_QUEUE` (`1` claims scans through the shared work queue, `lib/queue/scan-claimer.ts`, and kicks the scan runner every tick; default off, see docs/PLATFORM.md), `DAZL_DAILY_RUNS` (`1` makes every saved play repeat daily instead of weekly; default off, see docs/SCHEDULER.md), `SCAN_PER_TENANT_MAX` (1: with the shared queue on, how many of one tenant's scans run at once, 1 to 8), `SCAN_MAX_CONCURRENT` (3), `SCAN_RENDER_URL` and `SCAN_RENDER_TOKEN` (separate renderer container only), `DAZL_ANTHROPIC_MODEL`, `DAZL_OPENAI_MODEL`, `SCAN_STALE_RUNNING_S`, `SCAN_PAGE_TIMEOUT_MS`, `SCAN_LLM_TIMEOUT_MS`, `SCAN_MAX_AGE_DAYS`.
Not used in this release: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (Gmail is PR #13, separate).

## Deploying a prebuilt release (the box never builds)
The production box has 1.8 GB of RAM. **It must never run `npm ci`, tsc or `next build`**: on 2026-11-12 a deploy that built
on the box was OOM-killed during `next build` and dazl.ai answered 502 for about 6 minutes. Every release is built on GitHub
instead, and the box only downloads, verifies and unpacks it.
- **Build:** `.github/workflows/prod-prebuilt.yml` runs on every push to main, on a free GitHub-hosted arm64 runner (the
  box's architecture, Node 22), with production's public settings (`PUBLIC_BASE_URL=https://dazl.ai`, never
  `DAZL_ENV=staging`) and no secrets. It publishes `prod-next-<sha>.tgz` (`.next` + `.build-commit`),
  `prod-modules-<sha>.tgz` (`node_modules`) and, last, the manifest `prod-prebuilt-<sha>.json` (commit, arch, Node ABI,
  lockfile sha256, each archive's sha256, size and unpacked size) as assets of the `prod-prebuilt` prerelease, keeping the
  newest 5 commits. An older commit (a rollback beyond that): run the workflow by hand with `sha=<commit>`. That works
  for any commit on main, also one from before `ops/prod` existed: the manifest tool is taken from the workflow's own
  commit (a second checkout, `.prod-tools`), never from the commit being built.

### Install the release installer (the one step that needs root)

Install the production installer and runner and the fixed staging receiver and its helpers from the same commit.
The installer refuses an app commit that is not on `main` and unpacks its `ops/` folder under `/usr/local/lib/dazl-release/<sha>/`.
An app from before release-carried scripts uses the verified current bundle, but still needs a staging pass on its own build.
A live app put there by different scripts is redeployed when its receipt is complete; unknown build or script provenance is refused.
The staging hold covers promotion and stays in place for 40 minutes after cutover, including SSH cleanup and post-switch checks.

Run once as root from the top of a reviewed checkout protected from changes by other users, taking every file below from that one commit (the same commit gives the `<sha>` the block ends with, and the one any rollback copies back from). Compare any existing
scripts and unit with the reviewed files before replacing them, and keep a copy of every file the block below replaces or deletes, and note the ones that did not exist (for the
rollback of this install, below). Keep the run environment separate. Wait for any staging deploy to finish before replacing the
staging scripts. Install them before the production installer so the timer can recover a same-commit alternate release slot.
Use the matching fixture-988 package for release checks. Then, with `<sha>` the commit to start from:

```bash
(
  set -eu
  install -d -o root -g root -m 755 /usr/local/lib/dazl-staging /usr/local/lib/dazl-prod /etc/dazl-prod/ports
  install -o root -g root -m 755 ops/staging/deploy.sh ops/staging/pull-prebuilt.sh ops/staging/recovery_point.py \
    ops/staging/contain.py ops/carry-static.sh ops/health-smoke.mjs /usr/local/lib/dazl-staging/
  install -o root -g root -m 755 ops/release/installer.sh /usr/local/lib/dazl-prod/deploy-prod.sh
  install -o root -g root -m 755 ops/prod/run-release.sh /usr/local/lib/dazl-prod/run-release.sh
  install -o root -g root -m 644 'ops/prod/dazl-prod@.service' /etc/systemd/system/
  for old in pull-release.sh check-pages.py check-hydration.mjs check-bridge.py; do rm -f "/usr/local/lib/dazl-prod/$old"; done
  systemctl daemon-reload
  /usr/local/lib/dazl-prod/deploy-prod.sh --prepare <sha>
  ops/prod/check-installed.sh
)
```

`--prepare` unpacks the commit's scripts without releasing anything, so `--rollback` and `--status` have a release to
use. The first real run of a release's production scripts is its production deploy; staging only checks that they parse.

**Rollback of this install:** before restoring a staging driver that predates alternate slots, use the matching installed driver
until staging is serving from a plain commit-named release directory. Put the saved copies back: `deploy-prod.sh`, `run-release.sh` and the unit in
`/usr/local/lib/dazl-prod/` and `/etc/systemd/system/`, and `deploy.sh`, `pull-prebuilt.sh` and `recovery_point.py` in
`/usr/local/lib/dazl-staging/` (remove `contain.py`, `carry-static.sh` and `health-smoke.mjs` there only if they were not there
before). Also put back the helpers the block deletes from `/usr/local/lib/dazl-prod/` (`pull-release.sh`, `check-pages.py`,
`check-hydration.mjs`, `check-bridge.py`) from the copies you kept, and take the restored files from the same reviewed commit as
the scripts they came with, never from a newer one. For each of `contain.py`, `carry-static.sh` and `health-smoke.mjs` in `/usr/local/lib/dazl-staging/`, put back the copy you saved when one existed and remove the file when none did; the same goes for every other path the block writes, so each ends with its prior contents or its prior absence. Then `systemctl daemon-reload`. The releases already running keep serving; the installer's store under
`/usr/local/lib/dazl-release/` can stay. The #1083 migration (`ops/owner/migrate-prod-app-user-1083.sh`) installs and, on
`--rollback`, restores the same two production files; it is not a second bootstrap.

**Who does what:** the root commands above are the only part a person runs on the box. Dispatching the production
workflow and reading its result need no root and can be done by anyone allowed to run workflows.

**Require exit 0 from `ops/prod/check-installed.sh`.** With no arguments it compares the two installed files and the unit
template against the checkout by SHA-256. Look for three `installed = repo` lines. As root it also checks that
`dazl-prod`, the service unit's user, can read and execute `run-release.sh`. Stop on any mismatch or access error. The deploy separately checks
that the scripts and their parent directories are root-owned and protected against other users writing to them.
Use real files and directories. Symlinks and the old `legacy-v1` script are unsuitable.

The blue/green pair uses **:3104 and :3105**. Before starting the spare instance, v2 writes `DAZL_RELEASE` to
`/etc/dazl-prod/ports/<port>.conf`. The `dazl-prod@.service` template reads that file and runs
`/usr/local/lib/dazl-prod/run-release.sh %i` as `dazl-prod`. The runner loads the release's `.release.env` and starts
Next.js. Let v2 manage the instances, port files and boot settings.

### Serve page files ahead of the app (one-time, as root)

Next lists its page files once, when it starts, so a running release cannot serve files a newer or older release built.
After the new release has passed its local checks and before Caddy switches, the deploy adds the page files of the live
release and the new one to `/var/lib/dazl-static`, as the app user (root never reads the release folders). After the switch has
held it drops the files of older releases. Caddy serves that folder first and sends misses to the app, so a tab opened on either
version keeps working after a switch, and `--rollback` needs no restart, download or wait. The deploy refuses to start without the
folder, and refuses to switch unless `https://dazl.ai/_next/static/dazl-static-probe` answers with the value the publisher just wrote there. A page file whose name is already served with other bytes stops the deploy before anything is added.

```
install -d -o dazl-prod -g dazl-prod -m 755 /var/lib/dazl-static
```

(`dazl-prod` is the app user the service unit runs as, `PROD_APP_USER`; the web server only needs to read the folder, and the publisher sets world-readable modes itself.) Put the file server in its own file and add `import /etc/caddy/dazl-static.caddy` as a line of the dazl.ai site block, before
the `reverse_proxy localhost:<port>` line the deploy rewrites. The deploy's port reader stops at a closing brace, so the
braces must live in the imported file. Then `caddy validate` and reload:

```
# /etc/caddy/dazl-static.caddy
route /_next/static/* {
	file_server {
		root /var/lib/dazl-static
		pass_thru
	}
}
```

To undo, remove the `import` line and the folder; the deploy then stops at its first check until the folder is back.

### Deploy a reviewed release

The tools assume Caddy already routes dazl.ai to a running release. Verify the live port and current commit with
`/usr/local/lib/dazl-prod/deploy-prod.sh --status`. The app user needs write access to the database and its
directory for WAL files, read access to `/srv/dazl-prod/dazl-pr16-run.env` and a working Chromium for the form
checks. The run file contains plain `KEY=value` lines. Keep `DATABASE_URL` unset until the approved PostgreSQL cutover.

Verify the merged environment against the [launch readiness checks](../lib/ops/launch-checks.ts) before deployment.
Set a nonempty `SYSTEM_MAIL_FROM` and a valid `SYSTEM_MAIL_SMTP_URL` with a hostname and the `smtp://` or
`smtps://` scheme. Use the provider's submission port. Port 25 is rejected. The default is 465 for SMTPS or
`secure=true` and 587 otherwise. Keep credentials out of logs.
Account mail (sign-up confirmation, password reset, sign-in and email-change notices) is sent from `ACCOUNT_MAIL_FROM` when
it is set. Otherwise it uses `SYSTEM_MAIL_FROM` with the local part replaced by `account`, so
`dazl <leads@notify.dazl.ai>` becomes `dazl <account@notify.dazl.ai>`. It carries `Reply-To: support@dazl.ai` and a text and an
HTML part. Play alerts and the inbound mail relay keep `SYSTEM_MAIL_FROM`. The SMTP provider must accept the account
address as a sender: the sending domain must be verified for any local part, or the address verified on its own. Require the spare release to pass `/api/ready`.

Require a successful [release gate](#release-gate-before-every-production-deploy) **and** a successful
`main-green` commit status on the exact 40-character SHA. If either is missing or failed, stop.
Run the [production workflow](../../.github/workflows/prod-deploy.yml) for that SHA as described in
[CI gates](../../docs/CI-GATES.md). It verifies `main-green` before invoking the deployment script through
the ops door. Never use the script directly to bypass that check. Run only one deployment or rollback at a time.

1. V2 checks disk space for a backup and second release, keeping 3 GiB free by default. It takes an online SQLite
   backup, verifies integrity and retains three backups by default under `/var/lib/dazl-prod-backups`.
2. `pull-release.sh` verifies the manifest, architecture, Node ABI, archive sizes, hashes and build commit.
   The app user checks out the source, extracts the verified build, reuses modules when the lockfile matches,
   and runs `db:migrate`.
3. V2 starts the spare service, checks release identity, pages and form hydration, then switches Caddy. It checks
   the public site and any home-page bridge, watches the service for restarts, then checks routing again.
   After success it enables the live unit at boot and leaves the previous release running for rollback.
4. Check `--status` against `https://dazl.ai/api/health`. If a switch or automatic rollback could not be verified,
   keep both releases running and confirm the routing before retrying.

### Health probes

One rule decides whether an answer is ready: HTTP 200, a JSON object whose `ok` is true, and a full 40-hex `commit`
(`ops/health-judge-vectors.json`, version 1). `ops/health-smoke.mjs` holds it for the deploys and checks; the independent
probes (`ops/uptime/probe.mjs`, the off-host check, its AWS function, the capacity and live-check scripts) each carry a copy
so none depends on another's files, and each one's test runs every vector. Reading only which commit is serving stays separate.

Probes for a process manager or load balancer: liveness `/api/health/live` (no store touched); `/api/health` adds whether each configured database (SQLite, Postgres when `DATABASE_URL` is set) answers, 503 if not (`node ops/health-smoke.mjs http://127.0.0.1:<live-port> <sha>` exits 0 only when it is ok with that commit); readiness `/api/ready` (same as `/api/health/ready`: store, schema, scan queue). Deep health `/api/health/deep` (not read by any deploy; answered from a 15 s cache): 200 only when the store accepts a write, no scan is stuck in `running` past the reaper limit, and a model-provider credential is present and the provider has not refused the app's own key on its most recent real call (rejected key or no credit; `web/lib/ops/health-deep.ts`). The provider itself is asked only when `DAZL_HEALTH_MODEL_PROBE=anthropic` is set (off by default: one no-cost request at most every `DAZL_HEALTH_MODEL_PROBE_EVERY_S`, default 300 s); a 503 names the failing checks. Errors are JSON lines on stderr (`"level":"error"`) and each request is a JSON line on stdout (`"type":"request"`); both carry `request_id`, also returned to the client as the `x-request-id` response header. E.g. `journalctl -u <service> | grep '<request id>'`.

## Previews (each PR, before production)
- Every pull request touching `web/` runs `.github/workflows/web-preview.yml`. It builds the PR exactly as production builds it and starts it with a throwaway SQLite database and one signed-in test account. Then it:
  - screenshots every page at desktop and mobile width (`npm run preview:shots`), into the run's `preview-pr<N>-<sha>` artifact (`index.html` plus PNGs; open the PR's checks > web-preview > Summary > Artifacts);
  - runs the production smoke checks against the same build (`test:smoke`, `test:smoke:chunks`).
- It uses no secrets and no production config: the server runs under the test network fence, so nothing is scanned, sent or billed. Pages show a new account's empty state.

## Staging site

Use the [staging runbook](../../docs/STAGING.md) for staging.dazl.ai. It has its own prebuilt release,
environment and database. Keep production credentials and customer data out of staging.

## Error monitoring on the deployed app
Server errors (uncaught route/page/action errors, process crashes, scan runner crashes) are already recorded as scrubbed JSON lines on stderr. They reach a person only once a destination is set in the production env file: `SENTRY_DSN` (Sentry or GlitchTip project DSN) and/or `OPS_ALERT_WEBHOOK_URL` (e.g. a Slack incoming webhook), then restart. Both are currently unset; setting them is an owner/Instinct production change. `/api/ready` does not require them.

## Release gate (before every production deploy)
`.github/workflows/release-gate.yml` runs on every PR touching `web/` or `ops/` and on every push to main. Deploy only a main commit whose release-gate run is green:
- **browser**: the production build, then in Chromium every /app page (`test:smoke`), chunk-load recovery (`test:smoke:chunks`), the sign-in gate on every page (`test:smoke:auth`), two tenants with no cross-tenant data on any session GET route or page (`test:smoke:tenants`), and release identity plus readiness (`test:smoke:release`).
- **migrations**: `scripts/migration-gate.mts` fills a database with the previous release's own staging seed plus a stored API key, migrates it with this release (every previous row kept by key with every value; a migration that must rewrite values lists the table and column in `EXPECTED_CHANGES`), migrates again (schema and values unchanged), runs the previous release's migration on it (no value changed), and has each release's own code verify the demo password and decrypt the key. `scripts/rollback-start-check.mjs` then starts the previous release's production build on that database: `/api/ready` ok, the demo account signs in, its scans and leads read back, `/app/leads` renders.
- Its `release-<sha>` artifact is `release.json` (`ops/release-manifest.mjs write`): commit, Next `BUILD_ID`, the sha256 of every static file, the lockfile's sha256, PG migrations.

Check a release manifest against the exact build it describes. Use the live port reported by `--status` for the
local check, then verify the public site. The production prebuilt workflow and the release gate produce separate
builds. A manifest from another build of the same commit can have a different `BUILD_ID` and different chunk bytes.
For a production prebuilt, as the app user run `node ops/release-manifest.mjs write web release.json` from its unpacked release
directory and compare the commit and lockfile hash with CI before checking the served files.

- `node ops/release-manifest.mjs check release.json http://127.0.0.1:<live-port>`
- `node ops/release-manifest.mjs check release.json https://dazl.ai`

Exit 0 verifies the commit, static files and readiness. Keep the JSON result with the deploy report.

## Rollback

Run `/usr/local/lib/dazl-prod/deploy-prod.sh --rollback` as root through the ops door. It verifies the recorded
previous release before switching Caddy. Both releases share the database. A rollback changes routing only.
Check `--status` and public health afterward. Exit 3 means the rollback succeeded but the home-page bridge
check failed. Investigate the bridge instead of rolling back again. If the previous target is unavailable,
deploy the desired prebuilt commit through the usual release gate.

## Existing accounts and data
This app has its own users table (email, name, scrypt password hash). The old custom app has a different schema and also signs users in with Google, which has no password to move. There is no automatic migration: existing users would have to sign up again. If you want a one-off import of email and name for people with no data to keep, share a schema-only dump (no rows) of the old DB first.
