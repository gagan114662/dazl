# CI gates (Gagan, approved 2026-11-16)

1. **Pre-commit** (`.githooks/pre-commit`): eslint on staged files, then tsc (`npm run check:unused`).
   `npm ci` in `web/` turns the hooks on, unless a hooks path is already set (by hand: `git config core.hooksPath .githooks`).
   **Pre-push** (`.githooks/pre-push`): the lists a change must keep up to date (`npm run check:push`), for a pushed commit that
   changes `web/` or `.github/`.
2. **PR CI** (`web-ci.yml`, pull_request): lint plus only the tests affected by the changed files
   (`.github/scripts/affected-tests.mjs`) while a pull request is a draft, hard 20-minute budget per job. A pull request that is
   not a draft reports the required checks `test-sqlite`, `test-postgres` and `full-suite` under their own names on its own, with
   no label step, and runs `release-gate.yml` and `release-preflight.yml` in full. It also runs the test files it changes up to
   three times on a busy machine, within six minutes (`.github/scripts/overload-tests.mjs`; not the backup tests). Shared plumbing changes fall back to the full suite.
   The full tier (every ready pull request, a draft with `ready-to-merge` or `quest-approved`, every merge group, and every push to main)
   uses a separate job for selected backup tests (`backup-tests`, the files in `.github/ci/backup-tests.txt`) and shards per database
   (four on SQLite, six on Postgres). Shards are a share of measured seconds
   (`.github/ci/test-seconds.json`, `.github/scripts/shard-tests.mjs`), not of file names; re-measure with
   `.github/scripts/measure-test-seconds.mjs` when a shard runs well over its siblings. The [coverage plan](CI-COVERAGE.md)
   selects backup tests for their dependencies and conservatively for unclassified or shared changes. Selected tests run on ready
   or approved PRs; merge groups and main always run them. Drafts without an approval label defer them. A full run must finish in
   under 15 minutes. What ships in one batch: `docs/PROCESS.md`, "Batching".
   The quick `fast-pr` job leaves the backup tests out of its affected run (they take minutes each and hit its 20-minute limit); the backup job runs them.
   An over-budget run fails with "PR CI over the 20-minute budget"; open an optimization issue/lane for it.
   The no-closing-keywords check is unchanged.
3. **Post-merge** (`web-ci.yml`, push to main): the full suite on SQLite and Postgres. When both pass, the commit gets
   the `main-green` commit status and the `main-green` tag moves to it. Only green commits deploy. Red on main: fix forward.
4. **Prod deploy** (`prod-deploy.yml`, manual, input `sha`): first asks whether the commit can be deployed at all (`ops/release/ready.mjs`: green, built, with its check list, not already live), waiting up to 20 minutes for a build; refuses a commit without `main-green`; first releases the commit to staging with its own scripts (`deploy-prod.sh --staging <sha> --checks=<manifest>`, which prints `attempt=<id>`, then `--staged <sha> --checks=<manifest> --attempt=<id>` once those checks pass, which records the pass the production deploy needs) and runs the health check and `ops/acceptance/run-batch.mjs` there; only if they pass does it run
   the installer (`deploy-prod.sh <sha> --checks=<manifest> --attempt=<id>`, which runs the release's own `ops/prod/deploy-prod.sh`) on the box over SSH, which backs up the DB first, smoke-tests (pages + hydration)
   and rolls back automatically on failure; then a separate page smoke, then `ops/acceptance/run-batch.mjs` runs each issue's own check from the `manifest` input. Only issues whose own check passed get a PASS line; Quest closes only those
   batch's issues with "Quest live check (prod <sha>): PASS". Needs repo secrets PROD_SSH_KEY, PROD_HOST, PROD_USER,
   PROD_KNOWN_HOSTS (optional PROD_DEPLOY_CMD, default `sudo /usr/local/lib/dazl-prod/deploy-prod.sh`, the installer: it refuses a commit that is not on main or has no pass on staging).
   Optional repo variables PROD_DEPLOY_ROLE_ARN and PROD_SSH_GROUP_ID: when set, the job opens port 22 to its own
   runner for the run and closes it after (`ops/aws/prod-deploy-ssh-role.md`); unset, nothing changes.
   Staging's hold covers this run: the release renews it to 121 minutes before dazl.ai is switched, and to 40 minutes after the switch for
   the SSH cleanup and post-switch checks. Staging refuses a live commit whose receipt is pending, incomplete or unknown, and redeploys a
   complete receipt that names other scripts with the verified ones before its checks run. `docs/STAGING.md`, "Release receipts, redeploys and holds",
   has the detail.
