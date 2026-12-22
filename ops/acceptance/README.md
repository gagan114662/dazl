# Acceptance runner and proof receipts

`run-batch.mjs` runs each issue's own check after a deploy; `coverage.mjs` lists what a manifest covers. Proof receipts add
one record per acceptance criterion. They never post, close or deploy anything: the live-check gate
(`.github/scripts/live-check-gate.mjs`) and the human close are unchanged, and the report below is shadow only until its
output has matched reviewed cases. `--mode enforce` is not used before that.

## Writing a check's criteria

1. Read the issue's criteria with `node ops/acceptance/receipts.mjs report <issue-number> --repo <owner/repo>`; each row shows
   the criterion's `id` and `revision`. An item is its whole text (nested and continuation lines included); quoted-out,
   fenced and commented examples do not count.
2. In the manifest entry add `"criteria": [{ "id": "c1", "revision": "<12 hex>" }]` (strings only; the runner and the
   coverage inventory refuse the same lists). On an `evidenceOnly` entry, add `"complete": true` only to a criterion this
   check proves whole; the others stay supporting and never verify.
3. Pass `--receipts-out -` to `run-batch.mjs` (the production deploy workflow does) to print one `Proof receipt v1: {...}`
   log line per receipt, or `--receipts-out f.json`. Without the flag the runner reads and writes nothing for receipts.
   Collection is shadow work with its own time budget (`--receipts-budget-ms`, default 10000 for the whole batch, 3 s a read);
   it never changes a verdict. The site's `/api/health` is read before and after each declared check (no redirects); the
   receipt's revision is the commit it served both times, and none is made if they differ.

## Reading the report

`node ops/acceptance/receipts.mjs report <issue-number> --repo <owner/repo> --health https://dazl.ai --run-id <N> [--run-id <M>]` fetches every input itself with `gh api`: the issue, its events (the last reopen is the cutoff), its
comments and each deploy run's record and job log. It prints `ready`, `partial` or `blocked`, the missing criteria, why each
receipt was rejected and the `sources` the verdict is bound to. A receipt counts only for the criterion's current wording, on
production, at the served commit, observed after the last reopen, and from one of two sources: a "Proof receipt" line printed
by the acceptance step (`run-batch.mjs`) of a finished production deploy run and naming that run (scripted, several runs combine), or a maintainer's reviewer receipt on
a line of its own in an issue comment. If the reopen history cannot be read, nothing verifies.

An issue labelled `no-deploy` has nothing on production: its receipts are `repo` receipts whose revision is the main commit
that holds the deliverable; GitHub's compare API must say it is on `main`, and a production receipt does not count for it. `--health` accepts only `https://dazl.ai`.

## Close preparation

`--mode enforce --draft <file>` prints the existing close comment draft only when every criterion has an eligible receipt
and the draft passes the live-check gate's own content check (PASS line, evidence beside it) naming the verified commit;
otherwise it exits 1 and says why. Shadow (the default) changes nothing about how issues close.
