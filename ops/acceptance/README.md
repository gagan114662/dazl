# Acceptance runner and proof receipts

`run-batch.mjs` runs each issue's own check after a deploy; `coverage.mjs` lists what a manifest covers. Proof receipts add
one record per acceptance criterion. They never post, close or deploy anything: the live-check gate
(`.github/scripts/live-check-gate.mjs`) and the human close are unchanged, and the report below is shadow only until its
output has matched reviewed cases. `--mode enforce` is not used before that.

## Writing a check's criteria

1. Read the issue's `- [ ]` list with `node ops/acceptance/receipts.mjs report <issue.json> --events <events.json>`; each
   row shows the criterion's `id` and `revision`. Only the issue's own text counts (not quoted, fenced or commented examples).
2. In the manifest entry add `"criteria": [{ "id": "c1", "revision": "<12 hex>" }]`. On an `evidenceOnly` entry, add
   `"complete": true` only to a criterion this check proves whole; the others stay supporting and never verify.
3. Deploy runs print one `Proof receipt v1: {...}` log line per receipt (`run-batch.mjs --receipts-out -`); a file works too
   (`--receipts-out f.json`). Each receipt's
   revision is the commit the site served (`/api/health`) when the check passed, not the requested one.

## Reading the report

`node ops/acceptance/receipts.mjs report <issue.json> --events <events.json> --health https://dazl.ai [--comments c.json]
[--run-log run.log --run-id <N> --runs runs.json] [--main-commit <sha>]` reads GitHub's own issue, events, comments and
workflow-run records. It prints `ready`, `partial` or `blocked`, the missing criteria, and why each receipt was rejected.
A receipt counts only for the criterion's current wording, on production, at the served commit, observed after the last
reopen, from a maintainer's own comment line (`Proof receipt v1: {...}`) or from the recorded log of a finished production deploy run (`--run-log`, with that run's GitHub record in `--runs`; every line must name the run). Without `--receipts-out` the runner reads and writes nothing for receipts. With
no `--events` the reopen history is unread and nothing verifies.

An issue labelled `no-deploy` has nothing on production: its receipts are `repo` receipts whose revision is the main commit
that holds the deliverable (`--main-commit`), and a production receipt does not count for it.

## Close preparation

`--mode enforce --draft <file>` prints the existing close comment draft only when every criterion has an eligible receipt,
and exits 1 without it. Shadow (the default) changes nothing about how issues close.
