# Handoff

Kept current and pushed with every PR (owner's standing rule, 2026-12-14), so whoever picks the work up next can start from
this file alone. Work in progress goes to a branch, never only to a chat. Update this file in the same PR as the work it
describes; when two open PRs both touch it, the second to merge takes main's copy and adds its own lines.

Last updated: 2026-12-14 21:45 UTC, on branch `feat/people-first-search` (main `c2059002` merged in).

## Current task

People-first search: when a search describes people (founders, CEOs, owners, heads of sales and the like), dazl now searches
public LinkedIn profile results for those people first, asks the model which employers fit the customer's offer and place,
and researches each fitting employer with the person already in hand. Before this, such searches returned almost nothing:
the page classifier refused profile lines, and a benchmark on a founders-and-CEOs request found 1 usable lead.

- Code: `web/lib/search/people-first.ts` (query building, reading a profile line, the employer-fit question, leads),
  wired into `runHermesDiscovery` in `web/lib/search/hermes-search.ts` (log lines `buyer_people_first`, `buyer_people_group`).
- Shared profile-line patterns moved to `web/lib/people/profile-line.ts`.
- Switch: `DAZL_PEOPLE_FIRST=0` turns it off.
- Tests: `web/test/people-first-search.test.ts`.

## Branches and PRs

| PR | Branch | What | Status |
|---|---|---|---|
| #2217 | `feat/people-first-search` | People-first search, this file | Approved and labeled ready-to-merge; merge on all-green |
| #2214 | `feat/stream-first-lead` | Show the first leads while the search still runs | Merged 2026-12-14 |
| #2215 | `fix/wide-area-search` | Searches over a wide area (a country or region) | Labeled ready-to-merge; merge on all-green at head `8c42a26e` |
| #2216 | `ops/keep-two-releases` | Keep two releases on the box, prune the rest, keep the bridge check | Merged 2026-12-14 (main `c2059002`) |
| #2212 | `ops/deploy-cleanup` | Superseded by #2216 | Closed 2026-12-14 |

Production: main `80e2f5e5` is being deployed by the owner's side; its gate search is re-running after a test spend limit
stopped the first try. `c2059002` (profile-fit Ready #2213, streaming leads #2214, release cleanup #2216) is the next deploy candidate once its checks are green.
Deploys run from main only, through the installed deploy script on the box; the commit is reported after the switch.

## What is verified

- People-first: 5 new tests pass (roles read from a request, one query per kind of buyer and place, profile lines with one
  current role and one employer only, the employer-fit answer kept only for asked-about end buyers, and a full mocked search
  where profile results go to the people question (self-employed and other non-organisations are refused there), not the page classifier, and each fitting employer is researched with
  the person set). The wider search suite (151 files, 1,440 tests) passes with 0 failures locally; typecheck clean.
- Not yet verified: a staging or production run. The before-and-after benchmark (`bench/README.md`) still has to be run on
  the founders-and-CEOs request and on the Cape Town and Auckland baselines in the first live run after deploy.

## Next steps, in order

1. Merge #2215 and #2217 on all-green. Deploy gate: main only, fully green CI, a fresh off-server backup first, and the live
   commit posted after each deploy.
2. Get people-first reviewed, labeled and merged; run the benchmark and post the before-and-after table.
3. Follow-up to #2210's review findings: a timeout on the qualify probe, bind a NO quote to its company, require a
   continuous quote, take the wanted customers from the plan's buyer types, keep the restricted-inbox context.
4. Contact depth: business phone from free sources (or UNKNOWN), a per-lead click-to-chat link with a reviewed draft sent by
   the customer one at a time (no bulk messaging), opt-outs that cover email, phone and chat; tighter fit filter; drafts to a
   published info@ address only for small local businesses. Measure against the Cape Town and Auckland baselines.
5. Scale: first qualified lead in under 60 seconds, full list in under 5 minutes, 100+ companies, 80%+ with a named decision
   maker, 60%+ with a usable email, free sources only; 20 searches at once on one box.
6. On signup, run a sample search from the user's own website automatically so they see leads before setup.
7. Lead-quality eval set (about 100 labeled companies, a third hard cases), rerun on every model change.
8. Polish to a Linear-clean bar: per-lead "X/4 criteria met" chip with a "why they fit" panel, add to sequence and reject per
   row, only full-fit leads in Ready, flag tiny companies when the ideal customer needs budget; a customer results screen
   with the sent to replied to interested to booked funnel; bounce alert over 3%; page views on every onboarding screen.
9. Pre-send list check and spam-word checker in the review step, plus free public checker pages for both. With them:
   comparison pages on dazl.ai (dazl against Pancake, Apollo, Instantly and Gojiberry), built from the owner's competitor-pain
   sheet (kept outside this repo) and from real side-by-side results once dazl wins.
10. First email must cite one checkable fact from the prospect's own pages; landing copy on why dazl differs.
11. Daily "why now" signals from changed pages (job boards, site pages, news, upcoming events and conferences).
12. SECURITY.md and code-enforced send caps, opt-outs, review-before-send, a read-only command gate for agents on servers.
13. Later: learn from the customer's draft edits, a per-customer cheat sheet and voice profile that drafts may only draw on,
    reply drafts for prospects who answer.
14. Post-launch only (a note, not planned work): a HubSpot or Pipedrive marketplace listing, a Gmail add-on, a Zapier app.

## Rules that stay in force

- No paid or metered search or data APIs. Names come from free public sources; otherwise UNKNOWN, never guessed.
- Never loosen a CI guard to get green. Branches do not edit `docs/STATUS.md` or `docs/DECISIONS.md`.
- No closing keywords in PR text; write `Refs #N`.
- Production changes, merges without the label, and anything that spends money wait for the owner's yes.

## Open questions

- Whether the people-first search should also run for requests that name a role only in the offer, not in who to find
  (today it reads the request text only).
- How many profile searches per run the free search service tolerates at scale (24 per search today).
