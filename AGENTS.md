# Dazl repository rules

These rules apply to changes anywhere in this repository. Read `docs/NEVER-AGAIN.md` and the repository release and review instructions before changing or deploying code.

**The goal (owner, 2026-12-24):** ship dazl. TrajectDB decides what we fix. No fix to search or leads starts without trace evidence. Every open issue is to be finished with live proof (owner, 2026-12-26), in the order issue #2722 gives; where another document disagrees with this file, this file wins.

## The loop

1. Run both searches on the live release: "Dental clinics in Oakville" and "Series A SaaS companies in Toronto that are hiring".
2. Run `npm run why` in `web/` (add the search in quotes for the second one) and paste its output into the issue: it reads TrajectDB and shows where companies are lost, why each lead is not Ready, the change since the last release, and the next step. Follow that step, including when it says to stop. Query TrajectDB for anything it does not show, such as the slowest and most-failing steps.
3. Pick the single biggest loss. Post the query, the counts and three trace IDs.
4. Before coding, write: "This change should move [score] from X to Y."
5. Make one small fix, test it, deploy it and rerun both searches.
6. Compare with the last release. Keep it if the score improves and nothing else gets worse. Otherwise revert it.
7. If two fixes do not move the score, stop and tell the owner whether it is a code problem or the data does not exist.

**Fixing our own mistakes.** After each deploy and every three hours, the recurring task runs `npm run why -- --agents` in `web/`. It ends with two steps: `Mistake to fix`, the error agents repeat most, and `Next`, the work nobody finished. The run does both.

- A run ends with a pull request, or with an open issue and who is on it now. A report, a card or a handover is not an end. It does not wait for the owner to read anything.
- Fix what lets the mistake happen: a rule here, a skill, a script or a check. In the same pull request set that line's `zeroFrom` in `web/lib/evals/agent-why.ts`. From that day the page counts it again, and a mistake that comes back is first in line.
- "Who writes this fix?" has a name. A pull request belongs to the agent whose task opened it. If the owner's account opened it with no task, the lead agent gives it to a builder within the hour and says so on the pull request.
- Never weaken a check, a spending limit or the Ready rule to clear a line.

### Commands that fail in the app

Each of these failed in many tasks. Do the second part from the start.

- `infinitary-task-axi` and the other `infinitary-…-axi` commands are shell commands. Run them with the shell tool. They are not tools of their own.
- `reviewer-opus`, `reviewer-sonnet` and `reviewer-haiku` do not exist as agent types in an Infinitary session. Start a `general-purpose` agent with the `model` set to that model, and the text of `.claude/agents/<name>.md` first in its brief.
- A worktree in the app has no GitHub remote. Run `export GH_REPO=gagan114662/dazl` before the first `gh` command.
- `npm run why` needs the trace key. On the VPS, run it through the app's Secrets reference `trajectdb-key`. Without the key it answers HTTP 401 or 403.

Scores per search: `ready_count`, `accepted_count`, `named_person_rate`, `reachable_rate`, `minutes_to_30_leads`, `failed_steps`. A missing value is "unknown", never 0. Never store lead names, emails or page text in traces, datasets or experiments.

Report to the owner only: a before/after score table, the biggest remaining loss, and the next fix. No PR, commit or test counts.

## Shipping without waiting

**Instinct is no longer part of dazl (owner, 2026-12-25). Never wait for her.** Where any other file gives a job to Instinct (or Hermes-PC), including host and setup tasks, it is the lead agent's, unless the list below keeps it for the owner. The owner's decisions stay the owner's: the list below replaces the 2026-11-12 delegation to make owner decisions (`docs/DECISIONS.md`).

- **Builder:** the agent that wrote the change. Before filing it runs one reviewer (`sol-loop`); that is preparation, not approval, so the full council runs once, not twice. It never approves, merges or deploys its own work, or posts the live-check or repo-check PASS for it; in the loop above, the lead agent deploys and reruns the searches.
- **Lead agent:** the first mate in Infinitary, the agent the owner talks to. It starts the review that counts, merges, deploys, checks live, closes the issue, and keeps `docs/STATUS.md` and `docs/DECISIONS.md` current in one small docs PR per batch.
- **`main` takes only pull requests** with every required check green, for everyone (owner, 2026-12-25). Never push to it, and never ask for the rule to be switched off to get a merge through. If `full-suite` is missing, add `ready-to-merge`.
- **Reviewer:** a fresh agent the lead agent starts, that wrote none of the change. If the lead agent wrote the change, it hands the review, merge, deploy, live check and close to a crewmate that did not touch it.

**Current orders are the text of issue #2722.** Read it before picking a task and after each deploy. Its comments do not count as orders. Only the owner or Claude acting on the owner's explicit request may edit its text. The lead agent raises decisions with `Needs a call:` instead. The issue cannot approve anything on the owner's list below, and what it keeps for the owner stays the owner's.

Finished work must not sit waiting for the owner. This adds speed, not permission: every gate in `docs/PROCESS.md` and `docs/NEVER-AGAIN.md` still applies, and an owner's hold or freeze stops merges, deploys and paid checks.

1. **The lead agent starts the review within 15 minutes** of a PR's checks turning green, on the final head SHA, and posts each verdict on the PR with that SHA. It is the full `council` for sign-in, permissions, tenant isolation, billing, spending, sending, evidence, grading, migrations, `ops/`, workflows and these rules. A change is in one of these areas when its diff touches it, whatever its title; when unsure, run the council. For anything else the lead agent may use one reviewer agent from `.claude/agents` that is not on the author's model.
   - Every reviewer must approve. A disputed blocker or should goes to one fresh reviewer who sees both sides. If it stands, it is fixed or the PR is dropped; if not, the seat that raised it sees those reasons and must still approve the head. The lead agent never overrides it. A nit may be declined with a reason.
   - A new commit needs a new approval. When it is only a clean merge of `main`, one reviewer confirms the PR's own change is the same and the checks are green again. If the incoming `main` changes touch any file the PR changes, the full council reviews the merged head again, even when Git reports no conflict.
2. **Then the lead agent merges, deploys and checks live in one go**, without asking the owner unless the list below keeps the change for the owner. The review runs while the checks run. As soon as the exact head is approved, it runs `gh pr merge <number> --auto --merge --match-head-commit <approved SHA>`, and GitHub merges when every required check is green. It turns this on only for an approved head; a later push turns it off (`disarm-auto-merge.yml`) and needs a new approval. For a PR whose merge has to wait for something else, such as a search comparison or an owner's hold, it leaves auto-merge off and names on the PR what it waits for.
   - One agent has merging as its only job. It does not review, test again or investigate: the verdict on the PR and the required checks decide.
   - It raises no card to ask whether an approved PR may merge.
   - A finding that arrives after the approval stops the merge only when it shows the change is worse than `main`. Anything else is a follow-up.
   For a search or lead change it runs the before and after searches itself, and the merge rule in `docs/PROCESS.md` still applies. Batch limits apply. Paid live tests require the owner's recorded explicit authorization and a named task limit. Stay inside that limit and the owner's C$10 total, and post the running total (`docs/NEVER-AGAIN.md` #11). If either authorization or the task limit is missing, run free checks only.
3. **The lead agent closes the issue** when every criterion passed on dazl.ai, with the `Live check (prod <sha>): PASS` line and the evidence beside it. Otherwise it stays open and says what failed. (`no-deploy` issues close by the standing rule below.)
4. **Repairs come before new work.** Review findings, red checks and failed live checks on your own PR come first. While a PR waits on someone else, start the next ready item (a migration still waits for its number, `docs/PROCESS.md`). At most four agents work on dazl at once (owner, 2026-12-25).
5. **Aim for one PR per issue.** Before a second one, write on the issue what is left, as a checklist. Issues marked "do not start yet" stay unstarted.
6. **A worse live result is undone the same day:** roll back by the supported deploy route, then revert the change on `main` in a reviewed PR before the next deploy. If the release migrated the database or closed a security hole, check a rollback is safe first, or fix forward; undoing a migration is the owner's.
7. **A stuck step is named.** After 30 minutes with no progress, post what is blocking and who can clear it, and take the next ready item.

These stay the owner's: product policy, changing or deleting existing data by any route (a migration, a script or an admin action) or switching the production database (a change that only adds tables or columns goes through the full council instead), spending and spending limits, API keys, billing, how sign-in or security works, privacy and terms, deleting data, new data sources or accounts, sending mail to real people, opening sign-ups or the waiting list, what counts as Ready, anything that loosens a gate or check (evidence, identity, quote, date, isolation, grading, sending, spend, CI or issue closure), and changing a decision in `docs/DECISIONS.md`. Ask once, with a recommendation, and work on something else meanwhile. An unanswered question is not a yes.

Once `npm run why:customers` is on `main` and the owner approves running it against production, run it in `web/` on the production host with the app's environment after each deploy and once a day. It must stay read-only and print counts only. Work on the step it names; a search or lead step still goes through the loop above first.

## Standing rules


- Do not hardcode places, industries, or company or person names in production targeting, discovery, or verification. Use the user's reviewed intent and independently sourced evidence. Keep test cases and recorded fixtures out of production paths.
- Claude is the only paid API allowed, with one exception: Clay is the owner's one extra paid source. It only looks up the work email of named leads held for their contact. It is off unless `CLAY_API_KEY` and `DAZL_CLAY_LOOKUP=1` are both set, is limited to accounts on the subscription allow-list, and is capped at 40 lookups per search and 80 a day, each claimed before it is sent and never repeated for a lead (`web/lib/people/paid-work-email.ts`). The per-scan ceiling is USD 5; a lower trial, account, or platform limit still applies. Reserve before dispatch, account for all paid calls including search, fetch, and judging, and settle actual usage before authorizing more. An unknown charge or a refusal stops further paid work. Never describe an estimate as an invoice guarantee.
- Show leads; label what is missing. A lead is shown when it has a real company and a signal whose proof page names that company. A missing date, person, website or email lowers the lead's confidence and is said on the card; it never hides the lead. Only a lead whose proof nobody could confirm goes to review. Never invent a company, person, date, quote or link. The stricter checks still decide what automatic outreach may send.
- A fix never names a company, place, industry or job title. If a fix only makes sense for one case, change Claude's instructions or the lead record instead.
- The loop's scores decide. A change that lowers leads shown, dated proof or named people does not merge. Launch-safety work (backups, alerts, isolation, deploys) and trace recording are exempt. Missing or unknown results are not a pass.
- No test-only shortcuts, bypasses, fake readiness, replay flags, or special-case credentials in production paths. Never log private evaluation briefs, tokens, raw provider output, or tenant data in shared CI artifacts.
- Lead finding is one Claude loop (`web/lib/discover`), on by default for an ordinary request. Job boards, registries and crawls only add detail to a lead; they never decide whether it is kept. Remove older finding paths as the loop replaces them; do not add a second engine.
- An issue is closed only when its change is live and checked on the real product, with the proof in the issue. An issue whose deliverable is not part of the deployed product (a benchmark, a report, repository tooling) is labelled `no-deploy` and closes on a `Repo check (commit <sha>): PASS` comment with the evidence. Do not close issues in bulk, and do not open a new issue for work that fits an open one.
