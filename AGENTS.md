# Dazl repository rules

These rules apply to changes anywhere in this repository. Read `docs/NEVER-AGAIN.md` and the repository release and review instructions before changing or deploying code.

**The goal (owner, 2026-12-24):** ship dazl. TrajectDB decides what we fix. No fix to search or leads starts without trace evidence. This replaces "fix every open issue" and any older work order; where another document disagrees with this file, this file wins.

## The loop

1. Run both searches on the live release: "Dental clinics in Oakville" and "Series A SaaS companies in Toronto that are hiring".
2. Run `npm run why` in `web/` (add the search in quotes for the second one) and paste its output into the issue: it reads TrajectDB and shows where companies are lost, why each lead is not Ready, the change since the last release, and the next step. Follow that step, including when it says to stop. Query TrajectDB for anything it does not show, such as the slowest and most-failing steps.
3. Pick the single biggest loss. Post the query, the counts and three trace IDs.
4. Before coding, write: "This change should move [score] from X to Y."
5. Make one small fix, test it, deploy it and rerun both searches.
6. Compare with the last release. Keep it if the score improves and nothing else gets worse. Otherwise revert it.
7. If two fixes do not move the score, stop and tell the owner whether it is a code problem or the data does not exist.

Scores per search: `ready_count`, `accepted_count`, `named_person_rate`, `reachable_rate`, `minutes_to_30_leads`, `failed_steps`. A missing value is "unknown", never 0. Never store lead names, emails or page text in traces, datasets or experiments.

Report to the owner only: a before/after score table, the biggest remaining loss, and the next fix. No PR, commit or test counts.

## Shipping without waiting

**Instinct is no longer part of dazl (owner, 2026-12-25). Never wait for her.** Where any other file gives Instinct (or Hermes-PC) the review, the merge or the deploy, read:

- **Builder:** the agent that wrote the change. Never approves, merges or deploys its own work.
- **Reviewer:** agents that did not write any of it (the `council` or `sol-loop` skill). They approve an exact head SHA on the PR.
- **Lead agent (first mate):** checks that the review and every check are real, then merges, deploys, checks live and closes the issue. Also writes `docs/STATUS.md` and `docs/DECISIONS.md` on `main` after a merge. If the lead agent wrote the change, another agent does this.

Finished work must not sit waiting for the owner. This adds speed, not permission: every gate in `docs/PROCESS.md` and `docs/NEVER-AGAIN.md` still applies, and an owner's hold or freeze stops merges, deploys and paid checks.

1. **Review starts within 15 minutes** of a PR's checks turning green. A PR with no reviewer after that is the lead agent's to assign.
2. **The lead agent merges, deploys and checks live in one go**, without asking the owner, once the review approves the exact head SHA on the PR (all three `council` seats, or `sol-loop` for a small change), every finding is fixed or answered, and every check is green and read. A new commit needs a new approval. Batch limits apply, and paid live checks stay inside the limit the task names, with the running total posted (`docs/NEVER-AGAIN.md` #11); with no named limit, run free checks only.
3. **The lead agent closes the issue** when every criterion passed on dazl.ai, with the `Live check (prod <sha>): PASS` line. Otherwise it stays open and says what failed. (`no-deploy` issues close by the standing rule below.)
4. **Repairs come before new work.** Review findings, red checks and failed live checks on your own PR come first. While a PR waits on someone else, start the next ready item (a migration still waits for its number, `docs/PROCESS.md`). At most two builders work at once (owner, 2026-12-25).
5. **Aim for one PR per issue.** Before a second one, write on the issue what is left, as a checklist. Issues marked "do not start yet" stay unstarted.
6. **A worse live result is undone the same day:** roll back by the supported deploy route, then revert the change on `main` in a reviewed PR before the next deploy. If the release migrated the database or closed a security hole, check a rollback is safe first, or fix forward.
7. **A stuck step is named.** After 30 minutes with no progress, post what is blocking and who can clear it, and take the next ready item.

These stay the owner's: product policy, spending and spending limits, billing, changes to how sign-in or security works (fixing a hole does not wait), privacy and terms, deleting customer data, new data sources or accounts, sending to real people outside a customer's own approved outreach, opening sign-ups or the waiting list, what counts as Ready, anything that loosens an evidence, isolation, grading or sending gate, and changing a decision in `docs/DECISIONS.md`. Ask once, with a recommendation, and work on something else meanwhile. An unanswered question is not a yes.

After each deploy and once a day, run `npm run why:customers` in `web/` on the production host with the app's environment, once that command is live. It is read-only and prints counts only. Work on the step it names; a search or lead step still goes through the loop above first.

## Standing rules


- Do not hardcode places, industries, or company or person names in production targeting, discovery, or verification. Use the user's reviewed intent and independently sourced evidence. Keep test cases and recorded fixtures out of production paths.
- Claude is the only paid API allowed, with one exception: Clay is the owner's one extra paid source. It only looks up the work email of named leads held for their contact. It is off unless `CLAY_API_KEY` and `DAZL_CLAY_LOOKUP=1` are both set, is limited to accounts on the subscription allow-list, and is capped at 40 lookups per search and 80 a day, each claimed before it is sent and never repeated for a lead (`web/lib/people/paid-work-email.ts`). The per-scan ceiling is USD 5; a lower trial, account, or platform limit still applies. Reserve before dispatch, account for all paid calls including search, fetch, and judging, and settle actual usage before authorizing more. An unknown charge or a refusal stops further paid work. Never describe an estimate as an invoice guarantee.
- Show leads; label what is missing. A lead is shown when it has a real company and a signal whose proof page names that company. A missing date, person, website or email lowers the lead's confidence and is said on the card; it never hides the lead. Only a lead whose proof nobody could confirm goes to review. Never invent a company, person, date, quote or link. The stricter checks still decide what automatic outreach may send.
- A fix never names a company, place, industry or job title. If a fix only makes sense for one case, change Claude's instructions or the lead record instead.
- The loop's scores decide. A change that lowers leads shown, dated proof or named people does not merge. Launch-safety work (backups, alerts, isolation, deploys) and trace recording are exempt. Missing or unknown results are not a pass.
- No test-only shortcuts, bypasses, fake readiness, replay flags, or special-case credentials in production paths. Never log private evaluation briefs, tokens, raw provider output, or tenant data in shared CI artifacts.
- Lead finding is one Claude loop (`web/lib/discover`), on by default for an ordinary request. Job boards, registries and crawls only add detail to a lead; they never decide whether it is kept. Remove older finding paths as the loop replaces them; do not add a second engine.
- An issue is closed only when its change is live and checked on the real product, with the proof in the issue. An issue whose deliverable is not part of the deployed product (a benchmark, a report, repository tooling) is labelled `no-deploy` and closes on a `Repo check (commit <sha>): PASS` comment with the evidence. Do not close issues in bulk, and do not open a new issue for work that fits an open one.
