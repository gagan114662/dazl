# Progress notes (kept by Ziggy; read this first after any context loss)

Definition of done: `docs/SPEC.md`. Nothing else counts. Update this file at every deploy and every decision.

## Brief (Quest, 2026-12-13 ~14:05 UTC) — replaces every earlier queue
1. `docs/SPEC.md` committed (done, 4049570e).
2. Build `web/scripts/acceptance.mts` FIRST: 10 spec searches + 2 random new pairs on prod, score each against the pass bar,
   run the send flow, save JSON to `bench/acceptance/<date>-<commit>.json`, post the table to Telegram. Run after every deploy.
   Post the baseline table before any more fixes.
3. Re-architect the search core: one research agent per company on the best model with real tools (search, fetch, headless
   browser), generous turn budget, free sources only, many companies in parallel. Delete regex/caps that fight it. Keep only
   the generic proof check (a "proof confirmed" lead has a quote actually found on the fetched page).
4. Models: product search/enrich/draft agents on claude-fable-5-2 (Gagan's subscription). Stagger parallel agents so the
   account rate limit (429 on 2026-12-12 13:05-15:00 UTC; the error gives no number) is not hit.
5. Sub-agents for parallel lanes; this file is the running plan.
6. Push to GitHub (gagan114662/dazl, branch `linear-pass`, tags `live-<sha8>`) before every deploy. Leave `main` alone
   (it has deploy workflows on push and is 220+ commits behind).

## Hard rules (from the spec and Gagan)
- Free sources only. No paid search APIs or data credits, ever. AI model usage is fine.
- No city, country, industry, company or example names in product code or prompts.
- Caps scale with the number of companies or live in config; none silently drop leads.
- Deploy rule: build on OVH, /api/health + one real search on OVH, copy to a NEW AWS release folder, health, switch the
  symlink, keep the previous release for rollback. (f9d57e25 went live without a gate search; do not repeat.)
- Quest will not send status pokes. Report with acceptance tables: one baseline, then one per deploy.

## State at 2026-12-13 14:10 UTC
- Live: `f9d57e25` on AWS port 3181; rollback `53657ae5` (3180). DB `/home/ubuntu/dazl-data/dazl-pr16.db` (SQLite).
- Committed, pushed, NOT deployed: `165a7ea9` per-search ceiling US$3.33 -> US$12.50 (+ in-place widening of the stored
  CHECK; rehearsed on a prod copy). At deploy set env `DAZL_SCAN_CAP_CAD=18.75`. Trial sign-ups are also held by
  `DAZL_TRIAL_SCAN_RESERVE_USD=0.75` (Gagan to decide whether public sign-ups get a full search on Dazl's key).
- Env raised today on live + rollback: daily budget 1800 (12-13, 12-14), default daily 66.65, QA per-search cap 100,
  site reads/day 1000, `SITECRAWL_MAX_SITES=500`, `SITECRAWL_CONCURRENCY=6`, `SCAN_POST_FINISH_BUDGET_MS=600000`.
- Ten-search run on prod (QA account) started 13:45: log `/var/tmp/prod-ten-f9d57e25.log` on aws-dazl, script
  `/var/tmp/ziggy-prod-ten.py`. First search (cleaning, Mississauga): 74 companies, 44 named, $13.62 at 24 min, still running.
- Sub-agent lanes started 13:30 from `2024843d`, one worktree each under `~/.hermes/cache/scratch/dazl-lane-<name>`:
  roles (AI-derived buyer roles, AI team-page reading), places (one geocoder, no city lists), transport (engine rotation,
  cache, headless-Chrome reader), drafts, sending (Gmail send + 2 follow-ups + reply inbox), ui. Review before merging.

## Measured facts worth keeping
- Named + verified contact is ~20-25% of companies (bar: 60%). Half the companies name nobody on pages we can read.
- Normal accounts got 3-8 companies per search (US$0.3-0.9 spent); only the exempt QA account got 90-130.
- The site crawl ran in a 90 s window and touched ~25 of 92 companies, naming nobody (window now 10 min).
- Free search is the throttle: 320 captcha blocks and 174 engine suspensions in 9 h on the OVH search service.
- Searches take 11-29 min (bar: under 15).
- GitHub `main` is the OLD code (234-line hermes-search.ts). Live code is `linear-pass`.
- The older engine in `runner.ts` after line ~2052 is not reached on prod (the lane returns first); its caps are dead code.

## Open questions for Gagan / Quest
- Which inboxes and which Gmail account does the send-flow test use (spec: Quest-controlled inboxes only)?
- Full searches for public trial sign-ups on Dazl's key: yes or no?
- Ziggy's own fallback model in Hermes config is an OpenAI model; Gagan's rule is Claude only. Remove it (then a 429 means
  silence until the limit resets) or keep it?

## 2026-12-13 14:20 UTC
- `web/scripts/acceptance.mts` built and pushed (7e452c24), pure scoring covered by `web/test/acceptance-score.test.ts`.
  Run: `ACCEPT_COOKIES=<cookie file>[,<second account>] ACCEPT_GRADER=<grader cmd> node --experimental-strip-types web/scripts/acceptance.mts`.
  The grader on OVH is `dazl-buyer-home-20261211/grader.sh` (a one-shot Hermes call). Not built into it yet: draft check, send flow.
- Baseline run started 14:18 on live `f9d57e25`, QA account, one search at a time (the product allows one search per account,
  so parallel needs a second test account: asked Quest). Log `~/.hermes/cache/scratch/acceptance-baseline.log`; JSON lands in
  `bench/acceptance/`. Case 1 reuses the search already running (job af48d222...).
- The earlier ten-search harness was stopped: six of its ten cases described a seller different from the spec's.
- Ziggy's reasoning effort set to `max` in Hermes config (was medium).
- First plumbing check on an old bakery search: dated reason with a working link = 1% (bar 80%). Leads carry no event date.
- After the cap raises, case 1 ran past 30 min and US$18 with 96 companies, 57 named. Depth up, speed down (bar: 15 min).
- Send-flow inboxes: from testdazl681@gmail.com to instinct114114@gmail.com and back. No real prospects.

## 2026-12-13 14:45 UTC — baseline restarted clean, two runners
- Quest's answers: second runner = gagan+dazlqa1932 (yes); public trial sign-ups stay on the small per-search reserve until the
  suite is green twice; Ziggy's OpenAI fallback removed (done with `hermes config unset fallback_providers`; on a 429 Ziggy now
  waits); dated reasons are a main lane alongside named contacts. Quest sends no status pokes: post tables only.
- Baseline run restarted 14:37 on live `f9d57e25` with TWO test accounts in parallel (cookie files `qa-cookies.json` and
  `qa2-cookies.json` in `dazl-buyer-home-20261211/`; the second account's session was made on the server and its id added to
  `DAZL_SEARCH_CAP_USD_BY_USER` in the live release env, live restarted with nothing in flight). All 12 cases run fresh.
  Log `~/.hermes/cache/scratch/acceptance-baseline.log`; a background waiter (`proc_ccb0c1acba31`) reports when it ends.
  ETA about 19:30-20:00 UTC (searches now take ~45 min each on the raised allowances).
- HARNESS ERROR FOUND: the QA account still carried the bakery test's saved "do not approach" list (restaurants, pubs, lounges,
  bars, cafes, caterers). Every search on that account since ~06:30 UTC today (Milton, Hamilton, the first Mississauga run) was
  told to leave those kinds out. Cleared; `acceptance.mts` now clears it on each test account before a run (106f9bc3).
- REGRESSION FOUND on live `f9d57e25`: an ordinary account's search fails with `spend_refused` and keeps nothing once its
  US$1.20 budget is used up (budget = 0.8 x DISCOVER_RESERVE_USD 1.5; the deeper per-company research now exhausts it; reaching
  the budget throws and fails the whole search). One such failure seen at 14:15 (account ...@fldubai.com). The named test
  accounts never hit it. Fix in lane `budget` (end normally at the limit and keep the leads; budget US$10). Not deployed.
- All product model calls in the buyer search go through the Hermes gateway on OVH (Gagan's subscription); the dollar figures
  are metered estimates, not card charges. Ziggy, the sub-agents and the product share one account rate limit.
- Lanes: drafts, sending, ui, transport finished (commits on their branches, reports pending delivery); roles, places running;
  new lanes started 14:40: `dated` (dated reason per company, verified on the fetched page) and `budget` (above).
  Worktrees `~/.hermes/cache/scratch/dazl-lane-<name>`; branches `lane-<name>`.
- To add to the search service after the transport lane merges: optional `time_range` per request and each result's published
  date (the dated lane needs it).
- To add to `acceptance.mts`: draft check; send flow (testdazl681's connected Gmail -> instinct114114@gmail.com and back);
  an independent check that a lead's date really is on its source page.
- Next build (after the baseline table): merge lanes after review, budget fix, product agents on claude-fable-5-2, env
  `DAZL_SCAN_CAP_CAD=18.75`. Gate: health + one real search on the candidate before the switch.

## 2026-12-13 15:50 UTC: owner order: US$10 for normal accounts NOW; rebuild lanes started
- Order (Gagan via Quest, 15:38): (1) every non-trial account gets US$10 per search now: config/DB change + migration, deploy
  with health + one real search from a NON-exempt account, post that account's company/named counts; (2) start the rebuild
  lanes with sub-agents (hardcoding removal + per-company research agent on the top model). Do not wait for the baseline.
- Baseline run HELD at 15:48 to open a deploy slot (prepare/switch never share the box with a running search; AWS had
  ~500 MB free with three app processes). Done on live f9d57e25 before the hold: case 1 `a7e1053cbd18d037a7821584`
  (account 1), case 2 `2fd85666aafc7a83528520ab` and case 3 `12864d2ef3320c0afcade283` (account 2). Case 4
  `bb054e15a966709b26261152` was cancelled one minute in (1 lead) and must be run again. RESUME after the switch with
  ACCEPT_JOBS=1=<id>,2=<id>,3=<id> (they are re-read and re-graded) and cases 4-12 fresh. Before resuming, fix
  acceptance.mts so a known job is read with the account that owns it (today a runner may pull the other account's job),
  and say in the table that cases 1-3 ran on f9d57e25. Measured: a search now takes 45-65 min end to end.
- What an account gets per search on live f9d57e25 (web/lib/scan/runner.ts runDiscoverLane): budget =
  min(DISCOVER_MAX_USD 10, 0.8 x reserve); reserve = min(DISCOVER_RESERVE_USD 1.5, room). Self-paid account (own AI key,
  funded_by 'user'): US$1.20, then the search FAILS with nothing kept. Free trial (no key): reserve
  DAZL_TRIAL_SCAN_RESERVE_USD 0.75 -> US$0.60. The two test accounts: named in DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS /
  DAZL_SEARCH_CAP_USD_BY_USER (:100), so no limit. Both test accounts are keyless, so "non-trial" = an account with its own key.
- Build for order (1) = linear-pass + lane-budget (search ends normally at its limit and keeps its leads; self-paid
  reserve 12.5 -> budget 10; trial unchanged) with env DAZL_SCAN_CAP_CAD=18.75. 165a7ea9 (ceiling 12.50 + stored bound
  widened in place + pg migration 0083) is already on linear-pass. Gate = one real search on the candidate from a new
  normal test account (own key, on no exemption list), then switch, then resume the baseline.
- Sub-agents running now (worktrees ~/.hermes/cache/scratch/dazl-lane-<name>, branches lane-<name>):
  budget `sa-0-f85bde48` (above); dated `sa-0-03101e14` (dated reason per company, proven on the fetched page);
  core `sa-0-53cb58b8` (new search core: one research agent per company on claude-fable-5-2 with search/fetch/Chrome tools,
  governor for rate limits, switch DAZL_COMPANY_AGENT=2, from c717e0ea); hard2 `sa-0-bf2e0d7a` (remaining place tables,
  NYC/London rules, trade words in title patterns and prompts, from c717e0ea).
- First-wave lanes (ui, drafts, sending, transport, roles, places) are merged on branch `integ` (worktree dazl-integ, head
  c717e0ea, tsc clean; focused tests were running at 15:38). NOT deployed. Needs before deploy: gateway redeploy for the new
  answer kinds (roles lane), post-finish window vs longer site reads (roles lane), bridge deploy (transport lane), Chrome
  reader install, review of each lane's diff.
- Owner decisions still open from the lanes: reply reading (Gmail connect asks send-only since #1603, so follow-ups and the
  inbox cannot work for new connections; needs gmail.readonly + policy change + Google verification); landing chips;
  published-address display limited to CA/GB.
- To check under "no paid data credits EVER": the live env still lists DAZL_PAID_VENDORS=zerobounce and keys for Apollo,
  TinyFish, ZeroBounce. Find out whether any is called on the live search path and switch it off.
- Queued lane: aidraft (worktree dazl-lane-aidraft exists): the first draft is a template that does not use the dated
  reason, its source or the title; make it AI-written and cited, under 120 words.

## 2026-12-13 16:05 UTC: facts found while preparing the US$10 deploy
- "Non-trial account" in the code = an account with a stored AI key (scan route: funded = hasKey ? 'user' : 'trial').
  Saving a key was switched off (PUT /api/settings/llm-key answers 410), so only the 26 accounts that already had one are
  self-paid; every other account is free-trial: 3 searches (TRIAL_SCANS_PER_ACCOUNT), US$0.75 reserve -> US$0.60 budget
  each, US$11.25 in total. Quest's decision (2) keeps trial sign-ups there until the suite is green twice. Paid plans
  (tenant_plans) do not change how a search is funded.
- With hermes search on, a search never reads the account's key (runner.ts ~1965), so the stored key is only the mark of
  a self-paid account.
- PROOF ACCOUNT for ordinary-account gates: test account `37a37b86...` (a testdazl681 alias, cookie on AWS
  /var/tmp/ziggy-normal-cookies.json, session ends ~21:40 UTC 12-13). Marked self-paid with a placeholder key row
  (last four "TEST", not a real key; remove with DELETE /api/settings/llm-key?vendor=anthropic). On no exemption list.
  Gate case added on AWS: `bookkeeping-austin-selfpaid` (same search as baseline case 3, which the exempt test account
  ran today: 105 companies, US$12.92).
- Every ordinary account also has its own AI windows: US$10 a day and US$100 a month by default
  (lib/llm/spend-pool.ts OWNER_DAY_DEFAULT_USD / OWNER_MONTH_DEFAULT_USD; env DAZL_OWNER_DAY_MAX_USD /
  DAZL_OWNER_MONTH_MAX_USD, ceilings 100 / 1000). A US$10 search uses the whole day. The candidate env must set
  DAZL_OWNER_DAY_MAX_USD=100 and DAZL_OWNER_MONTH_MAX_USD=1000 (covered by the owner's "at least 5x" approval), and a
  window refusal in mid-search must end the search with its leads (asked of lane budget).
- Cost per company on the raised research allowances (test account, live today): 136 companies US$24.35, 64 for
  US$12.19, 105 for US$12.92 -> US$0.12-0.19 a company. So US$10 buys about 50-80 companies, not 90-130. Matching the
  test account's counts needs about US$15-25 a search, or cheaper research. Raising past US$10 needs one more build
  (ceiling is US$12.50; DISCOVER_MAX_USD and the reserve are constants).
- Candidate env for the US$10 build = live env + DAZL_SCAN_CAP_CAD=18.75 + the two window settings; keep BOTH test
  accounts in DAZL_SEARCH_CAP_USD_BY_USER (patch-ship.py writes only the first) and compare every exemption list with
  the live .release.env before starting the candidate.
- Prod has the follow-up clock: a crontab line posts /api/internal/tick every 5 minutes; SEQUENCES_ENABLED=1,
  AUTOPILOT_ENABLED=1 (the sending lane could not check this).
- Ziggy's own setting: display.busy_input_mode interrupt -> steer (a message that arrives mid-task is folded in after the
  current step instead of cutting the task). Applies from the next gateway start; `/busy steer` in the chat applies at once.
- Owner link 16:00 (Anthropic, "Building always-on agents"): inbox with one worker, timers, memory files, permissions,
  outbox. Applied: the setting above; lane core keeps each company's research state behind one work-list interface so a
  durable version can resume after a restart. Later: durable work list + resume; outbox pacing for product emails.

## 2026-12-13 16:25 UTC: US$25 (not US$10), cheaper research lane, AWS box resize by Quest
- Quest 16:10: the normal-account budget is US$25 a search, in the current build; also make research cheaper where it does
  not cut quality (cache repeat lookups, skip companies already ruled out, cheaper model only for simple steps).
- Build = linear-pass: merge of lane-budget (b1b6bae0: a search that reaches its own budget, the per-search cap, the
  request's own limit or the account's day/month AI limit ends done with its companies; only those four refusals) + the
  US$25 change: a self-paid search is set aside the whole of its per-search cap and may spend 80% of it, so ONE setting
  decides it: DAZL_SCAN_CAP_CAD=46.875 (US$31.25 -> US$25). Code ceiling CAD 187.50 / US$125 (HARD_CAP_CAD), stored bound
  125 widened in place from 3.3334 or 12.5, pg migration 0084. Trial: unchanged (reserve ceiling 1.5; prod reserve 0.75
  -> US$0.60). Candidate env: live env + DAZL_SCAN_CAP_CAD=46.875 + DAZL_OWNER_DAY_MAX_USD=100 +
  DAZL_OWNER_MONTH_MAX_USD=1000 (both are the code ceilings: at US$25 that is 4 searches a day, 40 a month per account).
- Rehearse the stored-bound widening on a copy of the newest backup ON the AWS box before the candidate starts (the
  candidate's first start edits the live database's table definition).
- Where the money goes (three live searches today, claude-sonnet-4-6): research turns 86-92% (about 9 turns a company;
  input tokens re-sent every turn are four fifths of the cost), classifying result batches 8-13%. By outcome in one
  search: verified email 3.5 turns a company; LinkedIn only 8; no named person 9 (48 companies); evidence not verified 9.5
  (41); ruled-out companies 82 turns in total. Lane cost `sa-0-c5004c0e` (worktree dazl-lane-cost, from b1b6bae0):
  cache the growing turn text (several cache breakpoints, field `cache_breakpoints` in the gateway), share lookups across
  a search, stop a fruitless hunt only if nothing is lost, cheaper model for simple steps only where decisions match.
  Lane core was told to price the top model in the ledger and to build append-only turns with the same field.
- AWS: Ziggy has NO AWS access (no keys, CLI, instance role or console login). Box i-01f66c9c119a2114f, us-east-2c,
  account 048715026912, address 3.137.125.161 (kept across a stop/start on 12-10, so treated as fixed). Quest is resizing
  it t4g.small -> t4g.medium in the console (credits confirmed by Quest). Box went down ~16:20 UTC. Baseline and every
  AWS step are PAUSED until Quest says resume. After it is back: check instance type, public health x3, the two links
  from AWS to OVH (model gateway 127.0.0.1:48911, search bridge), services (dazl-prod@3181 enabled; @3180 the rollback is
  disabled and will not start by itself), then prepare the candidate.
- An old background ssh (`matrix-94bc2f43` worker) ended with the stop; it was not running a search.

## 2026-12-13 16:55 UTC: PROD DOWN (AWS box stopped and cannot be started). Standby on OVH
- What happened: Quest stopped the box in the console to resize it. AWS refuses ec2:StartInstances: a service control
  policy of the organisation's management account 966132822874 denies it for the Hold My Coffee login. The box is back on
  t4g.small, Elastic IP attached, state stopped. dazl.ai is down since ~16:20 UTC. Nothing Ziggy did; Ziggy has no AWS access.
- 966132822874 is Gagan's own "Dazl" AWS account (own sign-in page 966132822874.signin.aws.amazon.com/console, the Dazl
  login, not the Google sign-in that opens Hold My Coffee): session notes of 2026-12-02. The policy is seen and detached
  there: Organizations > AWS accounts > Hold My Coffee > Policies > Service control policies. AWS console work is Quest's.
- Data: the live database /home/ubuntu/dazl-data/dazl-pr16.db, the hourly local backups (/var/backups/dazl, last run 16:00)
  and the pre-deploy backups exist ONLY on that box's disk. No off-host copy was ever installed (ops/backup/README.md is
  the plan, never run). The env file (master key, Google sign-in secret, Stripe keys) is on the same disk. A stopped
  instance keeps its disk: nothing is lost, it is unreachable. OVH holds no copy (dazl-backup-20261201 is the old app).
- Standby on OVH (51.38.235.130), all under /home/ubuntu/dazl-standby:
  - release/ = the exact f9d57e25 production build (cand-source.tgz + cand-next.tgz, node_modules linked from
    dazl-buyer-home-source). bootcheck.sh proved it: starts in 2 s on an empty throwaway database with the network fence,
    /api/health 200 with commit f9d57e25, /api/ready 200, front page 200.
  - nginx site `dazl-standby` (port 80; names dazl.ai, www, staging): every address answers 503 + Retry-After with the
    "dazl is briefly offline" page (so Stripe/Google/uptime see "down, retry", nothing is swallowed); the certificate
    check path is served from /var/www/dazl-acme. Firewall: 80/tcp opened for it (ufw comment "dazl standby").
  - go-live-tls.sh --wait runs in the background (proc_b8417f1ea785): the moment dazl.ai points at OVH it gets the
    Let's Encrypt certificate and turns on https with the same holding page. It never touches DNS (owner only).
  - NOT done and not possible yet: real prod on OVH. Needs the database + env file from the AWS disk. With them:
    put the DB under dazl-standby/data, env beside it (paths, port, model gateway and search bridge are local on OVH),
    start `next start` on loopback, switch the nginx site from the holding page to the app, health, one read as QA.
- DNS today: dazl.ai, www, staging A -> 3.137.125.161 (DNS only, TTL 60 s), MX = Cloudflare Email Routing. Owner decides.
- When the box is back: health x3, instance type, the tunnels from OVH, services (dazl-prod@3181 enabled; @3180 rollback
  is disabled at boot), no search left `running`; then ASK Quest for an off-host copy (repo has the pull-over-ssh variant,
  ops/backup/dazl-offhost-pull.service) so one stopped box can never take the data with it again.
- Everything on AWS stays paused: baseline, candidate for the US$25 budget, proof search. Lanes (dated, core, cost) run on.
- Test batch on linear-pass (86 files): 986 pass, 11 fail in 7 files (discover-lane 1, hermes-spend-ledger 3,
  icp-from-site 1, icp-lossy-admission 1, legal-policy 1, scan-spend-cap-paths 3 inventory, scan-spend-cap-runner 1); tsc
  clean. To do before any candidate: run the same 7 files on f9d57e25 and fix every failure that is new.
