# CI coverage plan and shadow audit

The versioned plan in `.github/scripts/ci-coverage-plan.mjs` delegates affected web tests to the existing `affected-tests.mjs` selector and selects the backup and Team jobs. It lists each changed path that caused a backup or Team selection, distinguishing direct dependencies from unclassified or shared paths. Changes outside the explicitly isolated hook, documentation and backup paths select both jobs conservatively. Backup test paths come from `.github/ci/backup-tests.txt`.

The web workflow uses the plan for the backup scope. The Team workflow uses it for the Team journey. The affected-test selector, tier and shard logic, required check names and cancellation policies remain in force. Backup tests remain deferred on draft pull requests; the Team journey runs for selected draft and ready pull requests and on merge groups. A manual Team dispatch still runs the journey.

To inspect a checkout with both revisions available:

```sh
node .github/scripts/ci-coverage-plan.mjs BASE_SHA HEAD_SHA
```

The shadow audit reads branch protection, effective branch rules, check runs and commit statuses through the signed-in GitHub CLI. It changes no settings and does not gate a merge. For a pull request, pass its current base and head SHAs, current tier (`draft` or `ready`), and pull request number:

```sh
node .github/scripts/ci-coverage-audit.mjs OWNER/REPO BASE_BRANCH BASE_SHA HEAD_SHA ready PR_NUMBER
```

For a merge group, use `merge-group` in place of `ready` and its current `gh-readonly-queue/...` ref in place of the pull request number. The audit verifies the pull request's current head, base and tier, or that the queue ref still names the given head. An optional final SHA reads a previous revision to distinguish stale evidence from missing or not-run checks. Without that SHA, absent evidence is reported as missing or not run, not presumed stale.

Each required context is matched to its configured GitHub App where specified. Selected Team and backup jobs are also checked when their tier requires them. The audit reports success only for a current successful result. It reports a CRM sandbox job as skipped as planned only when the observed skipped job belongs to the exact-head acceptance workflow from a pull-request event. This classification is not a test success and does not fail the audit. Missing, stale, neutral, ambiguous and other unexpectedly skipped evidence still fails the audit, as does an unreadable hosted contract. Deferred jobs are listed separately. The audit cannot prove that a successful job ran the correct test: inspect its workflow run and the plan's reasons as well.
