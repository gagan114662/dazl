# NEVER-AGAIN

Read this first, at the start of every session (Claude Code, Hermes lanes, any builder). Each entry is a mistake that
already cost us: what happened, when, the rule, and how the rule is enforced. **Automated** means a script or CI job
stops the mistake on its own; **note-only** means only the reviewer stands in the way. A repeat of anything here is the
top escalation. Add an entry the same day a new mistake of this size happens, with its enforcement, and keep
`.github/scripts/never-again.test.mjs` passing (it checks every entry has these fields and every path cited exists).

Times are US Eastern unless marked Z.

## 1. Building on the production box

- **Mistake:** a deploy ran `npm ci` / `next build` on the dazl box (prod and staging share one 1.8 GB EC2 box). It ran
  out of memory and dazl.ai went down.
- **Date:** 2026-11-12 20:25 and 2026-11-13 ~09:12.
- **Rule:** nothing ever builds on the box. Builds happen on GitHub runners; the box only downloads, verifies and
  unpacks prebuilt artifacts.
- **Enforced by (automated):**
  - Production: `ops/prod/pull-release.sh` + `ops/prod/deploy-prod.sh` take the build from
    `.github/workflows/prod-prebuilt.yml`; `ops/prod/test_prod_prebuilt.py`
    (`test_the_deploy_script_contains_no_build_step`) fails if either script gains a build or install command.
  - Staging: `ops/staging/pull-prebuilt.sh` deploys the build from `.github/workflows/staging-prebuilt.yml`.
    `ops/staging/deploy.sh` now REFUSES its old default on-box build (what `dazl-staging-deploy.timer` or a hand run
    would do) before it fetches or changes anything. An empty `STAGING_BUILD` is refused like an unset one, and on
    the box the only `STAGING_BUILD` accepted is the prebuilt unpack step `pull-prebuilt.sh` passes; any other command
    (`npm ci`, `yarn`, `make build`, a wrapper script) is refused. Only the throwaway-machine e2e test may build, and never where a dazl box path exists.
    `docs/STAGING.md` installs and runs only the prebuilt units (a test keeps it from starting the refused ones).
  - `ops/test_never_again.py` tests that refusal and scans every deploy script (`ops/**/deploy*`, `ops/**/pull*`,
    systemd units) for build commands. It runs in `.github/workflows/release-preflight.yml` and
    `.github/workflows/never-again-gates.yml`.

## 2. Hand-run deploy with the wrong process mode (502)

- **Mistake:** a production deploy started the new release as a child of a plain `systemd-run` service, which killed
  it when the deploy exited: dazl.ai answered 502.
- **Date:** 2026-11-13 09:20 (14:20Z).
- **Rule:** one deploy script, no hand-run deploys. Every deploy runs a public smoke test and rolls back on its own.
- **Enforced by (partly automated):** `ops/prod/deploy-prod.sh` runs the health/smoke checks and switches back on
  failure, tested in `ops/prod/test_prod_prebuilt.py` (`test_rollback_*`). The v2 script that runs each release as its
  own supervised unit (`dazl-prod@<port>.service`) is installed on the box but is NOT in this repo yet, so "no hand-run
  deploys" is note-only until it is.

## 3. Closing issues on staging-only proof

- **Mistake:** issues were closed after a staging check (or a merged PR) while prod still showed the bug: #914, #915,
  #846, #847.
- **Date:** found 2026-11-13 (listed in the owner's brief that day).
- **Rule:** an issue closes only with a comment that has, on a line of its own, `Live check (prod 1a2b3c4d): PASS` and nothing
  after it - the deployed commit from https://dazl.ai/api/health (8 to 40 lowercase hex characters) in place of
  `1a2b3c4d`, which is only an example and is refused - and says what was checked on dazl.ai and what it showed.
- **Enforced by (automated):** `.github/workflows/live-check-gate.yml` runs on every `issues: closed` event and
  reopens the issue (first), then comments why, unless a repo owner/member/collaborator posted that line **with a real
  commit** ("prod staging", a placeholder or a branch name is refused), **with evidence beside it**, **as their own text**
  (not inside a quote - including the lines right after a `>` line - code, `<pre>`, or an HTML comment, so citing
  this rule does not count) and **after the issue was last reopened**. It decides
  on the issue as it is when the check runs, and anything it cannot read counts as no proof. Closing as "not planned"
  or "duplicate", or a `wontfix` / `duplicate` / `not-planned` label, is exempt. Logic and tests:
  `.github/scripts/live-check-gate.mjs`, `.github/scripts/live-check-gate.test.mjs`. Limit: the builder posts as the
  same GitHub account as the owner, so a false PASS comment would pass this gate. The backstop is a rule, not automated: the builder
  never posts it; the first mate, or for its own change the crewmate it hands it to, runs the live check and posts the
  line (`AGENTS.md`, step 3).

## 4. False "fixed" / "READY" claims

- **Mistake:** PRs and issues were reported fixed or READY when the claimed behaviour did not hold: #1079, #1124,
  #1125, #885.
- **Date:** 2026-11-12 to 2026-11-13 (PRs #1079, #1124, #1125; #885 earlier).
- **Rule:** no READY without the self-review/reviewer checklist output in the PR and a repro that fails before the fix
  and passes after it, at the exact head.
- **Enforced by (note-only):** the reviewer refuses to merge without it; `CLAUDE.md` requires the full-stop flow with the
  exact head SHA, commands and output. No CI job can tell a true claim from a false one.

## 5. Tests only on synthetic data

- **Mistake:** a fix passed its tests built on made-up input and still failed on real prod wording: #1117.
- **Date:** 2026-11-12.
- **Rule:** every fix includes at least one test built from real prod wording or data (anonymised where needed).
- **Enforced by (note-only):** reviewer checklist.

## 6. "Fixes #N" closing keywords

- **Mistake:** a PR body with a closing keyword auto-closed an issue at merge, before any live check (#569).
- **Date:** 2026-11-02.
- **Rule:** write `Refs #N`, never `Closes` / `Fixes` / `Resolves #N`.
- **Enforced by (automated, not required):** the `no-closing-keywords` job in `.github/workflows/acceptance-gate.yml`
  fails on any closing keyword in the PR body or commit messages, and `.github/workflows/live-check-gate.yml` reopens
  any issue a keyword closes anyway. Since 2026-12-25 `main` takes only pull requests with green `full-suite` and
  `static-quality` checks, with no bypass. This job is not one of them, so a red one does not block a merge by itself. Changing
  which checks are required is a repo-settings change for the owner.

## 7. A new route missing from the route manifests

- **Mistake:** a new API route (#1146, `GET /api/home/results`) was pushed without its manifest entries; CI went red
  late in review.
- **Date:** 2026-11-13.
- **Rule:** every new API route goes into `web/test/tenant-isolation-manifest.ts` and every route or page into
  `web/lib/ops/routes.ts`, in the same commit.
- **Enforced by (automated, not required):** `web/test/tenant-isolation-manifest.test.ts` ("the manifest lists exactly
  the route handlers that exist") and `web/test/request-log.test.ts` ("the route list matches the route files under
  app/") fail on any unlisted route or page; both run in `npm test` in `.github/workflows/web-ci.yml`. Same caveat as
  entry 6: not a required check.

## 8. Silent nights and lanes that die without a verdict

- **Mistake:** no update for 10 hours overnight; work lanes died without posting a verdict, and their issues sat
  untouched.
- **Date:** several nights up to 2026-11-13 (owner's brief, 2026-11-13 10:18).
- **Rule:** an update at least every 2 hours while work runs; a lane that ends without a verdict is re-handed at once.
- **Enforced by (note-only):** reviewer/coordinator operating rule, outside this repo.

## 9. Repeat of entry 3: an issue closed on a check seen only on staging

- **Mistake:** #848 was closed and reported as proven on prod, but the refusal it needed (the spend cap refusing a scan) had
  only been seen on staging. On dazl.ai the check showed reserves and no refusal. It was reopened the same evening.
- **Date:** 2026-11-13, closed 18:54Z, reopened 20:26Z.
- **Rule:** every acceptance criterion must be triggered on dazl.ai itself. "The same pattern is on prod" is not proof. A
  staging PASS never closes an issue.
- **Enforced by (partly automated):** `.github/workflows/live-check-gate.yml` reopens any issue closed without the prod
  line of entry 3, posted after the issue's last reopen (so the earlier comment on #848 no longer counts). Whether the
  criterion was really triggered on prod is still the verifier's judgement: the verifier brief keeps staging PASS and
  prod PASS apart, and the coordinator's own close guard (outside this repo) needs a dazl.ai ledger line as well.

## 10. A production secret printed in a lane's output

- **Mistake:** a lane listed the box's crontab, and the production tick secret was in it in plain text, so the secret
  ended up in the lane's output.
- **Date:** 2026-11-13.
- **Rule:** no secret is written inline in a crontab or a systemd unit. Secrets live in root-only files, and nobody lists
  a crontab, unit or env file unredacted. The ops door shows env keys, never values.
- **Enforced by (note-only):** operating rule for lanes and the coordinator. Nothing in this repo scans the box's crontab.

## 11. A paid test on production while work was on hold

- **Mistake:** a paid check ran on dazl.ai (the #848 cap check, about $0.04) while the owner had said to hold, before
  the owner's go-ahead.
- **Date:** 2026-11-13, about 20:30Z.
- **Rule:** no paid test on dazl.ai without the owner's explicit go. Since the owner's approval that day, paid live tests
  are allowed up to C$10 in total: every paid test posts its cost and the running total, and work stops to ask before
  passing C$10. A task that does not name its spend limit and the running total runs free checks only.
- **Enforced by (note-only):** the coordinator's task files name the limit and the running total; the reviewer checks
  that each paid test posted its cost. Nothing in this repo meters spend on tests.

## 12. New merges cancelling active main CI

- **Mistake:** successive main pushes cancelled active web CI and release gate runs in their shared concurrency groups. Deploys waited for a green main commit.
- **Date:** 2026-11-25.
- **Rule:** let active main runs finish and keep only the newest pending run per workflow. Pull requests still cancel stale runs.
- **Enforced by (automated):** `web/test/main-ci-concurrency-1895.test.ts` parses the workflows and checks their concurrency settings.

## 13. Full CI on routine pull requests exhausting the runner queue

- **Mistake:** full test and browser jobs ran on routine pull requests, delaying merge and deploy checks.
- **Date:** 2026-11-25.
- **Rule:** run lint, typecheck and affected unit tests on draft pull requests. Run the full suite for every pull request that is ready for review, drafts labelled `ready-to-merge` or `quest-approved`, the merge queue and main. The required `full-suite` check blocks merges until the full tier passes.
- **Enforced by (automated):** `web/test/pr-ci-tiers-1906.test.ts` checks the workflow triggers, required check names and deferral rules.

## 14. Host maintenance killing the search gateways mid-search

- **Mistake:** a clean-up session on the gateway host stopped Hermes services and force-killed both buyer gateways, twice
  in 30 seconds. A paying user's search was running on them; it ended with no leads (#2124). The gateways run through
  Hermes, so a kill aimed at Hermes processes matched them too. Even a plain `systemctl restart` cut running calls,
  because the gateway exited without waiting for them.
- **Date:** 2026-12-20 14:31Z and 14:31:36Z.
- **Rule:** on the gateway host, stop or restart a gateway only through its units (its socket and service), never with
  `kill` or `pkill` by name, and never SIGKILL one. A gateway asked to stop finishes the calls it is running before it
  exits; every unit that runs a gateway keeps the socket unit, `KillMode=mixed` and a stop timeout longer than the
  gateway's wait, as `ops/BUYER_GATEWAY.md` describes.
- **Enforced by (partly automated):** `ops/test_hermes_buyer_gateway.py` (`RestartDrain`, `StopHolding`) stops a gateway
  in the middle of a call and fails unless that call is answered, a question asked while it stops gets the busy answer
  before its caller gives up, and a question sent during the restart is answered by the next process.
  `ops/test_install_buyer_gateway.py` fails if the installed units lose the socket, `KillMode=mixed` or the stop timeout.
  Nothing on the host stops a kill sent from the same account: that part is note-only.

## 15. A required check that is green without doing its work

- **Mistake:** the browser, packaging and server-script checks waited for a label, and reported success after three seconds without it.
  Pull requests merged on that, and main broke afterwards: 35 of 152 failed runs on main from Oct 28 to Dec 26. One broken
  browser test stayed red on main for nine merges in a row.
- **Date:** 2026-11-15 to 2026-12-24.
- **Rule:** a check runs in full on every pull request that is ready for review. Only a draft, which cannot merge, may defer.
- **Enforced by (automated):** `web/test/pr-ci-tiers-1906.test.ts` reads every workflow and fails when a job defers its work on a ready
  pull request.

## 16. A deploy that could not have worked

- **Mistake:** 17 deploys were started for the version already live, or for a commit with no finished build or no green main. 16 more
  failed on a check that no longer matched the page it reads, or that could not start its browser, after the code was on main.
- **Date:** 2026-11-17 to 2026-12-24.
- **Rule:** ask whether a commit can be deployed before a server is touched, and run the deploy's own checks before the merge.
- **Enforced by (automated):** `ops/release/ready.mjs`, the first job of `.github/workflows/prod-deploy.yml`, tested by
  `.github/scripts/deploy-ready.test.mjs`; `web/test/smoke/release-checks.smoke.mjs` in `.github/workflows/release-gate.yml`.

## 17. A test that passes only on an idle machine

- **Mistake:** a test waited a fixed time, or limited how long something may take, and failed later on a busier runner in someone else's
  change: 19 of 152 failed runs on main, from ten tests. All but the sign-up timing test are fixed or gone.
- **Date:** 2026-10-28 to 2026-12-22.
- **Rule:** wait for the event, or pass the clock in. Never raise the limit to make it pass.
- **Enforced by (partly automated):** `.github/scripts/overload-tests.mjs` runs changed test files up to three times on a busy machine, within six minutes.
  Replayed on the old failures it caught three of the ten tests, so the reviewer looks for the rest. `web/test/helpers/until.ts` waits
  for the event.

## 18. A match reported as "no match" by the shell

- **Mistake:** `printf '%s\n' "$text" | grep -q WORD` under `set -o pipefail`. grep stops at its first match, the rest of the write fails,
  and the pipe counts as failed. The off-host backup installer reported a good restore as FAILED: three failed runs on main, read as a
  slow test. The owner's own run of the installer could have said the same.
- **Date:** 2026-11-26, 2026-12-07 and 2026-12-14.
- **Rule:** `[[ $text == *WORD* ]]`, or `grep -q WORD <<< "$text"`.
- **Enforced by (automated):** `.github/scripts/pipefail-grep.test.mjs` refuses a new one in any script or workflow.
