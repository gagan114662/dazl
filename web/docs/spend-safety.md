# Spend safety: paid callers, limits and the pool contract (#363)

This is the inventory of every place dazl makes a call that costs money. For each one it gives who pays (the
principal), what limits it, how it reserves and settles, and what is excluded. The enforcement is in code; this page
says what that code does. It is not a pricing page and makes no billing claim.

## Principals

- **BYOK**: the tenant's own key (LLM key, Apollo or PDL key). The tenant's vendor bills them; dazl's limits bound
  what dazl will spend on their behalf.
- **Platform-funded**: dazl's own keys. These are the free-trial scan's LLM key and the TinyFish key, which every scan
  uses for search and fetch.

## Limits

| Limit | Set by | Applies to | Kind |
|---|---|---|---|
| **Hard per-scan cap** (#377, #533) | owner rule: CAD 5 per paid scan; `DAZL_SCAN_CAP_CAD` can only lower it | every paid provider call of one scan (all attempts, retries, workers, post-finish enrichment, owner retry of its held lookups) | hard dollars, reserved on the scan's own row before each call (below) |
| Owner day / month pool (#846/#847: every account, never unlimited) | per account: `DAZL_RUN_MAX_USD_USERS` (day), `DAZL_OWNER_MONTH_MAX_USD_USERS` (month), "<owner id>:<usd>,..."; every other account: `DAZL_OWNER_DAY_MAX_USD` (default USD 10), `DAZL_OWNER_MONTH_MAX_USD` (default USD 100). Not a positive number (missing, 0, negative, Infinity, text): the next source applies. Above USD 100 a day / USD 1,000 a month: clamped | every **paid** step of that owner (#1167): model calls, rendering, TinyFish search and fetch when priced (past the free allowance), Apollo / PDL lookups; scan runner and every `ownerGuarded` path. Each priced step's worst case is reserved on both windows before it is sent; a free step (US$0, e.g. TinyFish inside the free allowance) moves no window. **An account at its day or month cap sends nothing** (owner decision): once the account limit refuses a step of a scan, or a window is already at its cap when a step starts, every later paid step of that scan attempt is refused before it is sent, and the scan ends `budget_stopped` with the account-limit text. A scan context without its account limits spends nothing (`account_limits_missing`) | hard dollars, shared store (`tenant_spend_pools`) |
| Per-run (per play) `max_usd` | the scan's `run_budget` | that scan job's LLM calls | hard dollars, saved on the job row per call |
| Trial scan reserve | `DAZL_TRIAL_SCAN_RESERVE_USD` | a trial scan's LLM and TinyFish steps | hard dollars (lib/billing/trial-budget.ts) |
| Trial account total, global daily | `DAZL_TRIAL_ACCOUNT_TOTAL_USD`, `DAZL_TRIAL_GLOBAL_DAILY_USD` | trial admission | hard dollars, checked at admission |
| New trial accounts per email domain per day (dazl-qa#1) | `DAZL_TRIAL_NEW_ACCOUNTS_PER_DOMAIN_DAY`: a whole number above 0; unset, 0 or anything else = 3 | accounts starting on the trial (first free scan or website read) at one email domain that is neither a listed consumer mailbox provider nor a company domain with a used trial | **count cap, not dollars**: past it a new account at that domain is refused `global_daily_cap` until the next UTC day; an account that already started is not (lib/billing/trial-budget.ts `domainStartsBooked`) |
| Acceptance account (#1579) | `DAZL_TRIAL_QA_EXEMPT`: exact account addresses, comma-separated, no wildcards; unset = nobody | a listed account's free scans and website reads | lifts the limits that count one account or one network; the global daily ceiling still bounds the day's trial spend exactly as before. See "The acceptance account" below (lib/billing/trial-budget.ts `trialQaExempt`) |
| TinyFish counts | `searchesPerScan`, per tenant per day, global per day, per minute (lib/search/tinyfish.ts) | every TinyFish search/fetch | **count caps, not dollars** (priced only for trial scans) |
| Apollo / PDL counts | `MAX_LEADS = 5`, `MAX_CONTACTS = 5` per scan (lib/enrich/index.ts); 50 companies per commenter batch | BYOK enrichment, one pass | **count caps, not dollars** |
| Workspace enrichment credits | **no default limit**; per-workspace explicit limit (Settings > Enrichment, `tenant_spend_pools` periods `cla|clp` + `d|m`), else an operator-wide `DAZL_APOLLO_CREDITS_DAY` / `_MONTH`, `DAZL_PDL_CREDITS_DAY` / `_MONTH`, else unset = only the per-scan caps bind (usage still counted) | every Apollo org lookup and PDL person search, any pass, job, retry, restart or instance | **credits (counts), not dollars**, shared store (`tenant_spend_pools`, periods `cad:`/`cam:`/`cpd:`/`cpm:`; lib/enrich/credit-pool.ts) |

**The acceptance account (#1579).** `DAZL_TRIAL_QA_EXEMPT` lists exact account addresses (comma-separated, trimmed, lower case; an
entry with a `*` or without an `@` is ignored; a `+tag` or dotted variant of a listed address is another account and is not exempt).
Unset or empty, nothing changes for anyone. For a listed account:

- Lifted: the Google sign-in requirement (`google_required`), one trial per company domain (`domain_used`), the new accounts per domain per day, the three scan
  attempts (`attempts_cap`, `account_cap`), the account's dollar total (`account_total_cap`), a password account's one-scan
  allowance, the per-network scans per day (`ip_throttle`, answered `trial_exhausted`), the plan's monthly scan quota on
  `POST /api/scan` (`quota_exceeded`), the account's three website reads per 30 days (`site_reads_used`), the per-network website
  reads per day, and the website-read allowlist when it is not `public` (the account counts as on it).
- Kept, for the listed account as for everyone: the global daily spending ceiling (`DAZL_TRIAL_GLOBAL_DAILY_USD`,
  `global_daily_cap`), the deployment's website reads per day (`DAZL_TRIAL_SITE_READS_PER_DAY`), the per-scan reserve, the ledger
  (every scan and read reserves and settles as before), `not_configured`, sign-in, and a confirmed address.

Operator notes: to switch it off, set the variable to empty and deploy; deleting the line does nothing, because the live process
environment is carried forward. The listed account's spend counts toward the global day like anyone's, so heavy testing can use up
the day's free room for real users.

Every account has a day and a month limit (#846/#847). An account the operator named in either `_USERS` list keeps the
PooledGuard path below (the runner's guard and `ownerGuarded`); its other window is the deployment default. Every other
account is reserved at each paid step's transport (`lib/scan/spend-cap.ts reserveScanSpend`): inside a scan in the scan cap's
own transaction (`ScanSpendCtx.accountLimits`, set by the runner), outside one through the account spend context
`ownerGuarded` opens (`runWithAccountSpend`). The worst case (the scan cap's price table, gpt-4.1 included) is reserved
on both windows before the request; past either limit the call is refused `owner_pool_limit` and nothing is sent or
written; after it the windows settle to the vendor-reported cost (a failed or unreported call keeps its worst case). That
path writes no pending marker: a crash keeps the worst case counted. A model with no listed price is refused on it.
Outside the runner, every tenant path that can send a priced non-model step runs in the tenant's account context (`runWithTenantSpend`, #1167): the commenter import's enrichment, signal enrichment, the SEO index checks, the fit-check preview's page reads, page signals and the work-email lookup (its PDL person match included). A model call there still goes through `ownerGuarded`; a non-model step with no context at all is on no account (no app path does that). A non-model step settles the windows' `reserved_usd` (what the caps check) to its cost; `reported_usd` stays the model calls' vendor-reported cost (the growth funnel reads it as model spend). A refused lookup gives back its workspace credit and its claim; a refused SEO check gives back that week's searches and retries in an hour. A model call with neither a scan nor an account context is refused (`no_spend_context`, review R2): every real path opens
one (the runner's scan context; `ownerGuarded`, for a named account too with `limits: null`; the free-trial website read
through `inAccount` with the account's caps, review R1). The only way past is the named escape hatch
`runWithoutAccountSpend('offline_eval' | 'test', ...)`. Lock order: a reservation and a settle both take the account's
pool rows before the scan_jobs row (review R3). Settings are plain decimals only (`1e2`, `0x10`, `+5` are ignored); in an
account list the first valid entry for the id wins (review R7).

**Proving the caps on a deployment** with zero spend: `GET /api/internal/spend-caps` with the operator secret
(`Authorization: Bearer $AUTOPILOT_TICK_SECRET`; 404 otherwise). It reports, for the per-scan, per-account, per-day and
per-month cap, the effective number, where it came from (`account`, `env`, `default`; settings that were ignored or
clamped) and the real reservation code's outcome at it, run in a throwaway in-memory SQLite store with the app's own
migrations: no provider call, the app's store never opened. `?tenant=<account id>` shows which caps that account gets.
`lib/ops/spend-caps-check.ts`; `test/spend-caps-route-846.test.ts`.

## Paid callers

| Caller | Principal | Guarded by | Reserve | Settle |
|---|---|---|---|---|
| Scan runner LLM completions (score, buyer fit, verification) (lib/scan/runner.ts) | BYOK, or platform for trial | per-run guard + owner pool + trial guard (`guardProvider`) | worst case per call (prompt bytes or token count + margin, `max_tokens` out) | **not settled**: keeps the worst case |
| Scan runner model web research | BYOK | refused whenever any of those guards applies (its cost has no bound); runs unguarded only with no limit set | n/a | n/a |
| Reply intent and reply drafts (lib/replies/threads.ts) | BYOK | owner pool (`ownerGuarded`) | worst case | settled to the reported cost (below) |
| Draft polish (lib/outreach/draft-llm.ts) | BYOK | owner pool | worst case | settled |
| Follow-up and sequence text (draft-llm.ts, lib/outreach/sequences.ts) | BYOK | owner pool | worst case | settled |
| SEO briefs and newsjacks (lib/seo/brief.ts, newsjack.ts) | BYOK | owner pool | worst case | settled |
| ICP from the seller's website (lib/scan/icp-from-site.ts) | BYOK | owner pool | worst case | settled |
| Lead qualification (lib/scan/qualify-run.ts, lead-qualify.ts) | BYOK | per-call approval (exact prompt hash and estimate) + owner pool | worst case | settled; claim kept on any post-call failure |
| TinyFish search / fetch (lib/search/tinyfish.ts) | platform | count caps (all scans); trial reserve at a listed per-call price (trial only) | counted before the call, in one transaction with the cap check | n/a (counts) |
| Apollo org enrich, PDL person search (lib/enrich/index.ts) | BYOK | per-scan count caps + workspace credit pool | Apollo org: 1 credit; PDL: the search size (up to 5), before the per-job claim and the call | Apollo: a returned organization settles to 1 charged; no match or an error keeps the reservation. PDL: settles to the profiles returned; an error keeps all of it. A replayed claim (no call) is refunded |
| Commenter import org and PDL lookups (lib/scan/commenter-import.ts) | BYOK | per-batch cap (50 companies) + workspace credit pool | same as above (PDL: 5) | same as above; a refusal is one audit row (`credit_cap` / `credit_unsaved`) and stops that provider's paid lookups for the batch |
| Apollo people search (`mixed_people/api_search`) | BYOK | per-scan call cap | not reserved: documented as 0 credits | n/a |

`test/paid-paths-guarded.test.ts` fails when a new module makes a paid model call, or a credit-charging Apollo/PDL call
without reserving on the workspace credit pool, without being listed above. `test/enrich-credit-pool.test.ts` covers the
credit pool on both engines and through both callers with stubbed providers.
Inside a scan, every row above that is a paid provider call also reserves on the hard per-scan cap (next section).

## The hard per-scan cap (lib/scan/spend-cap.ts)

The owner's rule: one paid scan may not spend more than CAD 5. It is enforced at the transport of every paid provider
(model completions in `lib/llm/provider.ts`, TinyFish search and fetch, Apollo, PDL, the rendering service), before the
request, against a durable record on the scan's own job row. The runner opens the scan's context around the whole
attempt (`runJob`), so every paid call made for the scan finds it; outside a scan the transports are unchanged and the
paths keep the guards above.

1. **Reserve before the call**, in one transaction: `scan_jobs.spend_cap_reserved_usd` is raised by the call's worst case
   only `WHERE` the new total still fits the scan's cap, for this job id, its tenant and the attempt that owns it, and the
   call's own `scan_spend_calls` row is written (`reserved`). Two workers on one scan cannot pass the cap together (the
   Postgres row lock re-checks the condition; SQLite transactions are IMMEDIATE).
2. **Refused** (over the cap, another tenant's or an unknown job, a lost attempt, a finished-and-failed job, a malformed
   setting or price, an unlisted model, a store that does not answer): nothing is sent, the refusal is a `refused` row
   with its reason and the job's `spend_cap_refusals` count, and the caller gets `SpendRefused`. A scan whose model call
   is refused ends `budget_stopped`; a refused TinyFish call reads as its count cap; a refused render renders nothing;
   a refused Apollo/PDL lookup is a failed lookup (its claim holds, as any failed lookup's does), and
   its workspace credit reservation is refunded, because no request was sent.
3. **Settle once**, after the call, to the incremental charge (`settled`); a replay changes nothing. A closed call
   without a known cash charge keeps its full worst case (`kept`). A crash before settlement, or a transport loss where
   dispatch may have happened and no receipt came back, leaves an unresolved `reserved` hold. That hold blocks reclaim.
   Key-funded calls settle to their reported cost. A verified subscription answer with readable usage settles at USD 0
   on the cash ledger and the account pool. That receipt distinguishes a zero charge from a missing ledger on status and
   trial allowance reads. Its list-price estimate counts toward the model ceiling; discovery stores the estimate with
   the same settlement so a reclaimed attempt cannot use that model room again. After an ordinary shutdown hand-back,
   a Claude hold still uses cash room at its worst case, and the next attempt deducts that amount once from the model ceiling.
   A TinyFish step independently priced by the trial but priced at zero by the cash cap keeps its debit on the trial booking.
   A mixed-plan gateway refusal releases its hold only on proof the request did not run. A refused connection before
   dispatch can be retried. A complete but malformed reply with readable usage keeps the worst-case cash hold and its model
   estimate. On reclaim the hold still counts in the cash ledger, but only the estimate reduces model room. Any format fallback
   still has to fit both limits. A lost response body after possible dispatch
   leaves the hold `reserved`, marks it `maybe_billed`, and stops further dispatch. The unresolved hold blocks hand-back.
   If the marker is pending or failed at shutdown, the worker leaves the attempt's model reservations untouched so the
   unresolved hold still prevents requeue even before the marker is durable.
   A vendor refusal settles at USD 0 only when it proves the model did not run (GetFoolish/dazl-qa#48,
   `lib/llm/provider-refusal.ts` and `lib/llm/provider-outcome.ts`).
   Proof is an HTTP status together with the provider's own error envelope, classed `key_rejected` (401 / 403),
   `out_of_credit` (402, a billing error type, or the provider's "credit balance is too low" sentence, which arrives
   with a 400) or `request_rejected`, AND one of these exact status and error type pairs: 400 `invalid_request_error`,
   404 `not_found_error`, 413 `request_too_large`, 422 `invalid_request_error`, 401 `authentication_error`,
   403 `permission_error`, and for credit 400 `invalid_request_error`, 400 `billing_error` or 402 `billing_error`.
   Any other pair (a server-fault type on a 4xx, a word that is not the provider's, a 409) is held. A 429 is released
   only under the existing rate-limit proof (`isProvenRateLimitRefusal`). Reading a scan releases nothing by itself
   (`lib/billing/trial-reap.ts`): a `kept` row always stays counted. In the discovery step it
   also needs that no other request of the search was accepted or left unanswered. A 5xx, a timeout, a dropped
   connection, an error after the stream opened, a bare status with no envelope and a refusal after an accepted request
   all keep the rule above. The same function decides at every model settle site (the discovery search and its
   people and evidence steps, the direct web search, model completions) and gives the failure log its status and
   error type. Searches held before this rule existed are released by `scripts/correct-refused-calls.mts`
   (`lib/ops/refused-call-correction.ts`: the rule, a dry run by default, the operator's evidence, a saved record).
4. **The cap**: `DAZL_SCAN_CAP_CAD` (default and hard ceiling 5; higher values are clamped) over
   `DAZL_SCAN_CAP_FX_CAD_PER_USD` (default and floor 1.50 CAD per USD; lower values are clamped), so USD 3.3333 at most;
   the column's CHECK holds the same bound. The scan's own `run_budget.max_usd` only lowers it, and the first cap a scan
   reserved under is stored on its row, so a later attempt under a looser setting cannot raise it.
5. **Worst-case prices** (USD; each env-overridable, a malformed value refuses):

| Kind | Default worst case | Setting | Source |
|---|---|---|---|
| model completion | (prompt UTF-8 bytes + 1,000) x input price + `max_tokens` x output price, requested model | price table in `lib/scan/spend-cap.ts` | claude-sonnet-4-5 3 / 15 per 1M (Anthropic pricing); gpt-4.1 3.50 / 14.00 per 1M (OpenAI Priority rate; Standard is 2 / 8) |
| TinyFish search / fetch | 0 inside the free allowance (12,000 searches, 1,000 URLs per UTC day); a global daily cap above it is refused unless priced | `DAZL_SCAN_PRICE_TINYFISH_SEARCH_USD`, `_FETCH_USD` (else the trial's `DAZL_TRIAL_TINYFISH_*_USD`) | TinyFish docs, Billing |
| Apollo organization enrich | 0.20 per request (1 credit) | `DAZL_SCAN_PRICE_APOLLO_ORG_USD` | Apollo add-on credit price; API pricing doc: 1 credit |
| Apollo people search | 0.20 per request (1 credit, although the doc lists 0; legacy plans can differ) | `DAZL_SCAN_PRICE_APOLLO_PEOPLE_USD` | as above |
| PDL person search | 0.28 per profile, reserved for the size asked for, settled to the profiles returned (a 404 is not billed) | `DAZL_SCAN_PRICE_PDL_PROFILE_USD` | PDL Pro tier-1 monthly price |
| rendering service | 0.01 per render (Browserless: 2 units of 30 s at 0.0020) | `DAZL_SCAN_PRICE_RENDER_USD` (0 for a self-hosted renderer) | Browserless pricing |

Any other model is refused before the call. `test/scan-spend-cap-paths.test.ts` lists every paid host and transport
and fails when a new endpoint appears unclassified or a paid one is called from a module without the gate;
`test/scan-spend-cap.test.ts` (both engines) and `test/scan-spend-cap-runner.test.ts` prove the ledger and the runner.

Not covered by the cap: paths that are not a scan (replies, drafts, SEO, previews, the ICP-from-website read, CRM push)
and the LinkedIn commenter import's company enrichment (lib/scan/commenter-import.ts, its own count cap of 50 lookups).
Those keep the guards listed above.

Exclusions:
- **Free sources, not paid:** Greenhouse, Ashby, Lever, GDELT, HN Algolia and GitHub (public APIs, no key); Jina Reader
  (lib/scrape/jina.ts, lib/sources/jina.ts) is called without a key (its free, rate-limited tier) and capped per scan /
  per hour; YouTube Data API uses the operator's free quota.
- **Not dazl's spend:** Gmail and Google OAuth (the tenant's mailbox), HubSpot and Pipedrive (CRM push with the
  tenant's own token), and Stripe (billing itself).
- **Offline eval tooling:** `lib/evals/trace.ts` is never in the app.

## The owner pool contract (lib/llm/spend-pool.ts, spend-guard.ts, owner-guard.ts)

1. **Reserve before the call.** The call's worst case is raised in the day and month rows, but only `WHERE` it still
   fits the limit, under the row lock, in one transaction with every window. Two more things happen in the same
   transaction:
   - the reservation is refused if any pending-settlement marker of the owner exists;
   - otherwise the call's own marker (period `p:<id>`) is written.

   Refused: no call.
2. **One unsettled call per owner.** A reservation that meets an open marker waits for it, for a bounded time
   (`ownerGuarded`: 10 s, `DAZL_SPEND_BUSY_WAIT_MS`; the scan runner: up to the in-flight deadline), then is refused
   `busy`.
   - A marker older than `PENDING_STALE_S` (5 min; a completion times out after 150 s), or one marked failed, refuses
     with `accounting_unsettled` until an operator removes it.
   - Removing it does not touch the reservation in the windows, so the uncertain cost is never released.
3. **Settle after the call**, in one transaction that removes the marker. The cost basis:
   - the **served** model's listed price (a dated id is priced as its alias);
   - input and output tokens;
   - cache writes at 2x input (the higher listed write price; the usage does not say which);
   - cache reads at 0.1x.

   An overrun is recorded past the limit and refuses every later reservation. A retry after a partial failure is a
   no-op once the marker is gone. A missing window row throws instead of changing nothing.
4. **No usage:** the worst-case reservation stands and the marker goes.
5. **Unknown cost** (an unpriced served model, or invalid counts): the day counts as spent; the month keeps the
   reservation.
6. **Provider error:** the reservation stands (the vendor may have billed it) and the marker goes.
7. **Settle cannot be saved** (retried once): the call's result is withheld with `SpendAccountingFailed`. This is
   never a `SpendRefused`, so qualification keeps its claim and is not re-billed.
   - The marker is marked failed at once.
   - If the store is down for that too, the process writes it before its next reservation for the owner and retries
     every 5 s.
   - Until it is written, the still-open marker refuses everyone (rule 2).

Every state above is a row in `test/spend-state-matrix.test.ts` (calls, pool rows, next admission, qualification
claim), on both engines, including two SQLite connections to one file as two instances.

## Not covered yet (#363 stays open)

- **Scan runner completions** now settle to the vendor-reported usage (owner pool and job run budget; trial scans unchanged and OFF). A call whose cost could not be saved ends the scan as `accounting_failed` (never retried, never an empty result). The runner writes no pending marker. A crash leaves the worst-case reservation counted. The stale-lease reaper and the shutdown handoff do NOT re-run a job that has a paid call of its current attempt still `reserved` (scan_spend_calls): it ends `accounting_uncertain`, because the vendor may have billed that call. A job with nothing unsettled is retried as before (up to MAX_ATTEMPTS) and an interruption between paid steps can repeat unbilled work. A crash cannot be told apart from a call that was reserved but never sent, so that case also fails closed.
- **OpenAI is not supported under a named owner's pool or a run budget** (an account on the default caps is priced at the transport, gpt-4.1 at its Priority rate, see the scan cap table): no OpenAI model is in the price table (`PRICES_USD_PER_M` holds only `claude-sonnet-4-5`), so every reservation is refused `model_unpriced`. The default `gpt-4.1` is listed at $2 / $8 per 1M input / output tokens on https://developers.openai.com/api/docs/models/gpt-4.1 (marked Deprecated there); it was NOT added, because OpenAI usage counts cached input inside prompt tokens and the settle math was written for Anthropic's usage fields.
- **Per-play limits** exist only for scans (`run_budget.max_usd`). Polish, follow-ups and qualification for a play
  count against the owner pool, not a per-play limit.
- **TinyFish and Apollo/PDL** are bounded by counts, not dollars, outside a scan (inside one, the hard per-scan cap
  also prices them). For BYOK enrichment that is the disclosed limit: the workspace credit pool (day/month credits per
  tenant) is persistent and atomic. Each workspace sets its own day/month limits in Settings > Enrichment (an
  operator env value is the fallback per window); #363 is only PART done: scan-runner settle, per-play caps, the
  cost-disclosure threshold and live acceptance of reserve-before-call on real paid paths remain.
- **Credit holds** are rows in `tenant_spend_pools` (period `ch:<9 base36>`, units/time/provider stored on the row). Settled or refunded holds are deleted in the same transaction as the pool move. A hold whose charge is unknown (crash, failed or unanswered call) KEEPS its row and its reservation: those rows are never pruned automatically. Growth is one small row per unknown-charge lookup; any later cleanup needs explicit retention authority and must not release an unsettled reservation.
- **Export and deletion of credit records**: the tenant export translates credit limit, usage and hold rows into labelled credit records (provider, window, credits, reservation time; `tenant_spend_pools(credit rows).reserved_usd/reported_usd/calls/period` listed in `redacted_columns`, scoped to credit rows; USD pool rows export raw), never credits or an epoch as USD. Deletion scope is unchanged: the rows are erased with the tenant, including an unsettled hold. No retention or pruning was added; whether an unsettled hold should outlive deletion is an owner decision (not made).
- **Disclosure:** the prelaunch estimate (lib/scan/estimate-request.ts) reads the owner pool rows.
  - Proved: a stale or failed pending marker blocks the estimate with the reason (`accounting_unsettled`), and
    `POST /api/scan` refuses with 409 and creates no job, the same rule the pool enforces. A fresh marker does not block.
  - Still to prove:
    - "already reserved" now includes settled costs, so the label should say "reserved or spent";
    - its included/excluded costs;
    - the "estimate" vs "reported" labels;
    - that the threshold/stop events a user sees match this enforcement.
- **Operator removal of a failed or stale marker** is a manual store edit today. Never infer a marker's purpose
  from a matching tenant, amount, or timestamp. Before native search holds had linked call IDs, a legacy marker
  cannot safely be classified as native search by the app.
- **Native Claude Web Search only:** future named-owner reservations share a typed marker ID with their exact
  SQLite transport call. A different scan can proceed after both the call and terminal failed attempt have aged
  past the stale-marker period, only if the pinned own-key search is still unresolved and fully reserved in the
  old job and its original UTC day and month. Neither row is deleted or repriced; the old run still cannot
  replay or settle from a delayed callback after losing ownership. A missing link, an active attempt, an unrelated
  marker or a non-scan guard still blocks as before. A legacy marker can qualify only from the strict normal
  finish receipt (explicit unknown native actual), named-owner estimate evidence, exact owned native error
  ledgers and exact old-period accounting. A bare stale reaper is not that evidence. On the first permitted
  distinct reservation the app durably attests that association without adjusting the old charge or marker,
  so report retention does not change admission. A missing job, call, or original accounting window still
  fails closed; withdrawal of the tenant removes its accounting records under the tenant lifecycle rules.

## A request that may have been billed is never re-run automatically (#363)

Each paid model request writes a durable `scan_spend_calls` row ('reserved') BEFORE it is sent, on every path (hard cap, owner pool, job budget).
Afterwards the row is settled as described under the hard per-scan cap above. The failure classes are:

| Outcome of the request | Row | What happens |
| --- | --- | --- |
| Vendor answered a documented rejection (400, 401/403, 404, 413, 429) | settled/kept | The vendor docs name these rejections but do NOT say they are unbilled, so dazl does not claim 'uncharged' and does NOT retry automatically. The scan ends `provider_rejected` / `provider_rate_limited` (key errors stay `key_rejected`); no further model request in that attempt; the owner starts a new scan on purpose. The call stays counted (`kept`), unless the answer is on the proven-refusal allow-list of step 3 above, which settles it at USD 0. |
| Timeout or dropped connection after send, 5xx, or a lost body on a successful response | stays 'reserved' | May have been billed. The scan ends `accounting_uncertain`; no further paid request of any vendor in that attempt. Parallel healthy in-flight calls are not refused; no automatic retry. |
| Complete malformed mixed-plan reply with readable usage | 'kept' | The worst-case cash hold remains and the readable model estimate stays counted. The existing bounded format fallback can run only if its reservation fits. |
| Ordinary model hold abandoned by its own worker on graceful shutdown | 'kept' (`interrupted_kept`) | Hand-back can requeue only when no unresolved hold remains. |
| Crash with a row still 'reserved', or shutdown with a durable or unsaved `maybe_billed` marker | 'reserved' | Reclaim and hand-back end the job `accounting_uncertain` instead of re-running it. |
| Process died before the request was sent | 'reserved' | Indistinguishable from the line above, so it is treated the same: a conservative false positive in dazl's own ledger. |

The worst-case reservation of an uncertain call stays counted in every window (no automatic release). The owner starts a new scan on purpose.
That amount is dazl's cost, never the person's charge (#2124; owner rule 2026-12-12, a failed search is never charged): the stopped search's
outcome says dazl did not charge the person, and its Try again is that new scan on purpose, through the same reservation and limits as any search.
Across paid vendors (model, TinyFish search/fetch, Apollo org/people, PDL, render), an unresolved transport outcome after possible dispatch
leaves the hold 'reserved', so automatic replay fails closed. A complete mixed-plan reply with malformed content and readable usage is not a lost
receipt: it becomes 'kept' as shown above. Documented vendor rejections (400, 401, 403, 404, 413, 429; PDL 404 = no match, not billed)
also keep the hold unless the response proves no charge. That list is a reviewed ASSUMPTION: the
Anthropic (https://docs.anthropic.com/en/api/errors) and OpenAI (https://developers.openai.com/api/docs/guides/error-codes) pages name these as rejected-request
errors but state no billing guarantee. A scan that carries on after a swallowed non-model failure still finishes normally; its 'reserved' row only matters if it is later retried.
Trade-off: a transient TinyFish timeout followed by a worker restart now ends the scan accounting_uncertain instead of re-running it. That is the intended fail-closed price.
Apollo/PDL credit holds have their own durable replay rule (enrich-credit-pool C6d) and are unchanged.
