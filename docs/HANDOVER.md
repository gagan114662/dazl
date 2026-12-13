# Dazl — Ziggy to Claude Duet

**13 December 2026 UTC · [gagan114662/dazl](https://github.com/gagan114662/dazl) · handover only.** No release, merge, production setting, DNS, customer action or new search was part of this transfer. The last outage note in [PROGRESS.md](PROGRESS.md#L193) is historical: AWS recovered. OVH did not take over the site.

## Start here

- **Serving dazl.ai:** `f9d57e253150a32ebee4ac532478ebd9c8397377`, tag [`live-f9d57e25`](https://github.com/gagan114662/dazl/tree/live-f9d57e25). The public health and readiness endpoints, AWS release pointer, running web directory and activation receipt agree. This commit is also an ancestor of `linear-pass`. The tag identifies the web release, not all OVH services.
- **Rollback:** `53657ae530ff19d8e418fc146eb50d8db6bbc04e`, tag `live-53657ae5`. Previous slot and files retained, but its service is now inactive and disabled. It is not a hot standby.
- **GitHub `main` at handoff inspection:** `2d15a896342f16953468474b6c22ed5ae6383b70`. Not the live branch. Separate PR [#2198](https://github.com/gagan114662/dazl/pull/2198) targets main; it was not created, updated or merged by this handover. Check its current state before reconciling histories.
- **Budget work:** [`linear-pass`](https://github.com/gagan114662/dazl/tree/linear-pass) at `bd8928714c2aa3164579452bcb8be7208b7ac857`. **Other work:** [`integ`](https://github.com/gagan114662/dazl/tree/integ) at `6e82a8b7d49fc3846811457f5de6ce06ab446617`. They diverge. Neither is a single finished release.
- **This document:** `handover/ziggy` is a documentation-only child of `linear-pass`. Its own commit is the tip containing this file, not the parent listed above. The full branch index is at the end. Use the `handover/lane-*` snapshots where present, not just the clean heads. A backup branch is not an instruction to merge it.

## What was in flight

| Work | Where to start | State at stop |
| --- | --- | --- |
| US$25 per ordinary search | `linear-pass`: `b1b6bae06` merged `lane-budget`; `6e2beccc2` is the US$25 change; `bd8928714` only adds notes. | **Not live.** Preserve checked companies at a known limit, but do not hide uncertain billing, invalid pricing or loss of the queue claim. The older `lane-budget` policy is not the final amount. The number is a product target, not a setting to apply during handover. |
| Core research | `lane-core` → `handover/lane-core`; `web/lib/search/company-agent/`, `web/lib/search/hermes-search.ts`, `ops/hermes_buyer_gateway.py` | Per-company model/tool loop, proof, work list, governor and scheduling. Gateway work committed separately; interrupted by provider rate limits. The WIP is not integrated or production-proven. Check model availability, budget accounting, backoff and effort before enabling anything. |
| Hardcoding removal | `lane-roles`, `lane-places` in `integ`; second pass `handover/lane-hard2` from `c717e0ead` | Partial. `lane-hard2` alone has none of the dirty edits. Check generic place-area inference, country handling and invented-place tests. Do not patch specific cities, verticals or company names into the product. |
| Dated reasons | `lane-dated`, forked at `106f9bc3b`; tip `7ec4ce38c` | Proof, storage, research and cards for relevant recent items. Requires a public page, quote, organisation match and evidenced date. Latest change rejects unrelated fresh items. Interrupted; no pass rate established. Review overlapping database-bound changes at `abfaa1ee7` against the budget branch. |
| Research cost | `handover/lane-cost` on `b1b6bae06` | Pricing, durable accounting and transcript/cache work. Rate-limited. Touches the same gateway and spend code as core. `lane-cost` alone predates the US$25 change. |
| Six-lane integration | `integ`, merge sequence through `c717e0ead`, wording test `6e82a8b7d` | UI, drafts, sending, transport, roles, places. Recheck manual resolutions in sequences and Gmail settings and the send-cap tests. Do not assume a proposed Chrome reader, SearXNG config or new gateway schema is running. |
| Backup / outage | Existing `ops/backup/` and `docs/RECOVERY.md`; incident log on `linear-pass` at `bd8928714`; OVH standby outside Git | No separate completed AWS→OVH backup branch, installation or verified recovery. Existing AWS→S3 path is distinct. Details below. |

**Budget gotcha.** Ordinary here means a search funded by a user's stored model key, not simply a paid plan. Trial admission is separate. The proposed search allowance is 80% of the reservation. Merging code alone does not set the intended allowance. Reconcile currency conversion, stored SQLite bounds, PostgreSQL migration `0084_scan_spend_cap_bound_125.sql` and the ledger before activation. Do not expand trial signup limits. See `web/app/api/scan/route.ts:237–287`, `web/lib/scan/runner.ts:1470–1488`, `web/lib/scan/spend-cap.ts:72–98` and the budget tests. Earlier US$10 notes are superseded.

## What is actually running

### AWS — customer site and staging

- SSH alias `aws-dazl` (from OVH); EC2, Ohio, `us-east-2c`, ARM64 Linux. The instance recovered after an AWS Organizations start restriction. SSH access does not imply console, IAM or billing authority. Do not stop or resize the instance on that assumption.
- Cloudflare authoritative DNS (`chloe.ns.cloudflare.com`, `plato.ns.cloudflare.com`). `dazl.ai`, `www.dazl.ai` and `staging.dazl.ai` resolved to the same AWS IPv4 address, `3.137.125.161`. Caddy owns HTTP and HTTPS. `/etc/caddy/Caddyfile` serves apex and www, imports `/etc/caddy/dazl-next-private-preview.caddy`, then proxies production to localhost:3181. Keep the staging and preview rules separate. OVH nginx is not the public app entry point.
- **systemd**, not PM2 or Docker, manages the observed AWS app. `dazl-prod@3181.service` is active and enabled. `/usr/local/lib/dazl-prod/run-release.sh` reads the port-specific release and starts Next.js in `/home/ubuntu/dazl-f9d57e25-prod/web`. `/home/ubuntu/dazl-current` points to that release root. Previous `/home/ubuntu/dazl-53657ae5-prod` is on slot 3180. `web/.build-commit` is the artifact identity. See `ops/prod/dazl-prod@.service` and `ops/prod/run-release.sh:1–20`.
- `dazl-staging.service` runs from `/srv/dazl-staging/current/web` on 3200; at inspection its symlink pointed into `/srv/dazl-staging-releases/` at the main revision above. The staging ops route is proxied to `dazl-ops.service` (`/opt/dazl-ops/opsd.py`, loopback 8899). `dazl-session-worker.service` uses `/opt/dazl-session-worker` on 3210; `dazl-session-worker@staging.service` uses its `staging` subdirectory on 8788. `dazl-inbound-mail.service` is a separate Python receiver on SMTP port 25. Listening does not imply MX delivery.
- **Production store:** SQLite `/home/ubuntu/dazl-data/dazl-pr16.db`, shared by release slots. Production health did not report PostgreSQL as configured. Do not copy a running bare DB file, use a staging database for production, or restore over the live file during a code rollback. At inspection the AWS root had about 3.8 GiB available and OVH about 5 GiB. Recheck before making an archive.

### OVH — source, builds and live search dependencies

- The two clones were `/home/ubuntu/dazl-build` (current worktrees) and `/home/ubuntu/dazl` (earlier review branches). The `linear-pass` checkout was `/home/ubuntu/.hermes/cache/scratch/dazl-linear`; linked worktrees were under the same scratch parent. Treat scratch as ephemeral. A folder called `dazl-next` here still used **this** GitHub repository. Do not confuse it with the separate Python rebuild.
- The four `ubuntu` user systemd units below are **live dependencies**, not Ziggy jobs. Do not turn them off to stop a benchmark. Unit files are under `/home/ubuntu/.config/systemd/user/`; installed code under `/home/ubuntu/dazl-buyer-releases/`. A web tag alone does not update them.

| Unit | Function and observed routing |
| --- | --- |
| `dazl-buyer-gateway.service` | Python transport launcher from release prefix `46ef81d8`, gateway path `4747fe09`. Local 48901 and search bridge 48903. The installed `ops/free_buyer_sources.py` matched the live web tag byte-for-byte, not necessarily its directory label. |
| `dazl-buyer-tunnel.service` | Reverse SSH: AWS loopback 18901 → OVH 48901 and AWS 18902 → OVH 48903. |
| `dazl-buyer-agent-gateway.service` | Separate Python research gateway, release prefix `16a2b0b6`, local 48911. |
| `dazl-buyer-agent-tunnel.service` | AWS loopback 48911 → OVH 48911 over reverse SSH. |

Docker `dazl-buyer-searx` serves SearXNG on OVH loopback 48902. `qm-dazl-core` and `qm-dazl-pg` were also present; these are not evidence that the public app uses that PostgreSQL instance. The standby directory `/home/ubuntu/dazl-standby/` contains the old emergency prep and holding-page materials. Its boot check used an **empty** isolated SQLite store. It is not a verified failover, backup or working production TLS endpoint. No DNS cutover occurred.

## Configuration map — paths and variable names only

Read the current slot, not an old shell export or a previous release. Presence is **not** proof that a vendor, feature, exemption or credential is usable. No settings are assigned here. Do not copy environment files, private keys, manifests with access material, cookies or account rows into Git, issue comments or chat.

1. `/etc/dazl-prod/ports/<port>.conf` → `DAZL_RELEASE` → that release's `.release.env` (mode 0600). The current file is `/home/ubuntu/dazl-current/.release.env`. Confirm the working directory of the unit's main process. The live link determines queue ownership; a missing or misread link is not a safe candidate configuration.
2. Production application names, excluding shell/npm bookkeeping:

   - `ACCOUNT_RETENTION_ENABLED`, `ADVANCED_CONNECTORS`, `ADVANCED_LINKEDIN`, `ADVANCED_WORKER_TOKEN`, `ADVANCED_WORKER_URL`, `ANTHROPIC_API_KEY`, `APOLLO_API_KEY`, `AUTOPILOT_ENABLED`, `AUTOPILOT_TICK_SECRET`
   - `BILLING_AVAILABLE`, `DAZL_BUYER_RESEARCH_AGENT`, `DAZL_COMMIT_SHA`, `DAZL_COMPANY_FIRST_TENANT_ID`, `DAZL_GROWTH_TENANT_ID`, `DAZL_HERMES_GATEWAY_TOKEN`, `DAZL_HERMES_SEARCH`, `DAZL_LIVE_LINK`, `DAZL_MASTER_KEY`
   - `DAZL_OSM_SOURCES`, `DAZL_PAID_VENDORS`, `DAZL_RUN_MAX_USD_USERS`, `DAZL_SCAN_HOURLY_QA_EXEMPT`, `DAZL_SCAN_SHARED_QUEUE`, `DAZL_SEARCH_CAP_USD_BY_USER`, `DAZL_SEARCH_RESEARCH_PARALLEL`, `DAZL_SOURCE_STATS`, `DAZL_SOURCE_STATS_USERS`
   - `DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS`, `DAZL_TOMBSTONE_LEDGER`, `DAZL_TRIAL_ACCOUNT_TOTAL_USD`, `DAZL_TRIAL_ANTHROPIC_KEY`, `DAZL_TRIAL_GLOBAL_DAILY_BY_DATE`, `DAZL_TRIAL_GLOBAL_DAILY_USD`, `DAZL_TRIAL_QA_EXEMPT`, `DAZL_TRIAL_SCAN_RESERVE_USD`, `DAZL_TRIAL_SITE_READS_PER_DAY`
   - `DAZL_TRIAL_SITE_READ_ALLOWLIST`, `DAZL_TRIAL_TINYFISH_FETCH_USD`, `DAZL_TRIAL_TINYFISH_SEARCH_USD`, `DB_PATH`, `FACEBOOK_SESSION_COOKIE`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `HERMES_GATEWAY_URL`, `HERMES_SEARCH_URL`
   - `HOME_SEARCH_FORM`, `INSTAGRAM_SESSION_COOKIE`, `JINA_READER_URL`, `LINKEDIN_SESSION_COOKIE`, `NEXT_PUBLIC_POSTHOG_HOST`, `NEXT_PUBLIC_POSTHOG_KEY`, `NODE_ENV`, `NODE_TLS_REJECT_UNAUTHORIZED`, `OPS_ALERT_WEBHOOK_URL`
   - `OUTREACH_TEST_TENANT_ID`, `PUBLIC_BASE_URL`, `REDDIT_SESSION_COOKIE`, `SCAN_POST_FINISH_BUDGET_MS`, `SEQUENCES_ENABLED`, `SITECRAWL_CONCURRENCY`, `SITECRAWL_ENABLED`, `SITECRAWL_MAX_SITES`, `STRIPE_PRICE_PRO`
   - `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `SYSTEM_MAIL_FROM`, `SYSTEM_MAIL_SMTP_URL`, `TINYFISH_API_KEY`, `TINYFISH_FETCHES_PER_SCAN`, `TINYFISH_SEARCHES_PER_SCAN`, `TINYFISH_TENANT_DAILY`, `X_QUERY_ID`
   - `X_SESSION_COOKIE`, `ZEROBOUNCE_API_KEY`, `csrftoken`, `ct0`, `datr`, `ds_user_id`, `li_at`, `reddit_session`, `xs`

3. Supporting files (AWS unless noted):

   - `/etc/dazl-backup/env`: `BACKUP_ALERT_EVERY_S`, `BACKUP_DIR`, `BACKUP_RETENTION`, `CONFIG_REQUIRED`, `DAZL_TOMBSTONE_LEDGER`, `DB_PATH`, `KEY_DRILL_REQUIRED`, `OFFHOST_AGE_RECIPIENTS`, `OFFHOST_DEST`, `OFFHOST_REQUIRED`, `OPS_ALERT_WEBHOOK_URL`, `RCLONE_TIMEOUT_S`, `RETAIN_LOCAL`, `RETAIN_OFFHOST_DAILY`, `RETAIN_OFFHOST_HOURLY`, `RETAIN_OFFHOST_WEEKLY`.
   - `/etc/dazl-backup/s3.env`: `AWS_ACCESS_KEY_ID`, `AWS_REGION`, `AWS_SECRET_ACCESS_KEY`.
   - `/etc/dazl-inbound-mail/env`: `INBOUND_BACKEND_KEY`, `SYSTEM_MAIL_FROM`, `SYSTEM_MAIL_SMTP_URL`.
   - `/etc/dazl-session-worker.env`: `ADVANCED_WORKER_TOKEN`, `HOST`, `PORT`.
   - `/etc/dazl-session-worker/staging.env`: `ADVANCED_WORKER_TOKEN`, `PORT`, `WORKER_HOST`.
   - `/etc/dazl-staging/env`: Same application-name set as above, excluding `ANTHROPIC_API_KEY`, `AUTOPILOT_ENABLED`, `BILLING_AVAILABLE`, `DAZL_BUYER_RESEARCH_AGENT`, `DAZL_COMMIT_SHA`, `DAZL_GROWTH_TENANT_ID`, `DAZL_HERMES_GATEWAY_TOKEN`, `DAZL_HERMES_SEARCH`, `DAZL_LIVE_LINK`, `DAZL_OSM_SOURCES`, `DAZL_PAID_VENDORS`, `DAZL_SCAN_HOURLY_QA_EXEMPT`, `DAZL_SCAN_SHARED_QUEUE`, `DAZL_SEARCH_CAP_USD_BY_USER`, `DAZL_SEARCH_RESEARCH_PARALLEL`, `DAZL_SOURCE_STATS`, `DAZL_SOURCE_STATS_USERS`, `DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS`, `DAZL_TOMBSTONE_LEDGER`, `DAZL_TRIAL_GLOBAL_DAILY_BY_DATE`, `DAZL_TRIAL_QA_EXEMPT`, `FACEBOOK_SESSION_COOKIE`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `HERMES_GATEWAY_URL`, `HERMES_SEARCH_URL`, `HOME_SEARCH_FORM`, `INSTAGRAM_SESSION_COOKIE`, `JINA_READER_URL`, `LINKEDIN_SESSION_COOKIE`, `NODE_ENV`, `NODE_TLS_REJECT_UNAUTHORIZED`, `REDDIT_SESSION_COOKIE`, `SCAN_POST_FINISH_BUDGET_MS`, `SEQUENCES_ENABLED`, `SITECRAWL_CONCURRENCY`, `SITECRAWL_MAX_SITES`, `TINYFISH_TENANT_DAILY`, `X_QUERY_ID`, `X_SESSION_COOKIE`, `csrftoken`, `ct0`, `datr`, `ds_user_id`, `li_at`, `reddit_session`, `xs`. Additional names: `AUDIT_RETENTION_DAYS`, `DAZL_ENV`, `DAZL_OWNER_MONTH_MAX_USD_USERS`, `DAZL_STAGING_FAKE_PDL`, `DAZL_STAGING_FAKE_REPLIES`, `DAZL_STAGING_FAKE_ZEROBOUNCE`, `DAZL_STAGING_TRIAL_NO_GOOGLE`, `EMAIL_GUESS_ENABLED`, `EMAIL_VERIFY_DAILY_CAP`, `GOOGLE_SIGNIN_CLIENT_ID`, `GOOGLE_SIGNIN_CLIENT_SECRET`, `LEAD_ENGINE`, `NEWS_SEARCH_ENABLED`, `NEXT_PUBLIC_SENTRY_DSN`, `OPENROUTER_API_KEY`, `OUTREACH_INBOX_FIXTURE`, `PROD_ENV_FILE`, `SENTRY_DSN`, `STAGING_DEMO_PASSWORD`.
   - `/var/lib/dazl-staging-deploy/release.env`: `DAZL_COMMIT_SHA`.
   - `/etc/dazl-ops/prod.env`: Same application-name set as above, excluding `DAZL_BUYER_RESEARCH_AGENT`, `DAZL_COMMIT_SHA`, `DAZL_HERMES_GATEWAY_TOKEN`, `DAZL_LIVE_LINK`, `DAZL_OSM_SOURCES`, `DAZL_SCAN_HOURLY_QA_EXEMPT`, `DAZL_SCAN_SHARED_QUEUE`, `DAZL_SEARCH_CAP_USD_BY_USER`, `DAZL_SEARCH_RESEARCH_PARALLEL`, `DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS`, `DAZL_TRIAL_GLOBAL_DAILY_BY_DATE`, `HERMES_GATEWAY_URL`, `SCAN_POST_FINISH_BUDGET_MS`, `SITECRAWL_CONCURRENCY`, `SITECRAWL_MAX_SITES`. Ops copy, not the live slot’s source of truth.
   - `/etc/dazl-ops/mail.env`: `SYSTEM_MAIL_FROM`, `SYSTEM_MAIL_SMTP_URL`.
   - `/etc/dazl-inbound-mail/config.json`: receiver routing, TLS and spool locations; `/etc/dazl-inbound-mail/enabled` controls the receiver. No routing contents are reproduced here.
   - OVH `/home/ubuntu/.config/dazl-buyer-gateway/secrets.env`: `DAZL_HERMES_GATEWAY_TOKEN`. Gateway units also reference `HERMES_HOME`.
4. Candidate-only names to review, not statements about active config: `DAZL_SCAN_CAP_CAD`, `DAZL_COMPANY_AGENT`, `DAZL_COMPANY_AGENT_MODEL`, `DAZL_COMPANY_AGENT_EFFORT`, `DAZL_COMPANY_AGENT_PARALLEL`, `DAZL_MODEL_MAX_IN_FLIGHT`, `DAZL_MODEL_BACKOFF_MS`, `DAZL_CHROME_READER_URL`. Check `web/lib/search/company-agent/config.ts` on `handover/lane-core`, not on the document branch.

## Backups, schedules and stand-down

**Correction to earlier incident assumptions:** AWS has more than local backups. At 17:02 UTC the systemd backup job reported success for encrypted **S3 database and tombstone ledger** uploads. The service journal recorded both age objects as successful. The local drill report passed the sidecar checksum, database integrity, restore-and-compare and unchanged-backup checks, with a key-related warning. That is not independent proof of downloading and decrypting the S3 copy or recovering production secrets. The S3 path checks the signed upload and object metadata; the uploader is not a restore credential (`ops/backup/offhost-copy.sh:5–21`).

- Hourly SQLite copies and sidecars: `/var/backups/dazl/`; local drill: `/var/backups/dazl/drill-report.json`. Installed entry point `/usr/local/lib/dazl-backup/prod-run.sh` dispatches into the live release, not an arbitrary checkout. Pre-release copies are separate: `/var/lib/dazl-prod-backups/buyer-<sha8>-<UTC>/` including `database.db`, rollback configuration and `receipt.json`. There are older copies under `/home/ubuntu/dazl-prod-backups/` too. Do not confuse an old OVH single-user database with this production store.
- Recovery references: [RECOVERY.md](RECOVERY.md), `ops/backup/README.md`, `ops/backup/restore-s3.sh`, `ops/backup/restore-offhost.sh`, `web/scripts/backup/recovery-drill.mts`. An actual recovery needs separate read access, the off-host decryption identity, the correct application master key and deletion-ledger replay. Verify in isolation with network/sending disabled; do not restore into production as a test.
- **Outstanding, not running:** the requested additional AWS→OVH encrypted DB **plus environment** backup, 14-day retention and weekly restore test. No confirmed first copy, recovery proof or matching installed schedule. The repository has offhost/config templates, not evidence that they are installed. No keys, backups or standby contents are in this handover.
- **Existing app automation, left intact:** AWS `dazl-backup.timer` hourly; `dazl-backup-check.timer` every 15 minutes; `dazl-uptime.timer` every minute; `dazl-staging-prebuilt.timer` every two minutes; `dazl-inbound-mail-cert.timer` daily. The AWS `ubuntu` crontab calls `/api/internal/tick` separately on production and staging every five minutes. These are service infrastructure, not handover workers. Do not replay ticks manually during inspection.
- **Ziggy stopped:** no delegated workers or acceptance runners; no active scan jobs in pending, queued, running or enriching states at inspection. All four Hermes jobs are paused: lane unblocker, ready-PR sweep, voice reporting and the one-off release retry. No active Ziggy search, deploy or backup timer was found on either host. No benchmark or TLS watcher was relaunched. The two gateways and their two tunnels remain in service by design.

## Email and approved test identities

- Account mail (verification, reset and notifications) goes through the system SMTP transport and outbox, not the customer's Gmail. See `web/lib/system-mail.ts:1–39` and `system_mail_outbox`. The apex MX records point to Cloudflare Email Routing (`route1`, `route2`, `route3` under `mx.cloudflare.net`). The AWS inbound receiver `/opt/dazl-inbound-mail/receiver.py` being active does **not** demonstrate a cutover or receipt of Gmail replies. See `ops/inbound-mail/README.md:15–78`.
- User outreach is tenant-scoped through the connected Gmail account. Connect and callback live under `/api/gmail/`; encrypted refresh material is in `gmail_accounts`. Current connect requests send access, not mailbox reading (`web/lib/gmail/oauth.ts:8–16,106–114`). Reading replies requires separate consent, an active account and read permission (`web/lib/outreach/reply-reading.ts`). Do not assume sending means reply sync is available. Do not expand consent, use a customer's credentials, or send to a prospect for a test.

| Test email | Purpose and observed exceptions |
| --- | --- |
| `testdazl681@gmail.com` | Primary gate/acceptance sender. Trial QA exemption and per-user search-cap override matched. Gmail marked active, no read grant. |
| `gagan+dazlqa1932@getfoolish.com` | Approved second acceptance runner. Same two matches; no connected Gmail row seen. |
| `testdazl681+p1095@gmail.com` | Non-exempt control for the ordinary funding path. Test-only placeholder key record per the progress notes. Not proof of a functioning customer key. No matching exemption found. |
| `instinct114114@gmail.com` | Controlled recipient/reply mailbox, matched the outreach test tenant. Gmail connection marked as needing reconnection. Not a search exemption. |

Trial exemption skips specified per-account, network and monthly gates, not the shared daily ceiling. The hourly exception is a separate list. Neither approved runner matched the separate hourly or no-daily-cap list in the running process. Check `web/lib/billing/trial-budget.ts:250–272,463`, `web/app/api/scan/route.ts:71–72,285–287` and `web/lib/scan/search-cap.ts`. Hold the send test to the primary sender and controlled recipient only; no message was sent in this handover.

## Release procedure for the next authorized operator — not run here

**Two paths exist.** The tracked `ops/prod/deploy-prod.sh` documents backup, prebuilt release, Caddy switch and rollback. `.github/workflows/prod-prebuilt.yml` builds on main; `.github/workflows/prod-deploy.yml` is a separate manual flow. The observed buyer release instead used **OVH-built artifacts and an AWS candidate port**. Do not mix the two procedures. Do not run any old ship file unchanged: it pins the old slots, can retire a candidate, embeds old overrides, and does not enforce the required OVH search gate.

Historical operator files on OVH: `/home/ubuntu/.hermes/cache/scratch/dazl-buyer-home-20261211/` (`make-ship2.py`, `patch-ship.py`, `test-candidate.sh`, `ship-f9d57e25.sh`, `candidate-f9d57e25.py`, `prepare-f9d57e25.py`, `activate-f9d57e25.py`). The generator expects a commit, a named gate case, a predicate on the case summary and optional post-switch case names. Its output is `ship-<sha8>.sh` and the matching candidate, prepare, worker and activate helpers. The test wrapper takes the commit, previous **private candidate** identifier or its no-candidate sentinel, then case names. The patch helper takes the short revision and QA identity; it can drop a second account override. Inspect rather than replay. These are **local historical aids**, not portable deploy scripts in this branch. Their directory includes private files; never publish it wholesale. AWS counterparts are under `/var/tmp/ziggy-prepare-<sha8>.py`, `/var/tmp/ziggy-agent-accept-<sha8>-worker.py` and `/var/tmp/ziggy-activate-<sha8>.py`.

1. **Pin.** Reconcile ownership with Duet, the current public `/api/health` and `/api/ready`, the live link, Caddy upstream, port config, process working directory, previous slot and GitHub. Start only from an approved, clean, pushed full SHA. Check active jobs before preparation and again before switching; no pending, queued, running or enriching search. Do not retire or overwrite the live or previous release. Never run two release controllers.
2. **Build and gate on OVH first.** The historical build checkout is `/home/ubuntu/.hermes/cache/scratch/dazl-buyer-home-source`. Verify the exact clean commit and lockfile, build the production Next.js app under `web/`, check `web/.build-commit` equals the full SHA. On an isolated OVH test port with test-only storage and real research sources, verify health/readiness and complete at least one real approved QA search on that exact build. Save the result, quality, duration and cost. No customer data or sends. **Stop before copying if missing or failing.** An empty-DB boot is insufficient. Verify the signed-in screens too.
3. **Package.** Archive tracked source at that commit as `cand-source.tgz`; package `web/.next` without its cache plus `web/.build-commit` as `cand-next.tgz`. Compute SHA-256 for both. The historical transfer targets on AWS are `/var/tmp/ziggy-contact-first-source.tgz` and `/var/tmp/ziggy-contact-first-next.tgz`. Serialize use of those paths. The prepare helper receives the full SHA and both checksums. Recheck hashes on AWS. Never transfer local env, a test DB or OVH native modules.
4. **Prepare a fresh slot.** Confirm unchanged public SHA, idle queue and adequate space (historical prepare requires more than 3 GiB). Take a SQLite online backup and require integrity success. Preserve Caddy and existing slot metadata in the private pre-release directory. Create a **new** `/home/ubuntu/dazl-<sha8>-prod`, extract both archives and recheck the build marker. The helper hard-links the previous AWS `web/node_modules` only where dependencies and ABI are compatible. Otherwise stop for suitable ARM64 artifacts. Never install into shared hard links. Copy release configuration privately on AWS, mode 0600, with only approved deltas. Compare both QA exemptions and caps; never log values. Use a vacant port with its own `/etc/dazl-prod/ports/<port>.conf`. Require the preparation receipt. Review schema compatibility and rollback before any migration.
5. **Test privately on AWS.** Start just the new `dazl-prod@<port>.service`. Require both loopback endpoints to return OK and the exact SHA. Confirm it runs from the new path and cannot claim ordinary jobs. Only the release selected by the link may run untagged searches; candidates take jobs tagged to their own build (`web/lib/ops/release-role.ts:1–26`). Run the approved case through that private port. Under `/var/lib/dazl-prod/agent-accept-<sha8>/`, compare `manifest.json` and `state.json` for the same SHA, a completed phase and **at least one genuine completed search passing the gate**. The historical `f9d57e25` state said complete with **zero** completed cases. That was a missed gate, not evidence of a pass.
6. **Switch only after approval and both gates.** Re-read the public baseline, link, port owner, no-work check, private health and readiness. The activation helper expects the full SHA on standard input. Change only the production upstream in a candidate copy of the Caddyfile, validate with the Caddyfile adapter, replace the `dazl-current` symlink atomically, replace the validated config, then reload Caddy. Preserve the previous release, original Caddyfile and previous slot. Do not change DNS. Verify public health immediately, then after additional 5- and 10-second waits, and public readiness with the exact commit; smoke-test home and sign-in. Verify the new service is enabled at boot and the old one is not the boot target. Read back `/var/lib/dazl-prod/buyer-release-<sha8>.json`, the process directory and the actual public revision. Keep a matching `live-<sha8>` tag. A wrapper exit code alone proves nothing.
7. **Rollback if a check fails.** First ensure the previous service is running from the retained release and passes loopback checks for the previous SHA; it may be inactive after a reboot. Restore the paired previous link and validated Caddy upstream, reload, reconcile boot enablement and verify public health and readiness against the previous SHA. Do not roll back the customer DB as part of a code switch. If schema compatibility is uncertain, halt and use the recovery runbook with the operator.
8. **Assess separately.** After a future authorized release, run the full product acceptance and send/UI checks. Do not use the single pre-switch case as product sign-off.

## Known failures and suggested order for Duet

1. **Protect recoverability before a risky change.** Establish independent off-host key and configuration recovery and an isolated restore drill. Local integrity, S3 upload and an empty-app boot are three different observations. Never redirect customers to an empty standby.
2. **Fix the ordinary-account regression before integrating the lanes.** The earlier ordinary search exhausted its budget and lost its results. In the last focused comparison, 986 tests passed and 11 failed across 86 files; TypeScript passed. One failure was new versus the live tag: `web/test/scan-spend-cap-runner.test.ts` (durable reservation before paid requests and staying inside the cap). Do not weaken the assertion. Recheck a non-exempt account as well as both QA accounts. These were historical results, not tests run for this handover.
3. **Reconcile the branches deliberately.** Review the budget migration against `lane-dated`, then the six-lane integration, then the core/cost/hardcoding WIP. Avoid treating the two gateway patches as independent. Verify that installed gateway schemas match the caller. Rate limits interrupted the core and cost workers; avoid unbounded retries. Use free discovery sources, no new paid data services or provider fallback without authorization. Keep evidence, tenancy, suppression and approval checks intact.
4. **Measure real results, not returned row counts.** The baseline stopped during London case 4. Cases 1–3 finished, but scoring was incomplete; case 4 lacked enrichment completion. Earlier searches often lacked a named decision-maker, a verified contact or a recent reason, and exceeded the time limit. No full pass. No acceptance job should resume automatically.
5. **Close the acceptance gaps.** [SPEC.md](SPEC.md) (`4049570e4`) is the bar. `web/scripts/acceptance.mts` (`7e452c24a`, later `106f9bc3b` and `1fa980086`) covers ten named searches and two random ones. It clears the test accounts’ saved exclusions, so never use customer sessions. `ACCEPT_JOBS` allows existing searches to be scored by the owning account; treat `ACCEPT_COOKIES` files as private. Results go to `bench/acceptance/`; never publish raw sessions or lead data. The harness writes the send flow and draft check as **not run** (`web/scripts/acceptance.mts:202–218,243–251`). The current send-only grant is not proof of reply capture. Verify consent and the complete controlled send, follow-up, reply and draft journey separately.

The bar per search is at least 30 real buyers, zero competitors, at least 60% named people with a suitable title, 60% verified work email or matching LinkedIn, 80% relevant reasons under 90 days old with working sources, and under 15 minutes. A guessed email is not verified. Grade the drafts, check the screens and require two consecutive full passes as defined in the spec. No customer outreach, release or spending authorization is implied by these notes.

## Branch and commit index

The handover preserved branch tips from both OVH clones, including the detached worktree, two stashes and earlier superseded local revisions. The branch names below link the clean history to the dirty work without overwriting its original index or checkout. Generated databases, screenshots, logs, session files, editor history and credentials are deliberately excluded. No `main` or tag was pushed. Each SHA below identifies a tip at transfer, not a claim that the code passed QA.

### Latest work and lane heads

| Branch | Git commit | Contents |
| --- | --- | --- |
| `linear-pass` | `bd8928714c2aa3164579452bcb8be7208b7ac857` | Latest budget branch. Last commit is the historical outage note, NOT a new release. |
| `integ` | `6e82a8b7d49fc3846811457f5de6ce06ab446617` | Six-lane merge (UI, drafts, sending, transport, roles, places) plus the Gmail send-count wording test. Not the cap branch. |
| `lane-budget` | `550c0d24e61c3f5a4a78c9ab02ef1bd57a8e3ad7` | Preserve companies at a known spending limit; earlier budget policy superseded on linear-pass. |
| `lane-core` | `072624fa209c13721c77a26a4d78812fb91f4ce5` | Completion gateway, model effort, concurrency, prompt caching and rate-limit errors. More source in the WIP branch below. |
| `lane-cost` | `b1b6bae06f064f9cbc9744b9c3da1f0875f1c2d7` | Base only: budget merge. The cost work is in handover/lane-cost. |
| `lane-dated` | `7ec4ce38c73220c422155fc81e9610150a08dd44` | Source-backed, offer-relevant dated reasons. Interrupted before release verification. |
| `lane-hard2` | `c717e0ead1d7eb6ae4c70c97644b0c0552d234fe` | Base only: six-lane integration. Use handover/lane-hard2 for the unfinished changes. |
| `lane-aidraft` | `c717e0ead1d7eb6ae4c70c97644b0c0552d234fe` | Same integration base; no additional AI-draft commit. See lane-drafts. |
| `lane-roles` | `98e06daf51576eba0402ac12827b12ad63e510eb` | Model-assisted buyer roles, place tags, team-page selection and people extraction with proof. |
| `lane-places` | `376a360e0d0305109cbb0bd4971fa7a273ce26bb` | Resolve submitted locations and judge place words in context. |
| `lane-transport` | `5bc38cf380ccd9ddf806b31837c8a52348d52dc0` | Fallback source and optional headless Chrome reader; search service config proposals, not a deployment. |
| `lane-drafts` | `2e95c7d17a31e2f52851b271ac93a1884bac315c` | Require the checked quote and the seller’s offer in generated drafts. |
| `lane-sending` | `0af51e9576f156c4d06e276a5b26f3415573f9df` | Stopped sequences, follow-up visibility, tenant-specific copy and send-limit wording. |
| `lane-ui` | `93eab93383f4fac8797dcf8d17b859e3d3c7a621` | Signed-in copy, empty states, example labels, list layout and settings fixes. |

### Working copies, detached checkout and stashes

| Branch | Git commit | Contents |
| --- | --- | --- |
| `handover/lane-core` | `56dc2773e10bacfc2af47221c329433fd7aa2023` | 21-file WIP on lane-core. Per-company agent, scheduler, tools, gateway, accounting and tests. |
| `handover/lane-cost` | `d221eafd555de8637fb8357251fb20ecc18c0368` | 9-file WIP on lane-cost. Cache-write pricing, provider/spend accounting, transcript reuse and tests. |
| `handover/lane-hard2` | `c7144953a965dae01d6e8cae58ee168a67bc7ffa` | 6-file WIP on lane-hard2. Generic place areas, resolver, countries and invented-geography tests. |
| `handover/lane-ui` | `70b0ac78fef295175ce7919c0cd4448efeaf438c` | UI audit seed and capture scripts only, on lane-ui. |
| `handover/dazl-next` | `bb525752e65d0de972e449feaf5a1b75149ac8b9` | Detached TypeScript checkout: search bridge relevance and organisation deduplication. Not a different repository. |
| `handover/owner-lookup` | `52cdf57928918a0a4f8f2880cfe38a2bc97e99f7` | Unshipped owner lookup stash plus its normally separate untracked test in the same checkout. |
| `handover/sitecrawl` | `9e53ad38c8c1193e4e5d25ee06c6c22a686ebb7f` | Existing sitecrawl stash from the older dates checkout; inspect against its first parent. |
| `handover/legacy` | `2cff356c8b0314afc200d960564ffcaa1e67feab` | Older Python prototype and deployment examples from the second clone, with credential defaults removed. Not the live app. |

### Earlier candidates and review branches

| Branch | Git commit | Contents |
| --- | --- | --- |
| `ziggy-cost-contact` | `8cc495280d7b92535ea4da97a58fd9c50ca9b3e5` | Earlier likely-email category, drafting and cost work. Likely is not verified. |
| `ziggy-ui-candidate` | `22481e69ad14998b651972ec455d33e6214a417d` | Earlier linked-draft and UI candidate; avoids product-name signatures. |
| `ziggy/buyer-intent-signed-in-home` | `416e86bb7d8042b667076bd7a89304d414cda10d` | Earlier buyer intent and owned-site evidence work. |
| `ziggy/link-features` | `22481e69ad14998b651972ec455d33e6214a417d` | Earlier link features; same tip as ziggy-ui-candidate. |
| `ziggy/signed-in-white-canvas` | `c161d7fdb4f4aeb1b1c61c34ec207fcf70ee8f60` | Earlier business form, site import and signed-in UI. |
| `ziggy/subscription-features` | `c161d7fdb4f4aeb1b1c61c34ec207fcf70ee8f60` | Earlier subscription work; same tip as the white-canvas branch. |
| `lane-d-fix` | `254168306517364e2ceed9d81bc2bb7d292b7899` | #1910 dated-review proof and verification. |
| `pr-1809` | `547bea726944f6d39ac458da6699f90ecdbc171e` | #1804 Gmail reconnect/disconnect review. |
| `pr-2047` | `01c9dbdf5dd7a5505d513275975ddbb9035143ac` | #1719 native-script team names and Unicode prose. |
| `pr-2051` | `f2a9a0c410eceea095d320a3ed7221b67d6903c2` | #2048 held-out benchmark cases / CI. |
| `pr-2051-full` | `de8dc778799a9f300448694eb95474ab8c41d8e1` | #2048 full CI snapshot. |
| `pr-2051-retry` | `2fa4f20c8b44c2cc267226a2d7444541e601bd2d` | #2048 SQLite CI retry. |
| `pr-2097` | `d4f8cae1b175e09a69e1cbe4924ac396c2d9c34e` | #2013 atomic scan quota admission. |
| `pr-2107` | `238da741b88c106e334e6bb4abaa9b17ede3f670` | #1718 email evidence checks. |
| `pr-2107-rebase` | `110e2722f94b38348ffe27d6ae22ab03b6b68e7f` | #1718 rebased proof checks. |
| `pr-2120` | `12b4e11290ca545fa0f0d3cc42757573228ec250` | Ready classification and counts. |
| `pr-2132-check` | `5ffac21746d8be09efdf8b5301fd7b2897985a3d` | #1710 abbreviation and title handling. |
| `pr2018` | `cdc47f25e29e040e78134dd3b47e3e5d8ee6f70c` | #1579 onboarding / trial work. |
| `pr2139` | `44f51af5766ca0ac1d149b2322834d8f44043842` | #349 saved offer mismatch warning. |
| `pr2157` | `2d3204ca02a04bb43d50c35fa145c94239fdc042` | #1710 posting opener length and wording. |
| `pr2160` | `d82bc7130460ab79198fce617143903d943c7963` | #2124 distinguish paid-step uncertainty and preserve leads. |
| `quest/2004-dates-subagent` | `7e1cb7a29dd75706c85b8498c2ddd1f3aa8a2efd` | Older dates branch with the local job-board geography fix. Fast-forward only. |

### Superseded local revisions — for recovery, not integration

| Branch | Git commit | Contents |
| --- | --- | --- |
| `handover/archive-75f1c0d3a` | `75f1c0d3af671367f33d9722e689ae96dd10e654` | Role and team-page work before rebase, including fixup. |
| `handover/archive-2f3cf660a` | `2f3cf660ab0519e35b6decba1b028b27311157f9` | Rival-kind filtering before amendment. |
| `handover/archive-1f57c60ac` | `1f57c60ac115f0cb9107dbecaa6814bc322b8fac` | Earlier Linear UI and settings revisions. |
| `handover/archive-eea5efe2d` | `eea5efe2df1e73d662d1e6594c022cd2e0bf0a6b` | Responsive lead UI cherry-pick. |
| `handover/archive-e712cd387` | `e712cd387cd513573899c0e24a59eb0b6865748d` | Superseded lead results UI revision. |
| `handover/archive-ef2a6a832` | `ef2a6a832a8557bd20dbdcf258bb51ae3121e99f` | Superseded lead results UI revision. |
| `handover/archive-45eb15ffc` | `45eb15ffcd8a964c98f921f41018db7308048fd3` | Superseded lead results UI revision. |
| `handover/archive-a45695578` | `a456955780357a46035622e0e9220e32fb62c3f8` | Superseded lead results UI revision. |
| `handover/archive-c72ac6f6f` | `c72ac6f6f136b5e1d23b3aeafcbf403be3510f20` | Superseded lead results UI revision. |
| `handover/archive-ed00f15e9` | `ed00f15e9b3c2d7fec7cd6eef6f4a91a376ba8fe` | Earlier hourly QA exemption. |
| `handover/archive-9db2a8fdd` | `9db2a8fddccc1d4aa2784363ebad403eb89f1434` | #2124 earlier uncertainty fix. |
| `handover/archive-ac56f4db9` | `ac56f4db9f910737d56c39fdd067e40d2710d608` | #1910 earlier dated-proof fix. |
| `handover/archive-14ed2b67b` | `14ed2b67befdc87325a39f7095463dd11d876c65` | Earlier SQLite CI retry. |
| `handover/archive-87eddd3dd` | `87eddd3dd6383d19328e4fb7486b5dbc4c1d4fbd` | Historical local merge into a detached checkout, not a write to main. |

### Already present on GitHub — not pushed again

| Branch | Git commit | Contents |
| --- | --- | --- |
| `fix/2131-jobboard-no-geo` | `4ae0395f67f542bcd63fd5f4ce2692b0aaeb6c14` | Job board geography. |
| `fix/smtp-off-natural-openers` | `c466b6586071e6a6698736d05a4a7707373dcc6f` | Email verification default and openers. |
| `quest/1895-ci-cancel` | `25709a59cff0ee4480d63a7a681b5bb8e702a65f` | CI cancellation rules. |
| `ziggy/1710-posting-opener` | `76b8f73fc7146880ea3c8e378b7a60cece066ae8` | Posting title copy. |
| `ziggy/1910-dated-review-fix` | `7c414b9744912ae886e01d6234f5c57a4871ba61` | Dated reviews. |
| `ziggy/1910-listed-posting` | `d0eb766653bed8c3f7e36d00ae752269e3b43404` | Listed postings; remote already ahead of the older local tip. |
| `ziggy/2124-stale-hold-no-lockout` | `0b366d4315c84f2a25b2a1f3b08a54e428b41139` | Stale accounting holds. |
