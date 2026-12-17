# Handoff

Kept current and pushed with every PR (owner's standing rule, 2026-12-14), so whoever picks the work up next can start from
this file alone. Work in progress goes to a branch, never only to a chat. Update this file in the same PR as the work it
describes; when two open PRs both touch it, the second to merge takes main's copy and adds its own lines.

Last updated: 2026-12-15 13:05 UTC, on branch `docs/handoff-1215b` (from main `8e8a73e7`).

## #2260 · Public pricing and signed preview recovery

- From main 60faa02e. The homepage pricing link goes to /pricing. It reads the deployed trial allowance and uses the current notice policy. No checkout or payment change. Verify the fee disclosure, terms, narrow screen and /app destination on staging. #2252 remains open for Stripe test delivery.
- #2255 and #2256. The standalone form must stay disabled on unreadable profiles and offer a retry. Only a successful empty profile can trigger setup. Preview checks the current Home, Settings, Leads and Campaigns surfaces. The retired checklist is no longer a Home requirement. No suggestion, sourcing, qualification, send or account-limit change.
- See #2259 for current versions. Reconcile overlapping tests and the profile guard with #2246 and #2247. Keep production on the free beta. Verify prebuilt assets, rollback and backup before promotion.

## First search · seller introduction (Ziggy, branch `ziggy/infer-audience`, Refs #2240)

- Follow-up: signals and Skip stay in the full model brief. The market, fallback city, buyer conditions and people-first role readers use the audience only. Verify a later exclusion cannot become a positive constraint and a lost exclusion in the profile response blocks launch. The empty account goes to Welcome; pricing must render its own page. Retest both widths. An earlier preview result or a staging homepage pass is not approval for this head.
- Keep the search and accepted profile together: preserve signs and exclusions in query-only discovery, reject an oversized brief before saving, and do not submit omitted buyer groups or sectors. A changed search does not inherit old filters. A counted trial refusal is reported as such, including in the audit history.
- Only a successful read of an empty seller profile opens first-time setup. A failed or malformed read keeps the search disabled and offers a retry without leaving the page. A late successful read preserves typed targeting. Exercise both widths in `readiness-steps` and `ready-card`.
- The signed preview checks follow the current single-field Home, campaign-specific offers and collapsed Settings controls. Preview and the live search comparison remain release gates; neither local checks nor this handoff prove a release.
- Website or self-description now leads to a suggested search instead of required targeting cards. A text introduction stays the seller’s own offer and supplies no website evidence. The two paths share account, rate, provider and trial checks. No new endpoint or spend allowance.
- Preview before saving. Changing the suggested search discards the old buyer filters. No search without explicit start and a confirmed profile save. No outreach or changes to contact gates. Public copy and the product spec describe the new flow. Release and customer acceptance are separate.

## Homepage · first screen (Ziggy, branch `ziggy/landing-first-screen`)

- Review corrections: search and social previews must match the hero, without guaranteeing buying intent or a date for every lead. The story button must be accessible by its displayed name in both directions. The stale metadata and return action each failed the new check on the earlier build.

- Public landing only. One primary start action, three switchable editorial examples. A dated source and a sample email are separate views. Verify each quote and publication date in `web/content/landing-story.json` at the publisher. These are not engine results, endorsements or search inputs. Photo credits: `web/content/landing-photography.md`. Check both keyboard and touch, then run `web/scripts/prod-live-check.mjs` against the real candidate: its heading check must reject a stale homepage.
- Recheck `web/test/ui/landing.ui.mjs` after a production build: phone and desktop should show the date and source without scrolling. The five-market walkthrough now mounts on demand. Check the mobile menu after client navigation and the signed-in Go to app path as well.
- No change to search, eligibility, signup destinations, consent, sending or account limits. Not a claim of live search improvement or deployment.

## Current task

Start here (backend lane, 2026-12-15 13:05 UTC; main is `8e8a73e7`, which adds only this file to the live `ac87929a`):

- **Live on prod:** main `ac87929a` (#2232, contact depth) since about 12:40 UTC, deployed by Quest with `deploy-prod.sh`
  after a fresh off-server backup (`prod/dazl-backup-20261215T123257Z-8ffa42ab.db.age`, 12:33 UTC). Health shows `ac87929a`,
  sqlite ok, public smoke ok; Quest's live search "bakeries in Lyon, France" returned leads. Rollback `d2451c48` on :3105.
  Earlier today `d2451c48` (#2231) went live at 11:03 UTC.
- **Blocker, the OVH gateway install:** the three ops files of #2231 (`ops/free_buyer_sources.py`,
  `ops/transport_launcher.py`, `ops/hermes_buyer_gateway.py`) are not installed. The search app (127.0.0.1:18902) and the plan
  gateway (127.0.0.1:48911) run on the OVH host and reach the AWS box only by reverse SSH tunnels; the AWS box has no route
  back, so `deploy-prod.sh` cannot install them. Copies sit on the AWS box under `/home/ubuntu/dazl-d2451c48-prod/ops/`.
  Quest ran the curl check on 2026-12-15 about 12:40 UTC: 200 with normal results, so the old files are still in. Quest is
  getting the three files installed on the OVH build server; the reruns stay queued until Quest confirms.
  Someone with OVH access copies them into the gateway's ops folder and restarts the search app and the plan gateway. Check
  from the AWS box: `curl -s -X POST http://127.0.0.1:18902/search -H 'content-type: application/json' -d
  '{"queries":["test"],"locale":"bad"}'` answers 400 `{"error":"invalid_locale"}` on the new search app; the old one runs the
  search. The new plan gateway shows in a rerun: the Kraków plan's searches open with Polish ones.
- **Waiting on the install:** the Kraków ("Plumbing companies in Kraków, Poland") and Porto ("bakeries in Porto, Portugal")
  reruns on the test account. Report found, passed, review, dropped, `discover.sorting`, time, companies on .pl/.pt hosts and
  named people, against the baselines on `d9a05236`: Porto job `7abfcae86b08d15d7f3c3a19` (about 15.5 min, 24 found, 9 passed,
  11 review, 4 dropped; drops: `no_verified_buying_role_person` x8, `buyer_evidence_not_verified` x10), Kraków job
  `86cf6a18b0d77c0bf8002ba5` (7 found, all US plumbers, 0 Kraków).
- **Benchmark (#2232):** `ac87929a` was deployed before the gateway install, so a clean before/after on prod is no longer
  possible; the reruns after the install measure #2231 and #2232 together against the `d9a05236` baselines. AGENTS.md wants a before/after `bench/` table for
  lead-finding PRs; the owner's earlier call (2026-12-15 01:01 UTC) let prod reruns on the test account stand in. CodeRabbit's
  thread on #2232 asking for that table was left open for the owner.
- **Quest's smoke search on `d2451c48`, before the install** ("Independent coffee roasters in Kraków, Poland"): 13 companies,
  several on .pl hosts, 0 Ready after 7 minutes, some roasters outside Kraków (wrong city: a fit-filter item below).

Contact depth (#2232, live since about 12:40 UTC): research opens a company's own team, contact and about pages before its first turn, but only
English paths counted (`/team`, `/contact`, `/about`), so a Polish or Portuguese site's `/zespol`, `/kontakt`, `/o-nas`,
`/equipa`, `/contactos` or `/quem-somos` was never opened. `web/lib/search/people-pages.ts` now knows those paths in Polish,
Portuguese, Spanish, French, German (with `/impressum`, which by law names the managing director and an email), Italian, Dutch,
the Nordic languages, Czech and Turkish, decoding percent-encoded and upper-case paths (`/%C3%BCber-uns`, `/ZESPÓŁ`,
`/hakkımızda`). The sweep runs only when the proof page is the company's own site (text, and a title naming the company) and links to such pages, and it opens at most three same-site links (`openPeoplePages` in `web/lib/search/buyer-research-agent.ts`); a lead with no named person may simply have had no such links. The research agent and the older verify path (`hermes-verify.ts`) use it to pick pages. The schema-contact check
(`discover/enrich.ts`), which takes a people page as proof that a Person record with no employer works there, uses the stricter
`isPeoplePageExact` (a path segment exactly such a name, never an article slug like `/blog/people-of-the-year` or
`/aktualnosci/zespol-roku-2026`), for both the person check and the published-email check; tests in
`web/test/public-contact-schema.test.ts` fail if the broad check is put back. Not measured on prod yet.

Earlier, superseded by the above:
Live: main `4ba20b12` (#2228, #2229, #2230) since 2026-12-15 09:39 UTC (Quest's deploy, 10/10 steps, health ok), with
`d9a05236` on :3105 as rollback; off-server backup first (S3, 09:33 UTC, restore check passed). Reruns on `d9a05236`
(test account): "bakeries in Porto, Portugal" (job `7abfcae86b08d15d7f3c3a19`) about 15.5 min, 24 found, 9 passed, 11 review,
4 dropped, only 3 foreign bakeries reached research (10 before); "Plumbing companies in Kraków, Poland" (job
`86cf6a18b0d77c0bf8002ba5`) 7 found, 0 passed, all 7 US plumbers, 0 Kraków firms proposed. Quest's check on the gateway
(2026-12-15 09:39 UTC): the search app ignored any language, and "hydraulik Kraków" returned 1 of 13 results on .pl hosts.
`fix/search-locale` sends the place's language and country (`pl-PL`, `web/lib/search/search-locale.ts`) with every batch;
the search app (`ops/free_buyer_sources.py`, `ops/transport_launcher.py`) passes it to SearXNG as `language` and to
DuckDuckGo as its region, keeps cached answers per locale, and refuses a malformed locale; the planner adds up to six searches
written in the local language, asked first. Needs Quest to install `ops/free_buyer_sources.py`, `ops/transport_launcher.py` and `ops/hermes_buyer_gateway.py` (its plan schema now allows `local_queries`; without it a schema-bound answer drops them) on the gateway host, then the app
deploy, then Kraków and Porto reruns to prove it. An older gateway ignores the new field, so the order does not matter.

Earlier, superseded by the above:
Live: main `c8e28877` on :3104 since 2026-12-15 05:46 UTC (Quest's deploy, 53 s, 10/10 steps), `93535412` on :3105 as
rollback. Off-server backup first (S3, 05:41 UTC). The new `deploy-prod.sh` from #2226 is installed in `/usr/local/lib/dazl-prod`
and the six scripts match the repo by sha256; run the deploy from there (the copy under `/home/ubuntu/dazl-ops/ops/prod/` is
out of date). The unit template `/etc/systemd/system/dazl-prod@.service` still differs from the repo (box `061d4561`, repo
`058f47e2`), kept out of this deploy on purpose, so `check-installed.sh` with no argument still fails on the unit only.
Disk after Quest's cleanup and the deploy: 78% (6.4G free). The bridge unit is retired on the box.

Reruns on `c8e28877` (test account, 2026-12-15), with the new `discover.sorting` counts:
- "Plumbing companies in Kraków, Poland" (job `8ee31911e574a857a98a5a85`): about 8 min, 16 found, 2 passed, 2 review, 12
  dropped, 133 searches. Before (`f1035f6c`, `93535412`): about 17 min, 45 found, 2 passed, 4 review, 39 dropped, 232 searches.
  Sorting: 41 batches, 18 proposed, 0 off-batch, 15 passed on, 3 cut `weak_source`, **0 cut as `location_mismatch`**: the
  #2225 check did not fire. 10 of the 12 dropped were plumbers elsewhere (US, UK), cut only after research
  (`outside_service_area`). The smaller run came from different search results, not from #2225.
- "bakeries in Porto, Portugal" (Quest, job `7a0cb37cf6a3896e0b5fcc38`): about 19 min, 34 found, 12 passed, 11 review, 11
  dropped; 0 cut as `location_mismatch`, and about 10 US bakeries (New York and others) went to research before being dropped.
- "Independent dental clinics in Halifax, Nova Scotia" (job `d57f8e346091b95d0b3e8d8b`): about 11 min, 10 found, 5 passed, 2
  review, 3 dropped (the 00:33 UTC run on `45b39755` found 8; two runs on `93535412` found 0). Sorting: 60 batches, 16
  proposed, 0 off-batch, 10 passed on, 5 cut `not_end_buyer`, 1 duplicate. Inferred: the two 0-company runs were the model
  proposing no companies, not proposals outside the batch.

Next in this lane, from these runs: the place check before research has to catch a company placed in another CITY or region
of another country when the snippet names no country (New York, a UK town), and a public request post (a freelancer.pl job
ad) showed in the Kraków results. Checked by web search (2026-12-15): the US and UK plumbers' evidence was most likely
listings on one-country directories and registers (HomeAdvisor, Angi, The Blue Book, Checkatrade, the UK company register),
which `fix/listing-country` now cuts. The foreign-city case (Porto bakeries in New York, Boston and Los Angeles) is `fix/own-site-city`, which
uses the place check's own major-city list (`WORLD_CITIES` plus New York City), so a smaller city abroad still goes to research. The run report does not record evidence URLs, so this is not proven per company.

Backlog order (Quest, 2026-12-15 03:39 UTC): contact depth #1 (named decision maker and a verified email on every lead, free
sources only, tighter fit filter: wrong industry, wrong city), then scale, quality eval, list check and spam words, signals,
SECURITY.md and gates. Front-end polish is Ziggy's lane.

Fit filter, wrong place (`fix/candidate-place-check`): prod search "Plumbing companies in Kraków, Poland" (2026-12-15 03:39 UTC,
job `f1035f6c48a9efe278f7d560`) read a US plumbing list as a page of buyers: about 40 US firms ("A Better Plumber, LLC",
"A-1 Haney Plumbing, Inc.", ...) queued for research at three at a time, minutes each, while only 3 Kraków leads came out. The
candidate step now rejects a proposed company (`location_mismatch` in the classification log) before research only when its
search result's own title and snippet (not the full page), in the list entry that names that company, read from its name on, name another COUNTRY (a country name, or a US/Canadian "City, ST"
region) and never the searched country, and the place check (`placeAgreement` in `web/lib/scan/place-agreement.ts`) agrees
it is elsewhere. Another city or province in the same country is left to research (review on #2225: a city-level check cut
Toronto from an "Ontario, Canada" search and Dartmouth from Halifax). A snippet that names no place is left to the later
checks, and so is an unlocated company on a directory that also lists firms abroad (review on #2225). Wide areas (several
countries, a continent) skip it: the wide-area rule decides.
Test: `web/test/candidate-place-check.test.ts`.


Disk (box 87% full, 3.7G free on 29G): Quest approved the plan 2026-12-15 04:01 UTC: 12 local hourly backups (box env
`/etc/dazl-backup/env`, `RETAIN_LOCAL=12`; S3 is never touched by the box's key, the bucket's lifecycle rule expires copies),
3 pre-deploy DB copies, the newest 2 staging releases, apt cache and journal trim. Box commands go to Quest (no box access from
the backend lane). #2226 (merged 2026-12-15 04:49 UTC as `61506a84`): `deploy-prod.sh` step 0 stops the deploy before the backup, the download or
any pruning when the database backup plus a second release (sized from the live one) would leave less than
`PROD_MIN_FREE_BYTES` (3 GiB) free; `PROD_KEEP_BACKUPS` default 10 to 3; installer and docs default `RETAIN_LOCAL` 48 to 12.
Installing the new `deploy-prod.sh` on the box is Quest's step (PINNED updated in `ops/prod/test_prod_v2.py`).

Speed: Auckland plumbers (2026-12-14 23:43 UTC) gave 88 leads but took 43 minutes; research runs 3 at a time
(`DAZL_SEARCH_RESEARCH_PARALLEL`, `web/lib/search/search-limits.ts`). This is the scale item, after contact depth.

Earlier (before the 93535412 deploy):

Deploying main `3899ffbd` (#2218, #2220, #2221, #2222, #2223). Quest stopped it at the `--status` gate (02:39 UTC): nothing
deployed, `45b39755` still live on :3104. Backup taken first (02:34 UTC, in S3). The box still has a `dazl-next-compat.service`
unit file (static, inactive) and `/opt/dazl-next-compat`, so #2223's skip (unit unknown to systemd AND nothing on :3110) does
not apply and the normal bridge check would fail again. Decision (backend lane, 02:45 UTC): retire the dead unit on the box,
don't widen the skip, because an installed bridge that has crashed must still fail the deploy. The skip also fails closed
when `ss` fails (this branch; install the new `deploy-prod.sh` before deploying). Box steps (Quest): note where it lives
(`systemctl show -p FragmentPath,DropInPaths,ActiveState,UnitFileState`: paths and states only, never the unit's contents),
`list-dependencies --reverse`, `grep 3110` in the Caddyfile, move the unit file and every drop-in to `/root/retired-units/`,
`systemctl daemon-reload`, check `LoadState` is `not-found` and `--status` says `none on this box`, then deploy main with the
normal check. Undo: move the unit file and each drop-in back to the noted paths, `daemon-reload`. Masking does not work (a masked unit counts
as installed). `/opt/dazl-next-compat` stays until the disk cleanup. The `dazl-prod@.service` drift (box: OOMScoreAdjust and
StartLimit; repo: MemoryMax=1536M) is not synced before this deploy; it gets its own PR after.

The qualify step now runs on prod: Ziggy installed main's `ops/hermes_buyer_gateway.py` on the gateway host (00:33 UTC,
`/health` through 127.0.0.1:48911 shows `"qualify":"v1"`). Prod search 2026-12-15 00:33 UTC, "Independent dental clinics in
Halifax, Nova Scotia" (job `7f2f12f630cf5e327db1f319`): about 8 minutes, 6 found, every lead graded (MATCH 98, 92, 88, 88;
two clinics cut below the bar), and still 0 Ready. Cause, fixed on `fix/profile-fit-server-state`: the server's state read
(`discoverStoredSql` in `web/lib/discover/state-db.ts`, used by `/api/leads` `discover_state`, the Leads header and the
Campaigns counts) did not select the `qualification` row, so a profile fit never lifted the date hold there, while the lead's
own card (which reads every row) said READY. The MATCH 98 founder-led clinic with a LinkedIn profile and a published hello@
inbox would have counted Ready. Test: `web/test/profile-fit-ready.test.ts` (last test; fails without the fix).

Earlier, why prod gave no profile fit at all (2026-12-14 23:15 UTC):
Why prod gives no "Ready - profile fit" (found 2026-12-14 23:15 UTC): no lead on prod has a `qualification` grade, so the
qualify step never runs there. The search asks it only when the Hermes gateway's `/health` says `"qualify":"v1"`
(`qualifyOffered` in `web/lib/search/hermes-search.ts`), and that field came with `ops/hermes_buyer_gateway.py` in `0b24d8b7`
(19:28 UTC); the running gateway predates it. Box step for the owner's side: install main's `ops/hermes_buyer_gateway.py` on
the gateway host (the OVH host, where it listens on 127.0.0.1:8901), restart it, and check from the app box
`curl -s -H "Authorization: Bearer $DAZL_HERMES_GATEWAY_TOKEN" http://127.0.0.1:48911/health` shows `"qualify":"v1"`. The app
reaches the gateway at HERMES_GATEWAY_URL (prod: 127.0.0.1:48911, a tunnel to that host) and asks `/health` on the same
host and port; 127.0.0.1:18902 is the search service (HERMES_SEARCH_URL), not the gateway. Branch `fix/qualify-visible` puts the answer in each search's run report (`discover.qualify`: `on`, or
`off:` and why), so `/api/scan/status` shows it without a log dive.

The home page: dazl.ai/ serves the app's own landing page and sign-up lands in /app on the live release, so searches reach the
new code; the 3110 bridge (dazl-next) is not installed on the box as of 2026-12-15, and this repo can't change its code.

Earlier:
Review fixes for the qualify step (#2210's review findings), on `fix/qualify-review`:
- the deciding sentence must be one whole sentence the page prints, edge to edge (no fragment, with or without an ellipsis,
  and no two sentences run together) and about this company: it names the
  company, or it is printed on the company's own website; a sentence about another company on a listing page decides nothing;
- the customers the seller wants are the plan's buyer types, not the roles to contact;
- the gateway probe for the qualify question is bounded to 5 seconds, so a stalled gateway never holds the search.
Tests: `web/test/qualify-before-enrich.test.ts`.

Just merged: people-first search (#2217). A request that describes people (founders, CEOs, owners, heads of sales) searches
public LinkedIn profile results first and researches each fitting employer with the person in hand
(`web/lib/search/people-first.ts`; `DAZL_PEOPLE_FIRST=0` turns it off).

## Branches and PRs

| PR | Branch | What | Status |
|---|---|---|---|
| #2233 | `docs/handoff-1215` | This file only: full refresh before handover | Merged 2026-12-15 12:58 UTC on full green (main `8e8a73e7`); the `browser` check that failed once on `41f5bd79` passed on `04b23203`. Docs only, nothing to deploy |
| #2232 | `feat/contact-depth` | Research opens a company's own team, contact and about pages in the local language too (`/zespol`, `/kontakt`, `/o-nas`, `/equipa`, `/quem-somos`, `/impressum`), not only English paths; stricter exact check where a people page is employer proof | Merged 2026-12-15 12:01 UTC (main `ac87929a`), live since about 12:40 UTC (Quest, after a fresh backup) |
| #2231 | `fix/search-locale` | Every search batch carries the place's locale (`pl-PL`); the search app asks SearXNG and DuckDuckGo in it and keeps cached answers per locale; the planner adds up to six local-language searches, asked first | Merged 2026-12-15 (main `d2451c48`), app live since 11:03 UTC; the three ops files still need installing on the OVH gateway host |
| #2230 | `fix/own-site-city` | Before research, a company placed in a major city of another country is cut as `location_mismatch` when the city is written as its place (its own title part, "Tatte Bakery & Cafe \| Boston", or right after its name, "Levain Bakery, New York City") and the place check agrees it is elsewhere; a city named as a style ("NYC-style pizza", "inspired by Paris") places nothing | Merged 2026-12-15 (main `4ba20b12`), live since 09:39 UTC |
| #2229 | `fix/listing-country` | Before research, a company whose evidence is its profile on another country's directory or register (HomeAdvisor, Angi, Checkatrade, the UK company register, a .gov site) is cut as `location_mismatch` unless the listing names the place searched; a state or province typed without its country now counts as that country | Merged 2026-12-15 (main `d9a05236`), live since 08:19 UTC |
| #2228 | `fix/sorting-on-error` | The run report keeps `discover.sorting` when the search stops on an error (CodeRabbit on #2227) | Merged 2026-12-15 (main `7a02637c`), live since 08:19 UTC |
| #2227 | `fix/empty-search-reasons` | Each search's run report says how the company-picking step went (`discover.sorting`: proposed, off-batch, cut by reason, unreadable answers) | Merged 2026-12-15 (main `c8e28877`), deployed 05:46 UTC |
| #2226 | `fix/deploy-disk-preflight` | Deploy stops before anything on low disk; 3 pre-deploy copies; 12 local hourly backups by default | Merged 2026-12-15 (main `61506a84`), deployed 05:46 UTC and installed on the box |
| #2225 | `fix/candidate-place-check` | Candidate step drops a company whose page places it in another place, before research | Merged 2026-12-15 (main `fc6fe299`), deployed 05:46 UTC |
| #2224 | `docs/handoff-bridge-retire` | This file and the README: retiring the bridge unit, the unit drift, the disk task | Merged 2026-12-15 (main `93535412`), deployed 03:35 UTC |
| #2223 | `fix/bridge-not-installed` | Deploy skips the bridge check only on a box with no bridge at all | Merged 2026-12-15 (main `3899ffbd`), deployed 2026-12-15 03:35 UTC |
| #2222 | `fix/profile-fit-server-state` | Server state and counts read the qualify grade, so profile fit is Ready in counts as on the card | Merged 2026-12-15 (main `59d419c8`), deployed 2026-12-15 03:35 UTC |
| #2221 | `feat/contact-depth-phone-optout` | Business phone, WhatsApp click-to-chat, opt-outs across channels (replaces #2219, same code, clean commit titles); also fixes a midnight-crossing date bug in `web/test/ats-source.test.ts` | Merged 2026-12-15 (main `0ec5af79`), deployed 2026-12-15 03:35 UTC |
| #2220 | `fix/qualify-visible` | Qualify on/off and why in the run report | Merged 2026-12-14 (main `9724b60b`), deployed 2026-12-15 03:35 UTC |
| #2219 | `feat/phone-whatsapp-optout` | Replaced by #2221 (a merge-commit title tripped the closing-keyword check) | Closed 2026-12-14 |
| #2218 | `fix/qualify-review` | Qualify-step review fixes | Merged 2026-12-14 (main `a0231269`), deployed 2026-12-15 03:35 UTC |
| #2217 | `feat/people-first-search` | People-first search, this file | Merged 2026-12-14 (main `45b39755`) |
| #2214 | `feat/stream-first-lead` | Show the first leads while the search still runs | Merged 2026-12-14 |
| #2215 | `fix/wide-area-search` | Searches over a wide area (a country or region) | Merged 2026-12-14 |
| #2216 | `ops/keep-two-releases` | Keep two releases on the box, prune the rest, keep the bridge check | Merged 2026-12-14 (main `c2059002`) |
| #2212 | `ops/deploy-cleanup` | Superseded by #2216 | Closed 2026-12-14 |

Production: `45b39755` live since 22:36 UTC (profile-fit Ready #2213, streaming leads #2214, wide-area #2215, release cleanup
#2216, people-first #2217), `1bf1543d` kept as rollback. The gateway now grades leads; profile fit counts as Ready only after the state fix above is deployed.
Deploys run from main only, through the installed deploy script on the box; the commit is reported after the switch.

## What is verified

- People-first: 5 new tests pass (roles read from a request, one query per kind of buyer and place, profile lines with one
  current role and one employer only, the employer-fit answer kept only for asked-about end buyers, and a full mocked search
  where profile results go to the people question (self-employed and other non-organisations are refused there), not the page classifier, and each fitting employer is researched with
  the person set). The wider search suite (151 files, 1,440 tests) passes with 0 failures locally; typecheck clean.
- Not yet verified: a staging or production run. The before-and-after benchmark (`bench/README.md`) still has to be run on
  the founders-and-CEOs request and on the Cape Town and Auckland baselines in the first live run after deploy.

## Lanes (Gagan via Quest, 2026-12-14 23:26 UTC)

- **Backend, search and contact depth (this file's author):** the search path from the home page, search speed and
  volume, contact depth, qualification, sending rules, APIs. This file tracks this lane.
- **Front-end polish (Ziggy):** landing page, signup, search screen, the leads list with the "why they fit" panel, the results
  screen. Ziggy works on its own branches and PRs and touches only UI, style and copy files, and keeps its own lane in this
  file. A shared component or API change it needs is asked for in its PR and reviewed by the backend lane.
- Passed to Ziggy from this queue: the Linear-clean polish (per-lead "X/4 criteria met" chip and "why they fit" panel, add
  to sequence and reject per row, the results screen and funnel view, page views on every onboarding screen), landing copy on
  why dazl differs, the public checker and comparison pages, and a Settings bug seen 2026-12-14: the "What you sell" and
  "Don't approach" labels draw over each other.

## Next steps, in order (backend lane)

Now (2026-12-15 13:05 UTC), in this order:

1. Done: main CI on `ac87929a` green (12:16 UTC); Quest deployed it about 12:40 UTC; #2233 merged 12:58 UTC (main
   `8e8a73e7`, docs only, so prod stays on `ac87929a`).
2. Get the three gateway files installed on the OVH host (needs someone with OVH access; this lane has none) and the search app
   and plan gateway restarted; confirm with the curl check under Current task.
3. After Quest confirms the OVH install, run the Kraków and Porto reruns on `ac87929a` and post the counts against the
   `d9a05236` baselines under Current task.
4. Contact depth, rest: "Phone: not published" when no number is found; tighter fit filter (wrong city, as in the coffee
   roasters outside Kraków); drafts to a published info@ only for small local businesses; drop public request posts (a
   freelancer.pl job ad showed in Kraków results).
5. Small ops: bring `dazl-prod@.service` in line with the box; disk leftovers wait on Quest.
6. Then scale, quality eval and the rest below.

Older list, kept for context:

1. Done 2026-12-15: qualify step on prod (gateway updated by Ziggy); #2222 and #2223 merged, the `dazl-next-compat` unit
   retired, and main deployed (now `c8e28877`, see Current task). Benchmark for
   this PR, the owner's call (2026-12-15 01:01 UTC): the prod Halifax search stands in for the `bench/` table; before = 4 graded
   MATCH 88 to 98 and 0 Ready on `45b39755`, after = the same search once deployed.
2. After the deploy, rerun the Halifax search and confirm Ready > 0.
   2026-12-15 on main `93535412`: two reruns of "Independent dental clinics in Halifax, Nova Scotia" on the test account
   (jobs `aab74112561b73119db94f1f` 04:02 UTC, `f729dc9f0e4678cd2799bee0` 04:14 UTC) ended in about 2 minutes with 0 companies
   after 19 searches and about 74 pages; the 00:33 UTC run on `45b39755` (job `7f2f12f630cf5e327db1f319`) found 8. The
   company-picking code did not change between the two builds; the model's answers were readable (note "No supported buyers
   found", not "Buyer analysis was unavailable") but every company was cut, and the run report did not say why. Asked Quest for
   the `buyer_classification_result` journal lines of both jobs. `fix/empty-search-reasons` puts those counts in the run report.
   Ops alongside (not ahead of contact depth): (a) prod disk at 89% (3.4G free, 2026-12-15): measure first
   (`du -xh --max-depth=2 /`, `journalctl --disk-usage`), likely items are up to 10 unencrypted pre-deploy DB copies in
   `/var/lib/dazl-prod-backups` (S3 has the encrypted backups), the journal, npm or Next caches and `/opt/dazl-next-compat`;
   delete nothing without Quest's go. (b) Bring `dazl-prod@.service` in line with the box (keep OOMScoreAdjust and
   StartLimit, decide on MemoryMax for a 1.8 GB box) so `check-installed.sh` passes with no argument.
3. Contact depth, rest: "Phone: not published" when no number is found, tighter fit filter, drafts to a published info@
   address only for small local businesses. Measure against the Cape Town and Auckland baselines.
4. Scale: first qualified lead in under 60 seconds, full list in under 5 minutes, 100+ companies, 80%+ with a named decision
   maker, 60%+ with a usable email, free sources only; 20 searches at once on one box. Live numbers on 45b39755: Cape Town
   12.5 min and 6 leads (1 named with email, 0 Ready); the Pancake input 10.4 min and 12 shown (11 named, 0 personal email).
5. On signup, run a sample search from the user's own website automatically (backend job; Ziggy owns the screen).
6. Lead-quality eval set (about 100 labeled companies, a third hard cases), rerun on every model change.
7. Data the polish needs from the backend: each ICP criterion with its check and evidence per lead (for Ziggy's panel), only
   full-fit leads in Ready, flag tiny companies when the ideal customer needs budget, the sent to replied to interested to
   booked funnel numbers, a bounce alert over 3%.
8. Pre-send list check and spam-word checker in the review step, as an API Ziggy's public checker pages can use.
9. First email must cite one checkable fact from the prospect's own pages, or fail review.
10. Daily "why now" signals from changed pages (job boards, site pages, news, upcoming events and conferences).
11. SECURITY.md and code-enforced send caps, opt-outs, review-before-send, a read-only command gate for agents on servers.
12. Later: learn from the customer's draft edits, a per-customer cheat sheet and voice profile that drafts may only draw on,
    reply drafts for prospects who answer.
13. Post-launch only (a note, not planned work): a HubSpot or Pipedrive marketplace listing, a Gmail add-on, a Zapier app.

## Rules that stay in force

- No paid or metered search or data APIs. Names come from free public sources; otherwise UNKNOWN, never guessed.
- Never loosen a CI guard to get green. Branches do not edit `docs/STATUS.md` or `docs/DECISIONS.md`.
- No closing keywords in PR text; write `Refs #N`.
- Production changes, merges without the label, and anything that spends money wait for the owner's yes.

## Open questions

- When the three gateway files land on the OVH host: Quest is getting them installed (12:41 UTC); this blocks the Kraków and Porto proof.
- Whether the owner still wants a `bench/` before/after table for #2232, now that it is live; the reruns after the gateway
  install can only show #2231 and #2232 together.

- Whether the people-first search should also run for requests that name a role only in the offer, not in who to find
  (today it reads the request text only).
- How many profile searches per run the free search service tolerates at scale (24 per search today).
