# Acceptance runner and proof receipts

`run-batch.mjs` runs each issue's own check after a deploy; `coverage.mjs` lists what a manifest covers. Proof receipts add
one record per acceptance criterion. They never post, close or deploy anything: the live-check gate
(`.github/scripts/live-check-gate.mjs`) and the human close are unchanged, and the report below is shadow only until its
output has matched reviewed cases. `--mode enforce` is not used before that.

## Writing a check's criteria

1. Read the issue's criteria with `node ops/acceptance/receipts.mjs report <issue-number> --repo <owner/repo>`; each row shows
   the criterion's `id` and `revision`. An item is its whole text (nested lines, lazy continuation and indented paragraphs after a blank
   line included; spaces inside inline code count, other whitespace reflows freely); quoted, fenced and commented examples do not count.
2. In the manifest entry add `"criteria": [{ "id": "c1", "revision": "<12 hex>" }]` (strings only; the runner and the
   coverage inventory refuse the same lists). On an `evidenceOnly` entry, add `"complete": true` only to a criterion this
   check proves whole; the others stay supporting and never verify.
3. Pass `--receipts-out -` to `run-batch.mjs` in a separate validation run (the production deploy workflow does not: it would spend that job's deadline, so production collects no receipts yet) to print one `Proof receipt v1: {...}`
   log line per receipt, or `--receipts-out f.json`. Without the flag the runner reads and writes nothing for receipts.
   Collection is shadow work with its own time budget (`--receipts-budget-ms`, default 10000 for the whole batch, 3 s a read);
   it never changes a verdict. The site's `/api/health` is read before and after each declared check (no redirects); the
   receipt's revision is the commit it served both times, and none is made unless that is the SHA the check was given. A receipt is `prod` only for the origin `https://dazl.ai`; any other base URL gives a `staging` receipt that never closes an issue.

## Reading the report

`node ops/acceptance/receipts.mjs report <issue-number> --repo <owner/repo> --health https://dazl.ai --run-id <N> [--run-id <M>]` fetches every input itself with `gh api`: the issue, its events (the last reopen is the cutoff), its
comments and each deploy run's record and job log. It prints `ready`, `partial` or `blocked`, the missing criteria, why each
receipt was rejected and the `sources` the verdict is bound to. A receipt counts only for the criterion's current wording, on
production, at the served commit, observed after the last reopen, and from one of two sources: a "Proof receipt" line printed
by the `deploy` job's "Scripted acceptance" step (`run-batch.mjs`; only lines GitHub stamped inside that step's recorded start and end count) of a finished production deploy run and naming that run (scripted, several runs combine), or a maintainer's reviewer receipt on
a line of its own in an issue comment. If the reopen history cannot be read, nothing verifies.

An issue labelled `no-deploy` has nothing on production: its receipts are `repo` receipts whose revision is the main commit
that holds the deliverable; GitHub's compare API must say it is on `main`, all criteria must be verified at the one same commit, and a production receipt does not count for it. `--health` accepts only `https://dazl.ai`.

## Close preparation

`--mode enforce --draft <file>` prints the existing close comment draft only when every criterion has an eligible receipt
and the draft passes the live-check gate's own content check (PASS line, evidence beside it) naming the verified commit;
otherwise it exits 1 and says why. Shadow (the default) changes nothing about how issues close.

## Writing a reviewer receipt

While production collects no scripted receipts, a maintainer (repository owner, member or collaborator) attests a criterion
by commenting one line of its own, with the `Proof receipt v1: ` prefix at the start of the line and the JSON on the same
line. This is a person's own observation, so post it only for something you saw yourself:

```
Proof receipt v1: {"receipt":1,"issue":2250,"criterion":{"id":"c1","revision":"<12 hex from the report>"},"check":{"kind":"reviewer","id":"reviewer:<your login>"},"environment":{"kind":"prod","host":"dazl.ai"},"revision":"<40-hex commit /api/health served when you looked>","observedAt":"<ISO time you looked>","result":"pass","scope":"complete","evidence":{"reviewer":"<your login>","url":"https://github.com/<owner>/<repo>/issues/2250#issuecomment-<id>"}}
```

`criterion` comes from the report's row for the criterion. `revision` is the commit the site served at `observedAt`. `evidence.url`
links what you looked at on GitHub, `evidence.reviewer` must be your own login (the comment's author), and `scope` is
`supporting` when you saw only part of the criterion, which never verifies it. For a `no-deploy` issue use
`"environment":{"kind":"repo","host":""}` and a `revision` that is on `main`. The time GitHub gives the comment is its source time:
it must come after `observedAt` and after the issue's last reopen. Posting it changes nothing else; a person still closes the issue.
