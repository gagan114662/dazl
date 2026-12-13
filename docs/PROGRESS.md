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
