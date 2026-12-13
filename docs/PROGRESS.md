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
