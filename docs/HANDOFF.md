# Handoff

Kept current and pushed with every PR (owner's standing rule, 2026-12-14), so whoever picks the work up next can start from
this file alone. Work in progress goes to a branch, never only to a chat. Update this file in the same PR as the work it
describes; when two open PRs both touch it, the second to merge takes main's copy and adds its own lines.

Last updated: 2026-12-14 23:30 UTC, on branch `feat/phone-whatsapp-optout` (main `a0231269` merged in).

## Current task

Contact depth, first part, on `feat/phone-whatsapp-optout`:
- Business phone from free sources: the site crawl already kept numbers from `tel:` links on the company's own pages; it now
  also keeps a number printed as text after a phone label ("Tel:", "Phone", "Call us on", "WhatsApp", "Téléphone").
  Unlabelled digit runs (dates, VAT and registration numbers) are left out.
- Numbers in full international form (`web/lib/outreach/phone.ts`): read as printed when written with a country code;
  a national number only with a known country (the company website's country-code ending, else the account's market).
  Otherwise no link is built on a guess.
- WhatsApp click-to-chat per lead: an approved email that passes every copy-out check offers "Open in WhatsApp"
  (`https://wa.me/<number>?text=<approved words, footer, unsubscribe link>`) to each number the company publishes, and
  "I sent it on WhatsApp" records it (`outreach_messages.whatsapp_to`). The customer sends it, one lead at a time; dazl sends
  nothing. No email follow-up is lined up after a WhatsApp send. Never offered for a test message.
- Opt-outs across email, phone and WhatsApp: new `phone_suppressions` table (same scope rule as email: an unsubscribe blocks
  every workspace). The unsubscribe link (in the email or the WhatsApp text) stops both the address and the number; a new
  "They asked me to stop" button on a sent email records an opt-out on both. An address that opted out never gets a
  WhatsApp link. Tenant deletion retains phone opt-outs together with email ones when the policy retains suppressions.
- Postgres: `0090_whatsapp_phone_optouts.sql` (with tenant guards). Tests: `web/test/whatsapp-click-to-chat.test.ts`.
- Not in this PR (still contact depth): a "Phone: not published" label on the lead card, the tighter fit filter, and drafts
  to a published info@ only for small local businesses.

Merged: qualify-step fixes (#2218, main `a0231269`, not deployed yet): the deciding sentence must be one whole sentence the
page prints and about this company; the seller's wanted customers are the plan's buyer types; the qualify probe is bounded
to 5 seconds. Tests: `web/test/qualify-before-enrich.test.ts`.

Just merged: people-first search (#2217). A request that describes people (founders, CEOs, owners, heads of sales) searches
public LinkedIn profile results first and researches each fitting employer with the person in hand
(`web/lib/search/people-first.ts`; `DAZL_PEOPLE_FIRST=0` turns it off).

## Branches and PRs

| PR | Branch | What | Status |
|---|---|---|---|
| #2219 | `feat/phone-whatsapp-optout` | Contact depth: phone numbers, WhatsApp click-to-chat, opt-outs on every channel | Labeled ready-to-merge (Quest). First labeled run failed 3 checks (wa.me not classified as a host, recordOptOut transaction not immediate, Postgres seed phone too long for the CHECK); fixed. The next run failed 3 Postgres checks (suppressPhone's INSERT OR IGNORE, the table count, phone_suppressions retained with suppressions in the pg lifecycle test); fixed with main merged in, one push, waiting on CI |
| #2218 | `fix/qualify-review` | Qualify-step review fixes | Merged 2026-12-14 (main `a0231269`) |
| #2217 | `feat/people-first-search` | People-first search, this file | Merged 2026-12-14 (main `45b39755`) |
| #2214 | `feat/stream-first-lead` | Show the first leads while the search still runs | Merged 2026-12-14 |
| #2215 | `fix/wide-area-search` | Searches over a wide area (a country or region) | Merged 2026-12-14 |
| #2216 | `ops/keep-two-releases` | Keep two releases on the box, prune the rest, keep the bridge check | Merged 2026-12-14 (main `c2059002`) |
| #2212 | `ops/deploy-cleanup` | Superseded by #2216 | Closed 2026-12-14 |

Production: main `45b39755` (profile-fit Ready #2213, streaming leads #2214, wide-area #2215, release cleanup #2216,
people-first #2217) is live on dazl.ai since 2026-12-14 22:36 UTC, with `1bf1543d` kept as rollback. Next deploy candidate:
main with #2218 and #2219, once both are merged and green.
Deploys run from main only, through the installed deploy script on the box; the commit is reported after the switch.

## What is verified

- People-first: 5 new tests pass (roles read from a request, one query per kind of buyer and place, profile lines with one
  current role and one employer only, the employer-fit answer kept only for asked-about end buyers, and a full mocked search
  where profile results go to the people question (self-employed and other non-organisations are refused there), not the page classifier, and each fitting employer is researched with
  the person set). The wider search suite (151 files, 1,440 tests) passes with 0 failures locally; typecheck clean.
- Contact depth (this branch): 10 new tests pass (international numbers from what is known only, website country endings,
  the click-to-chat link and its length cap, labelled numbers read from contact pages, the link offered only with every
  copy-out check passing and never on a guess, a test message or an opt-out, recording a WhatsApp send only to a published
  number, an unsubscribe and "They asked me to stop" covering both channels across workspaces). 180 related test files
  (1,150 tests) pass with 0 failures locally; typecheck clean.
- Not yet verified: a staging or production run. The before-and-after benchmark (`bench/README.md`) still has to be run on
  the founders-and-CEOs request and on the Cape Town and Auckland baselines in the first live run after deploy.

## Next steps, in order

1. Deploy main `45b39755` (owner's side). Deploy gate: main only, fully green CI, a fresh off-server backup first, and the live
   commit posted after each deploy.
2. Get people-first reviewed, labeled and merged; run the benchmark and post the before-and-after table.
3. Review fixes for the qualify step (#2218): merged; its before-and-after numbers come from the first live run after deploy.
4. Contact depth: phone numbers, click-to-chat and opt-outs on every channel are this branch. Still to do: the
   "Phone: not published" label, the tighter fit filter, and drafts to a published info@ only for small local businesses.
   Measure against the Cape Town and Auckland baselines.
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
