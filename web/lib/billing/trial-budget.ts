// What dazl spends on free trial scans (owner decision 2026-10-28: new users get real results with no API key, on
// dazl's own keys), held by hard ceilings and abuse limits. lib/scan/trial.ts keeps the per-account scan count and the
// per-IP throttle; this module decides whether dazl can afford one more trial scan right now, and for whom.
//
// Funded trials stay OFF until Gagan approves the spend directly: with any number below unset, no trial scan runs. The
// numbers Instinct proposed (not approved spend) are $0.30 a scan, $1 per trial account in total, $10 a day globally.
//
// Three ceilings, each a hard bound on money spent, not an estimate:
//   - per scan (DAZL_TRIAL_SCAN_RESERVE_USD): the runner's guard reserves every paid step's MAXIMUM cost before the step
//     is sent and refuses a step that does not fit (lib/scan/runner.ts). A step whose cost cannot be bounded is never
//     made on a trial: the model's own web search (its search results are billed input with no limit dazl can set) is
//     refused, so a trial's web research is TinyFish, at a fixed price per search and per fetched URL. Model calls are
//     bounded by their prompt's UTF-8 bytes plus a margin, and their max_tokens. Failed calls and retries keep their
//     reservation; a re-claimed attempt starts from what the job already reserved (scan_jobs.spend_reserved_usd).
//   - per trial account, in total across all days (DAZL_TRIAL_ACCOUNT_TOTAL_USD), and
//   - globally per day (DAZL_TRIAL_GLOBAL_DAILY_USD; #1621, and #2054 as corrected on review: the day is the platform's
//     UTC day for every account - the ceiling is platform money and keeps ONE day; an account's own zone governs
//     per-account limits and shown reset times, never this ceiling. See trialDay and globalDailyCapUsd): checked at admission, in one transaction every admission takes
//     in turn (the trial_budget_lock row), so concurrent workers and instances cannot admit against the same room. A
//     scan counts as its full reserve until ALL its paid work has ended - the scan, then its enrichment (buyer fit is
//     a guarded model call after the scan reads 'done') - which the runner records as the reservation's settled_at at
//     the very end of the run (settleTrialReservation), with that run's attempt number. Only when the scan is finished
//     AND its current attempt is the settled one does it count as what it recorded as spent: a retry (queued, or
//     claimed again, which raises the attempt) counts as the full reserve again until that attempt settles.
//     For the day's ceiling, a scan admitted on an earlier day also counts unless its current attempt settled before
//     today began, so work that runs past midnight (a retry included) is charged to both days, never to neither.
// Attempts: at most TRIAL_SCANS_PER_ACCOUNT (3) admitted trial scans per account that can cost dazl money, counted at
// admission under the same lock: a failed or cancelled scan keeps its place once any paid step was reserved; only a
// scan that failed before any cost releases it (releasedBeforeCost).
// Admission (admitTrialScan) also requires a verified Google account (#1095: except a confirmed password account's first
// scan, see PASSWORD_TRIAL_SCANS), and one trial per company email domain: a domain with evidence that it is one
// company's own (companyDomainUsed). Every other domain counts per account, with a few new accounts a day per domain
// that is not a listed mailbox provider (DAZL_TRIAL_NEW_ACCOUNTS_PER_DOMAIN_DAY, domainStartsBooked). Owner-funded calls outside a scan are off: the search-profile preview of a trial
// account returns the plain profile with no model call (lib/scan/runner.ts previewIcp). "Fill the profile from my
// website" may run on the trial key for a keyless account (#409, lib/scan/trial-site-read.ts): it is paid work in this
// same wallet, a 'site_read' reservation of TRIAL_SITE_READ_RESERVE_USD admitted under the same lock and ceilings
// (account total, day, across midnight), counted at its full reserve until its single model call settles to the cost
// the provider reported, in full even above the reserve. A failed or unreported call is settled AT its full reserve
// (settleTrialSiteRead with null): it keeps costing the account its reserve, but it ends, so it does not count toward
// every later day's global ceiling. A read that never settles at all (the process died between admission and settle)
// is treated as ended READ_GRACE_S after it was admitted for the day ceiling, and keeps its reserve for the account.
// It is not one of the scan attempts.
import { recordedJobCostUsd, SUBSCRIPTION_TRIAL_DEBIT_SQL } from '../scan/job-cost.ts'
import { apiKeyAccess } from '../llm/model-access.ts'
import { isStaging } from '../staging.ts'
import type Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'
import { captureError } from '../ops/errors.ts'
import { asDb, type Db, type DbLike, type Param, type Tx, type TxBody } from '../db/client.ts'
import { operatorKey, TRIAL_SCANS_PER_ACCOUNT } from '../scan/trial.ts'
import { FALLBACK_ZONE, dateInZone, dayNumber, dayStartUnix } from '../account-zone.ts'
import { trialIdentity } from '../auth/email-identity.ts'
import { registrable } from '../verifier/text.ts'
import { monthStartSeconds, PRO_PLAN_SQL, proAllowance, proMonthMaxUsd, type ProAllowance } from './pro-allowance.ts'
import type { ProSearchOffer } from './pro-offer-copy.ts'

export function migrateTrialBudget(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trial_reservations (
      id          TEXT PRIMARY KEY,
      tenant_id   TEXT NOT NULL,
      job_id      TEXT,
      reserve_usd REAL NOT NULL CHECK (reserve_usd > 0),
      day         INTEGER NOT NULL,
      created_at  INTEGER NOT NULL,
      settled_at  INTEGER,
      settled_attempt INTEGER
    );
    CREATE INDEX IF NOT EXISTS trial_reservations_day ON trial_reservations (day, tenant_id);
    CREATE TABLE IF NOT EXISTS trial_budget_lock (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL DEFAULT 0);
  `)
  // #409: distinguish a scan from a website read. A scan's spent_usd holds only TinyFish debits not priced by its cash cap.
  const cols = (db.prepare('PRAGMA table_info(trial_reservations)').all() as { name: string }[]).map(c => c.name)
  if (!cols.includes('kind')) db.exec("ALTER TABLE trial_reservations ADD COLUMN kind TEXT NOT NULL DEFAULT 'scan' CHECK (kind IN ('scan', 'site_read'))")
  if (!cols.includes('spent_usd')) db.exec('ALTER TABLE trial_reservations ADD COLUMN spent_usd REAL CHECK (spent_usd IS NULL OR spent_usd >= 0)')
  // #1910: when this account's one give-back was written on this reservation (givenBack below). The index is the bound: one per account.
  if (!cols.includes('given_back_at')) db.exec('ALTER TABLE trial_reservations ADD COLUMN given_back_at INTEGER')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS trial_reservations_given_back ON trial_reservations (tenant_id) WHERE given_back_at IS NOT NULL')
}

// The most one trial-funded website read may cost: reserved before its model call (lib/scan/icp-from-site.ts bounds
// the call to fit it with a spend guard).
export const TRIAL_SITE_READ_RESERVE_USD = 0.05
// A read's single call is bounded (the provider timeout, lib/llm/provider.ts) to far less than this. An unsettled read
// older than this counts as ended for the day ceiling (its reserve stays on the account), so a crash between admission
// and settle cannot hold a slice of every later day's global budget.
export const READ_GRACE_S = 3600

export interface TrialCaps {
  reserveUsd: number; accountTotalUsd: number; globalDailyUsd: number
}
const positive = (v: string | undefined) => { const n = Number(v); return v !== undefined && v.trim() !== '' && Number.isFinite(n) && n > 0 ? n : null }
const nonNegative = (v: string | undefined) => { const n = Number(v); return v !== undefined && v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : null }
// null unless all three money limits are set: no ceiling, no trial. #1602: a free scan runs on Claude (dazl's own Anthropic key,
// checked by trialFundable and the scan route) and needs nothing else. It used to require a second search service's key and two of its
// prices as well, so switching that service off switched free scans off for every new account.
export function trialCaps(env: Record<string, string | undefined> = process.env): TrialCaps | null {
  const reserveUsd = positive(env.DAZL_TRIAL_SCAN_RESERVE_USD), accountTotalUsd = positive(env.DAZL_TRIAL_ACCOUNT_TOTAL_USD), globalDailyUsd = positive(env.DAZL_TRIAL_GLOBAL_DAILY_USD)
  if (!reserveUsd || !accountTotalUsd || !globalDailyUsd) return null
  return { reserveUsd, accountTotalUsd, globalDailyUsd }
}
// What the older engine charges a free scan for each TinyFish search and fetched URL (0 is allowed, but both must be set). Only that
// engine reads it, and only with TinyFish switched on by name; a free scan with no price here makes no TinyFish call. Not part of
// whether a free scan is offered.
export function trialTinyfishPrices(env: Record<string, string | undefined> = process.env): { searchUsd: number; fetchUsd: number } | null {
  const searchUsd = nonNegative(env.DAZL_TRIAL_TINYFISH_SEARCH_USD), fetchUsd = nonNegative(env.DAZL_TRIAL_TINYFISH_FETCH_USD)
  return searchUsd === null || fetchUsd === null ? null : { searchUsd, fetchUsd }
}

// #409 admission isolation: the money ceilings every trial-funded admission is checked against - the account's total
// and the deployment's day. A website read needs only these (plus its own gates: lib/scan/trial-site-read.ts operator
// key, DAZL_TRIAL_SITE_READS_PER_DAY, DAZL_TRIAL_SITE_READ_ALLOWLIST); a trial scan needs ALL of trialCaps (its own
// per-scan reserve and TinyFish prices on top). So a deployment can fund one allowlisted website read with
// DAZL_TRIAL_SCAN_RESERVE_USD (or the TinyFish prices) left unset, and trial scans stay OFF for every account - before
// this, enabling a read required the full scan config, which opened trial scans to every eligible signup. Both default
// OFF: null unless both ceilings are set to a positive number.
export interface TrialWallet { accountTotalUsd: number; globalDailyUsd: number }
export function trialWalletCaps(env: Record<string, string | undefined> = process.env): TrialWallet | null {
  const accountTotalUsd = positive(env.DAZL_TRIAL_ACCOUNT_TOTAL_USD), globalDailyUsd = positive(env.DAZL_TRIAL_GLOBAL_DAILY_USD)
  return accountTotalUsd && globalDailyUsd ? { accountTotalUsd, globalDailyUsd } : null
}

// Whether a trial scan could actually be admitted right now (#668 review): the operator key alone is not enough -
// admitTrialScan also requires trialCaps() to resolve, and a deployment can have the key set with the ceilings/TinyFish
// config absent (production was in exactly that state). The one helper every "is the trial on" copy/claim must share,
// so the sign-up page, Settings and admission itself cannot drift from each other.
export const trialFundable = (env: NodeJS.ProcessEnv = process.env): boolean => !!operatorKey(env) && trialCaps(env) !== null
// The Pro offer's included searches are admitted on this same path (admitTrialScan with includedPlan), so the configured count
// is offered as runnable only while trialFundable is. The offer takes its count and its readiness from here together.
export const proSearchOffer = (env: NodeJS.ProcessEnv = process.env): ProSearchOffer =>
  ({ includedSearches: proAllowance(env)?.searchesPerMonth ?? 0, ready: trialFundable(env) })

// Mailbox providers anyone can sign up to: the one-trial-per-domain rule would lock out everyone else on them, so these
// count per account only (a verified Google account each). This list is only the fast path: it can never name every
// regional provider, webmail service and university, so a domain that is not on it is NOT taken for a company by that
// alone (companyDomainUsed below asks for evidence).
export const CONSUMER_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.de', 'web.de', 'mail.com', 'zoho.com', 'yandex.com',
  'yandex.ru', 'mail.ru', 'qq.com', '163.com', '126.com', 'naver.com', 'rediffmail.com', 'hotmail.co.uk', 'yahoo.co.uk', 'yahoo.co.in', 'outlook.in'])
export const emailDomain = (email: string) => email.trim().toLowerCase().split('@')[1] ?? ''
// GetFoolish/dazl-qa#1: national and regional mailbox and internet providers, and the regional spellings of the big ones. They are
// public mailboxes exactly like the list above, so for the free search they count per account in the same way. Without this, such a
// provider falls under the rules for an unknown domain (domainStartsBooked: three new accounts a day; companyDomainUsed: one trial once
// two accounts saved a page under the provider's name), which is right for a domain nobody knows and wrong for a provider with millions
// of unrelated users. Kept apart from CONSUMER_DOMAINS because that list is also read by lead finding (lib/signals/first-party.ts),
// which this must not change. Only a provider whose addresses anyone can get belongs here: never a disposable-mail service, never a
// forwarding service that hands one person any number of addresses, and never a domain a company's own staff use.
export const REGIONAL_MAILBOX_DOMAINS = new Set<string>([
  // Google, Microsoft, Yahoo, Apple, Proton, GMX, Zoho and other worldwide services, regional spellings
  'yahoo.fr', 'yahoo.de', 'yahoo.it', 'yahoo.es', 'yahoo.ca', 'yahoo.com.br', 'yahoo.com.ar', 'yahoo.com.mx', 'yahoo.com.au', 'yahoo.co.jp', 'yahoo.co.id', 'yahoo.in', 'yahoo.ro', 'rocketmail.com', 'hotmail.fr', 'hotmail.de', 'hotmail.it', 'hotmail.es', 'hotmail.com.br', 'hotmail.ca', 'outlook.fr', 'outlook.de', 'outlook.es', 'outlook.it', 'outlook.com.br', 'live.co.uk', 'live.fr', 'live.de', 'live.it', 'live.nl', 'live.ca', 'live.com.mx', 'windowslive.com', 'pm.me', 'protonmail.ch', 'gmx.net', 'gmx.at', 'gmx.ch', 'gmx.fr', 'gmx.co.uk', 'gmx.us', 'zohomail.com', 'fastmail.com', 'fastmail.fm', 'tutanota.com', 'tutamail.com', 'tuta.io', 'hey.com', 'email.com', 'usa.com',
  // Russia, Ukraine and neighbours
  'ya.ru', 'yandex.ua', 'yandex.by', 'yandex.kz', 'bk.ru', 'list.ru', 'inbox.ru', 'internet.ru', 'rambler.ru', 'ukr.net', 'i.ua', 'meta.ua',
  // China, Korea, Japan
  'vip.qq.com', 'foxmail.com', 'yeah.net', 'vip.163.com', 'sina.com', 'sina.cn', 'vip.sina.com', 'sohu.com', '139.com', '189.cn', 'aliyun.com', 'daum.net', 'hanmail.net', 'nate.com', 'kakao.com', 'docomo.ne.jp', 'ezweb.ne.jp', 'softbank.ne.jp', 'nifty.com',
  // Italy
  'libero.it', 'virgilio.it', 'tiscali.it', 'alice.it', 'tin.it', 'fastwebnet.it', 'inwind.it', 'iol.it', 'email.it',
  // France
  'orange.fr', 'wanadoo.fr', 'free.fr', 'sfr.fr', 'laposte.net', 'neuf.fr', 'bbox.fr', 'numericable.fr',
  // Germany, Austria, Switzerland
  't-online.de', 'freenet.de', 'arcor.de', 'posteo.de', 'mailbox.org', 'kabelmail.de', 'aon.at', 'chello.at', 'bluewin.ch',
  // Poland, Czechia, Slovakia, Hungary, Bulgaria, the Baltics
  'wp.pl', 'o2.pl', 'onet.pl', 'onet.eu', 'op.pl', 'interia.pl', 'interia.eu', 'poczta.onet.pl', 'poczta.fm', 'tlen.pl', 'gazeta.pl', 'seznam.cz', 'email.cz', 'post.cz', 'centrum.cz', 'volny.cz', 'atlas.cz', 'azet.sk', 'centrum.sk', 'zoznam.sk', 'freemail.hu', 'citromail.hu', 'abv.bg', 'mail.bg', 'inbox.lv',
  // Brazil, Portugal, Spain
  'uol.com.br', 'bol.com.br', 'terra.com.br', 'ig.com.br', 'sapo.pt', 'iol.pt', 'clix.pt', 'telefonica.net',
  // Netherlands, Belgium
  'ziggo.nl', 'kpnmail.nl', 'planet.nl', 'home.nl', 'hetnet.nl', 'xs4all.nl', 'telenet.be', 'skynet.be',
  // United Kingdom and Ireland
  'btinternet.com', 'btopenworld.com', 'virginmedia.com', 'ntlworld.com', 'blueyonder.co.uk', 'talktalk.net', 'tiscali.co.uk', 'sky.com', 'eircom.net',
  // United States and Canada
  'comcast.net', 'verizon.net', 'att.net', 'sbcglobal.net', 'bellsouth.net', 'cox.net', 'charter.net', 'earthlink.net', 'optonline.net', 'juno.com', 'shaw.ca', 'rogers.com', 'sympatico.ca', 'telus.net', 'videotron.ca',
  // Australia, New Zealand, Israel, Turkey
  'bigpond.com', 'bigpond.net.au', 'optusnet.com.au', 'xtra.co.nz', 'walla.co.il', 'walla.com', 'mynet.com',
])
// Whether anyone can get an address at this exact domain (a sub-domain or a look-alike is another domain).
export const isMailboxProvider = (domain: string) => CONSUMER_DOMAINS.has(domain) || REGIONAL_MAILBOX_DOMAINS.has(domain)

// #2054, corrected on review (Ziggy): the shared daily allowance is platform money, so its day is ONE platform
// day - the UTC day - for every account. The day bucket written on a reservation, the ledger's 'today' sums and
// globalDailyCapUsd's day are all this platform day; if each account's day were its own zone's, the buckets would
// split by zone and the day's total spend could pass the global ceiling. An account's own zone still governs what
// is genuinely the account's (lib/scan/trial.ts's per-account scan count, the send day in
// lib/outreach/send-budget.ts, and every shown reset time) - never this ceiling.
// (#1621 before this: the day was Toronto's for every account; the first #2054 build made it the admitting
// account's own, which is what the correction above reverses for the global ceiling only.)
// trialDate / trialDay / trialDayStart stay zone-parameterized: they are the general day math
// (lib/account-zone.ts) other surfaces use with the zone that owns the day in question. This wallet only ever
// passes the platform zone (UTC, FALLBACK_ZONE). A day is numbered by its calendar date in the zone (days since
// 1970-01-01).
// The calendar date at this moment in the given zone, as YYYY-MM-DD.
export function trialDate(nowS: number, zone: string): string {
  return dateInZone(nowS, zone)
}
export const trialDay = (nowS: number, zone: string) => dayNumber(nowS, zone)
// The moment (unix seconds) that day starts in the given zone, exact on clock-change days too.
export function trialDayStart(day: number, zone: string): number {
  return dayStartUnix(day, zone)
}
// The platform day: the UTC day number of an instant, and the unix second a platform day starts (its UTC midnight).
const platformDay = (nowS: number) => trialDay(nowS, FALLBACK_ZONE)
const platformDayStart = (day: number) => trialDayStart(day, FALLBACK_ZONE)
// #1621 (owner): on launch day, Friday 2026-11-27 (the platform day, UTC - #2054 as corrected: the lift is a property of the platform day, not of any account's local date), the shared daily allowance of $13.33 is $40; from midnight it is
// $13.33 again, with nothing to switch by hand. The built-in rule lifts exactly that configured amount (LAUNCH_DAY.fromUsd) and no
// other: a deployment (or a test) configured with any other DAZL_TRIAL_GLOBAL_DAILY_USD keeps its own ceiling on that date too.
// DAZL_TRIAL_GLOBAL_DAILY_BY_DATE replaces the rule with dates that apply whatever the configured amount
// ("2026-11-27=40,2026-12-04=25"; set it to "off" for no special days).
export const LAUNCH_DAY = { date: '2026-11-27', fromUsd: 13.33, toUsd: 40 } as const
export function globalDailyCapUsd(baseUsd: number, day: number, env: Record<string, string | undefined> = process.env): number {
  const date = new Date(day * 86_400_000).toISOString().slice(0, 10)
  const raw = env.DAZL_TRIAL_GLOBAL_DAILY_BY_DATE
  if (raw === undefined) return date === LAUNCH_DAY.date && Math.abs(baseUsd - LAUNCH_DAY.fromUsd) < 1e-9 ? LAUNCH_DAY.toUsd : baseUsd
  for (const part of raw.split(',')) { const [d, v] = part.split('=').map(x => x.trim()); const n = positive(v); if (d === date && /^\d{4}-\d{2}-\d{2}$/.test(d) && n) return n }
  return baseUsd
}

// The reason a free-trial scan stopped at its budget (scan_jobs.error) and why its leads are in review (leads.review_reason).
export const TRIAL_BUDGET_REASON = 'trial_budget_reached'

// Every reason a free-trial scan can be refused. The copy for each (lib/trial-copy.ts TRIAL_REFUSAL_COPY) is checked
// against this list, so a new reason cannot ship without words a customer can read (#1095).
export const TRIAL_REFUSALS = ['not_configured', 'google_required', 'domain_used', 'attempts_cap', 'account_total_cap', 'global_daily_cap', 'released_attempts_cap', 'plan_month_cap'] as const
export type TrialRefusal = typeof TRIAL_REFUSALS[number]
type TrialDecision = TrialRefusal | 'password_attempts_cap'

const publicTrialRefusal = (reason: TrialDecision | null): TrialRefusal | null =>
  reason === 'password_attempts_cap' ? 'google_required' : reason
// #402: the account setup every free-trial run (scan or website read) needs before admission, as the product truth record's
// `requires` tokens (lib/product-truth.ts). refusal() below enforces exactly this list, so the record and the gate cannot drift.
export const TRIAL_REQUIRES = ['google_account'] as const
// TEST-ONLY (#1037 item 3: check a brand-new account's first play on staging without a Google sign-in). Active ONLY when
// DAZL_ENV=staging; DAZL_STAGING_TRIAL_NO_GOOGLE names exact test addresses (comma-separated, no wildcards) that skip ONLY the Google
// prerequisite - every other trial gate (domain, attempts, account total, global daily) still applies. Inert everywhere else, so the
// product truth record's requirement stays true for every real account.
export function stagingTrialWithoutGoogle(email: string, env: Record<string, string | undefined> = process.env): boolean {
  if (!isStaging(env)) return false
  const list = (env.DAZL_STAGING_TRIAL_NO_GOOGLE ?? '').split(',').map(x => x.trim().toLowerCase()).filter(x => x && !x.includes('*'))
  return list.includes(email.trim().toLowerCase())
}
const GOOGLE_SQL = "SELECT 1 AS x FROM oauth_identities WHERE provider = 'google' AND user_id = ?"
// One check per listed prerequisite: a token added to TRIAL_REQUIRES without its check here does not typecheck, so the record can
// never advertise a prerequisite the gate does not enforce.
const TRIAL_REQUIREMENT_CHECKS: { [K in typeof TRIAL_REQUIRES[number]]: { refusal: TrialRefusal; sql: string } } = {
  google_account: { refusal: 'google_required', sql: GOOGLE_SQL },
}
export type Admission = { ok: true; reservation: string } | { ok: false; reason: TrialRefusal }

// #1095 (owner, 2026-11-23: "let password users run free scans"): an account made with a password runs its FIRST search free
// without Google. This narrows the Google guard, on purpose, and only this far:
//   - only PASSWORD_TRIAL_SCANS (1) scan, and the website reads that come before it in onboarding (2026-11-24); the second free scan,
//     and any website read after that one scan is used, still needs Google
//     (refused google_required, which the screens answer with Link Google). The first search counts toward the usual three.
//   - the address must be confirmed (users.email_verified_at): a sign-up made where dazl can send mail cannot sign in before that.
//   - one per mailbox: a +tag alias, or a Gmail address that differs only by dots or googlemail.com, of a mailbox that already drew
//     on the trial is refused, on every domain that is not a company domain with a used trial (dazl-qa#1: before, only on the listed
//     consumer domains); one trial per company domain (companyDomainUsed) covers those.
//   - every money ceiling (per scan, per account, per day) and the per-network daily throttle (lib/scan/trial.ts) are unchanged,
//     so the most this can cost dazl in a day is the same DAZL_TRIAL_GLOBAL_DAILY_USD as before.
// DAZL_TRIAL_PASSWORD_FIRST_SCAN=0 switches it off (every free scan needs Google again).
export const PASSWORD_TRIAL_SCANS = 1
export const passwordTrialOn = (env: Record<string, string | undefined> = process.env) => !['0', 'off', 'false', 'no'].includes((env.DAZL_TRIAL_PASSWORD_FIRST_SCAN ?? '').trim().toLowerCase())
const GMAIL = ['gmail.com', 'googlemail.com']
// The mailbox an address delivers to, as far as dazl can tell without asking the provider: lower case, no +tag, and on Gmail no dots.
// #1801: the definition lives in lib/auth/email-identity.ts (trialIdentity), shared and pinned by its own suite; this is the same function.
export const canonicalMailbox = trialIdentity
// OPERATOR SWITCH (#1579): DAZL_TRIAL_QA_EXEMPT names the acceptance tester's account(s), by exact address (comma-separated; an entry
// with a * or without an @ is ignored; unset or empty = nobody, and nothing here changes for anyone). A listed account is not stopped by
// the limits that count one account or one network, for a free scan or a free website read:
//   - here (refusal, trialScanAllowance): the Google sign-in (a confirmed address is still required, as for every password account),
//     one trial per company domain, the new accounts per domain per day (DAZL_TRIAL_NEW_ACCOUNTS_PER_DOMAIN_DAY), the scan attempts, the account's dollar total, the one-scan allowance of a password account;
//   - lib/scan/trial.ts: the account's scan count and the per-network scans per day;
//   - lib/scan/trial-site-read.ts: the account's three website reads per 30 days, the per-network reads per day, and the allowlist
//     (a listed account counts as on it);
//   - app/api/scan/route.ts: the plan's monthly scan quota.
// What still binds it, unchanged: the trial must be configured (not_configured), the GLOBAL daily ceiling (the money guard: its work
// reserves and settles in the same ledger and counts toward the day like anyone's, so the day's spend can never pass
// DAZL_TRIAL_GLOBAL_DAILY_USD because of it), the per-scan reserve, the deployment's website reads per day, sign-in and confirmation.
// The address is matched exactly (trimmed, lower case), as stagingTrialWithoutGoogle does: a +tag alias or a Gmail dot variant of a
// listed address is another account and is NOT exempt.
export function trialQaExempt(email: string, env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.DAZL_TRIAL_QA_EXEMPT ?? ''
  if (!raw.trim()) return false
  const me = email.trim().toLowerCase()
  return raw.split(',').map(x => x.trim().toLowerCase()).some(x => x.includes('@') && !x.includes('*') && x === me)
}
// The same, for a caller that holds only the account's id. No query at all while the switch is unset.
export async function trialQaExemptAccount(db: Db, userId: string, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  if (!(env.DAZL_TRIAL_QA_EXEMPT ?? '').trim()) return false
  const u = await db.get<{ email: string }>('SELECT email FROM users WHERE id = ?', [userId])
  return !!u && trialQaExempt(String(u.email), env)
}
const VERIFIED_SQL = 'SELECT 1 AS x FROM users WHERE id = ? AND email_verified_at IS NOT NULL'
// One trial per COMPANY domain (owner, 2026-12-07; GetFoolish/dazl-qa#1). Whether this account's email domain is one company's own
// domain whose trial another account already drew on (a scan, or a website read). An address at a domain that is not in
// CONSUMER_DOMAINS used to be taken for a company address by that alone, so unrelated people on the same regional mailbox provider,
// webmail service or university were refused once one of them had used a free search. Now the domain is held to one trial only on
// evidence, from BOTH accounts, that it is one company's:
//   - the account asking AND an account at the domain that already drew on the trial each saved a business website (users.website,
//     Settings and onboarding) on the email domain, compared by registrable domain (www, sub-domains and paths do not matter). One
//     account's website alone proves nothing: a page hosted under a mailbox provider's name, or a university's site saved by a
//     student address, is ordinary, and must not close the provider to everyone else or to that account; or
//   - the account asking shares a workspace (memberships) with an account at the domain that drew on the trial.
// An account that already holds a reservation of its own is never refused here: the website is saved after the trial starts, so
// evidence can appear later, and it must not take a started trial away (so only accounts that drew BEFORE the asker's first
// reservation count, and a new starter has none).
// With no evidence the domain counts per account, like a listed consumer domain: passwordPathOpen holds it to one free search per
// mailbox on the password path, and domainStartsBooked to a few new accounts a day. A listed consumer domain is never a company
// domain, whatever website is saved.
// The registrable domain of a saved website or an email domain; null when there is none. Both go through the same URL parsing, so
// an international name compares equal in either spelling.
const siteDomain = (v: string | null | undefined) => {
  const raw = String(v ?? '').trim().toLowerCase()
  return raw ? registrable(/^https?:\/\//.test(raw) ? raw : `https://${raw}`) : null
}
const onDomain = (website: string | null | undefined, domain: string) => {
  const site = siteDomain(website)
  return site !== null && site === (siteDomain(domain) ?? domain)
}
// Every address at exactly this domain, as a LIKE pattern for lower(u.email): a % or _ in the domain is matched literally.
const DOMAIN_LIKE = "lower(u.email) LIKE ? ESCAPE '\\'"
const domainLike = (domain: string) => `%@${domain.replace(/[\\%_]/g, c => `\\${c}`)}`
const HOLDS_SQL = 'SELECT 1 AS x FROM trial_reservations WHERE tenant_id = ? LIMIT 1'
// At most this many saved websites of the domain's earlier accounts are read for the evidence check. Past it (a very large
// provider) evidence can be missed, which admits the account: the money ceilings and the daily starters rule still bind it.
const EVIDENCE_SITES_MAX = 500
function* companyDomainUsed(t: Tx, user: { id: string; email: string }): TxBody<boolean> {
  const domain = emailDomain(user.email)
  if (!domain || isMailboxProvider(domain)) return false
  if (yield* t.get(HOLDS_SQL, [user.id])) return false
  const like = domainLike(domain)
  // Another account on this domain already drew on the trial: a scan, or a website read (#409). A read is paid
  // trial work on dazl's key for that company, so it claims the company's one trial like a scan does; the trial then
  // belongs to the account that started it (its reads and scans), not to a colleague. Flagged for the owner in #444.
  // Pinned by test/trial-site-read.test.ts ("a founder's read claims the company domain").
  if (!(yield* t.get(`SELECT 1 AS x FROM trial_reservations r JOIN users u ON u.id = r.tenant_id
    WHERE u.id <> ? AND ${DOMAIN_LIKE} LIMIT 1`, [user.id, like]))) return false
  if (yield* t.get(`SELECT 1 AS x FROM trial_reservations r JOIN users u ON u.id = r.tenant_id
    JOIN memberships theirs ON theirs.member_id = u.id JOIN memberships mine ON mine.tenant_id = theirs.tenant_id AND mine.member_id = ?
    WHERE u.id <> ? AND ${DOMAIN_LIKE} LIMIT 1`, [user.id, user.id, like])) return true
  const me = yield* t.get<{ website: string | null }>('SELECT website FROM users WHERE id = ?', [user.id])
  if (!onDomain(me?.website, domain)) return false
  const sites = yield* t.all<{ website: string | null }>(`SELECT DISTINCT u.website AS website FROM trial_reservations r JOIN users u ON u.id = r.tenant_id
    WHERE u.id <> ? AND ${DOMAIN_LIKE} AND u.website IS NOT NULL AND u.website <> '' LIMIT ${EVIDENCE_SITES_MAX}`, [user.id, like])
  return sites.some(s => onDomain(s.website, domain))
}
// OPERATOR SWITCH (dazl-qa#1): DAZL_TRIAL_NEW_ACCOUNTS_PER_DOMAIN_DAY, how many accounts at one email domain may START on the trial
// (their first reservation: a scan or a website read) in one platform day. A whole number above 0; unset, 0 or anything else means 3.
// It applies to a domain that is neither a listed consumer provider nor a company domain with a used trial (companyDomainUsed, which
// refuses first). Such a domain used to have one trial in total, which also bounded a domain whose owner can make any number of
// confirmed addresses (catch-all mail, a disposable-mail service); per account, nothing did. This puts a bound back: past the number,
// a NEW account at the domain is refused global_daily_cap ("today's free searches are fully booked", true for its domain) until the
// next platform day - the same UTC day as the global ceiling. An account that already holds a reservation is never refused by it, and
// neither is the acceptance account (DAZL_TRIAL_QA_EXEMPT).
export const TRIAL_NEW_ACCOUNTS_PER_DOMAIN_DAY = 3
export function trialNewAccountsPerDomainDay(env: Record<string, string | undefined> = process.env): number {
  const v = (env.DAZL_TRIAL_NEW_ACCOUNTS_PER_DOMAIN_DAY ?? '').trim()
  return /^[1-9]\d{0,8}$/.test(v) ? Number(v) : TRIAL_NEW_ACCOUNTS_PER_DOMAIN_DAY
}
function* domainStartsBooked(t: Tx, user: { id: string; email: string }, day: number, env: Record<string, string | undefined>): TxBody<boolean> {
  const domain = emailDomain(user.email)
  if (!domain || isMailboxProvider(domain)) return false
  if (yield* t.get(HOLDS_SQL, [user.id])) return false
  // the other accounts at the domain whose first reservation is today's (trial_reservations.day is the platform day it was admitted)
  const started = yield* t.get<{ n: number | string }>(`SELECT COUNT(*) AS n FROM (SELECT r.tenant_id FROM trial_reservations r JOIN users u ON u.id = r.tenant_id
    WHERE u.id <> ? AND ${DOMAIN_LIKE} GROUP BY r.tenant_id HAVING MIN(r.day) = ?) s`, [user.id, domainLike(domain), day])
  return Number(started?.n ?? 0) >= trialNewAccountsPerDomainDay(env)
}
// Whether this account, which has no Google sign-in, may run a free scan on the password path: confirmed address, and no other
// account of the same mailbox has drawn on the trial. A company domain whose trial is used is left to the domain rule in refusal
// (domain_used); every other domain, listed as a consumer provider or not, is held to one free search per mailbox here.
function* passwordPathOpen(t: Tx, user: { id: string; email: string }): TxBody<boolean> {
  if (!(yield* t.get(VERIFIED_SQL, [user.id]))) return false
  const domain = emailDomain(user.email)
  if (!isMailboxProvider(domain) && (yield* companyDomainUsed(t, user))) return true
  const me = canonicalMailbox(user.email)
  for (const d of GMAIL.includes(domain) ? GMAIL : [domain]) {
    const others = yield* t.all<{ email: string }>(`SELECT DISTINCT u.email AS email FROM trial_reservations r JOIN users u ON u.id = r.tenant_id
      WHERE u.id <> ? AND ${DOMAIN_LIKE}`, [user.id, domainLike(d)])
    if (others.some(o => canonicalMailbox(String(o.email)) === me)) return false
  }
  return true
}
// How many free scans the account can have as it stands, for the counter: all of them with Google (or the staging test bypass),
// the first one without. Read-only; admission decides for itself under the lock.
export async function trialScanAllowance(db: Db, userId: string, env: Record<string, string | undefined> = process.env): Promise<number> {
  if (await db.get(GOOGLE_SQL, [userId])) return TRIAL_SCANS_PER_ACCOUNT
  const u = await db.get<{ email: string }>('SELECT email FROM users WHERE id = ?', [userId])
  if (u && (stagingTrialWithoutGoogle(String(u.email), env) || trialQaExempt(String(u.email), env))) return TRIAL_SCANS_PER_ACCOUNT
  return passwordTrialOn(env) ? PASSWORD_TRIAL_SCANS : TRIAL_SCANS_PER_ACCOUNT
}

// A reservation's cost: its reserve while the scan runs (or before it exists, or if creating it failed), then, once the run
// has settled, the job's one recorded cost (lib/scan/job-cost.ts, #1517): what the providers billed for each paid call
// (the per-scan cap ledger), a call that never reported a cost at the amount reserved for it. The difference from the
// worst-case reservation goes back to the allowance, and the scan's page and job record show that same number. The trial
// run guard (spend_reserved_usd) never settles down from its worst case, so it is not the cost of a ledgered scan; it stays
// the record only for a scan from before the cap ledger. A cost that cannot be read counts as the full reserve. The rows: this account's reservations on any day, and every reservation that
// counts toward today (admitted today, or admitted earlier and still running or ended today).
// SETTLED_SQL and settled() are the same rule: the scan is finished and its current attempt's run has settled.
const SETTLED_SQL = "(j.status IN ('done', 'failed') AND r.settled_at IS NOT NULL AND r.settled_attempt = j.attempts)"
const HAS_SAVED_LEADS_SQL = 'EXISTS (SELECT 1 FROM leads l WHERE l.scan_job_id = j.id)'
const LEDGER_SQL = `SELECT r.tenant_id, r.kind, r.reserve_usd, r.spent_usd, r.day, r.created_at, r.settled_at, r.settled_attempt, r.given_back_at, j.status, j.error, j.candidates, j.attempts, j.spend_reserved_usd, j.spend_cap_reserved_usd,
  ${SUBSCRIPTION_TRIAL_DEBIT_SQL} AS subscription_trial_usd, CASE WHEN j.error = 'accounting_uncertain' THEN ${HAS_SAVED_LEADS_SQL} END AS has_saved_leads
  FROM trial_reservations r LEFT JOIN scan_jobs j ON j.id = r.job_id AND j.user_id = r.tenant_id
  WHERE r.tenant_id = ? OR r.day = ? OR (r.day < ? AND ((r.kind = 'site_read' AND COALESCE(r.settled_at, r.created_at + ${READ_GRACE_S}) >= ?)
    OR (r.kind <> 'site_read' AND (NOT COALESCE(${SETTLED_SQL}, FALSE) OR r.settled_at >= ?))))`
export type LedgerRow = { tenant_id: string; kind?: string | null; reserve_usd: number; spent_usd?: number | null; day: number; created_at?: number | null; settled_at: number | null; settled_attempt: number | null; status: string | null; error?: string | null; candidates?: number | null; attempts: number | null; spend_reserved_usd: number | null; spend_cap_reserved_usd?: number | string | null; subscription_trial_usd?: number | null; has_saved_leads?: boolean | 0 | 1 | null; given_back_at?: number | string | null }
const isRead = (r: LedgerRow) => r.kind === 'site_read'
// A website read has ended once its call settled (settled_at); it then counts as the cost the provider reported (or its
// full reserve, for a failed or unreported call). For the day ceiling only, a read that never settled counts as ended
// READ_GRACE_S after it was admitted (see above); its reserve stays on the account.
const readSettled = (r: LedgerRow) => r.settled_at !== null && r.spent_usd !== null && r.spent_usd !== undefined
const readEndedAt = (r: LedgerRow) => r.settled_at !== null ? Number(r.settled_at) : Number(r.created_at ?? 0) + READ_GRACE_S
// Every paid step of the scan has ended: it is finished ('done' or 'failed', not queued for a retry) AND the attempt
// that finished it has settled (a scan reads 'done' before its enrichment, which can still pay for model calls; an
// earlier attempt's settle never releases a later attempt's reserve).
const settled = (r: LedgerRow) => (r.status === 'done' || r.status === 'failed') && r.settled_at !== null && r.settled_attempt !== null && Number(r.settled_attempt) === Number(r.attempts)
// A settled read counts as what the provider reported, in full: its reserve is dazl's own bound, not a vendor-enforced
// maximum, so a reported cost above it is real spend and later work is refused against it.
export const reservationCost = (r: LedgerRow) => isRead(r)
  ? (readSettled(r) ? Math.max(0, Number(r.spent_usd)) : Number(r.reserve_usd))
  : settled(r) ? Math.max(0, recordedJobCostUsd(r.spend_reserved_usd, r.spend_cap_reserved_usd, r.subscription_trial_usd) ?? Number(r.reserve_usd)) : Number(r.reserve_usd)
const countsToday = (r: LedgerRow, day: number) => Number(r.day) === day
  || (Number(r.day) < day && (isRead(r) ? readEndedAt(r) >= platformDayStart(day) : (!settled(r) || Number(r.settled_at) >= platformDayStart(day))))
// A trial attempt released before any cost: its scan failed (not cancelled: a cancelled scan may have paid for work
// already under way), recorded no spend at all, and its current attempt has settled. Every other admission keeps its
// place among the account's TRIAL_SCANS_PER_ACCOUNT attempts: running, queued for a retry, linked to no scan, or
// failed after any paid step.
// A settled interruption gives the attempt back only if it saved no leads. Its spend remains on the account and platform totals.
// The attempt rule is also applied by lib/scan/trial.ts TRIAL_USED_SQL (the first check and the usage counter), pinned equal
// by test/trial-interrupted-attempt.test.ts, and a reaped (dead-worker) scan is settled by lib/billing/trial-reap.ts so it is released too.
// A free scan that STOPPED AT ITS SPENDING LIMIT before it found any company (status done, error trial_budget_reached, candidates recorded as 0)
// also gives its place back once its run has settled: the person got nothing, and a free scan that cannot find anything is not a used one.
// Only the attempt COUNT: its recorded spend still counts as money (reservationCost), so the $0.30 / $1 / $10 caps are unchanged. A stop that
// kept any candidate, or whose candidate count was never recorded (null), keeps its place. Mirrored by lib/scan/trial.ts TRIAL_USED_SQL.
const stoppedEmpty = (r: LedgerRow) => r.status === 'done' && r.error === TRIAL_BUDGET_REASON && r.candidates !== null && r.candidates !== undefined && Number(r.candidates) === 0
// Owner rule (2026-12-12): a search that FAILED is never charged. Once its run has settled it gives its place back and counts
// nothing against the account's allowance (failedUncharged, used by ledger below), whether or not it had paid for work or saved
// leads before it failed. A search the person stopped ('cancelled') is their own choice, not a failure: it keeps its place and
// its cost. What was really spent still counts toward the day-wide ceiling, which protects dazl, not the person's allowance.
// Repeated failures are bounded by RELEASED_ATTEMPTS_PER_DAY below. Mirrored by lib/scan/trial.ts TRIAL_USED_SQL.
export const failedUncharged = (r: LedgerRow) => !isRead(r) && settled(r) && r.status === 'failed' && r.error !== 'cancelled'
// #1910: a free search that ran to its end and saved no lead gives its place back, ONCE per account, ever. Whether this search is
// that one is not worked out from the rows that are left (deleting a search would hand the give-back to the next): it is written on
// the reservation, by the statement that settles it (GIVE_BACK_SQL below). Only the attempt COUNT: what the search cost stays
// counted as money (reservationCost), on the account and on the day. Mirrored by lib/scan/trial.ts TRIAL_USED_SQL.
const givenBack = (r: LedgerRow) => r.status === 'done' && r.given_back_at !== null && r.given_back_at !== undefined
export const releasedBeforeCost = (r: LedgerRow) => !isRead(r) && settled(r) && (stoppedEmpty(r) || failedUncharged(r) || givenBack(r))
// #2340: what one Dazl-paid search did to the account's count, by the rule ledger() counts attempts with: until its run has settled it
// holds its place ('settling'); then it is given back (releasedBeforeCost) or used. Settings > Plan names it beside each search.
export const freeSearchUse = (r: LedgerRow): 'settling' | 'given_back' | 'used' => !settled(r) ? 'settling' : releasedBeforeCost(r) ? 'given_back' : 'used'
// GetFoolish/dazl-qa#48: a search that was refused before it ran gives its place and its reserve back (releasedBeforeCost), so
// nothing above ever stops it being started again. This is its own limit: once the account's last RELEASED_ATTEMPTS_PER_DAY
// free searches admitted today were ALL given back at no cost, the next one is refused until the next platform day
// ('released_attempts_cap'). In a row only: a search that ran to an end in between starts the count again; one still in flight is skipped.
// An interruption that kept its spend is not counted here: its money already counts toward the account total.
export const RELEASED_ATTEMPTS_PER_DAY = 3
export function releasedInARowToday(rows: LedgerRow[], tenantId: string, day: number): number {
  const mine = rows.filter(r => r.tenant_id === tenantId && !isRead(r) && Number(r.day) === day).sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0))
  let n = 0
  for (const r of mine) {
    // still in flight (not linked to a search yet, queued, running, or ended but not settled): neither a break nor part of the row.
    // Counting it as a break let searches started side by side step past the limit.
    if (!settled(r)) continue
    if (r.status === 'failed' && r.error !== 'accounting_uncertain' && releasedBeforeCost(r)) n++; else break
  }
  return n
}
export function ledger(rows: LedgerRow[], tenantId: string, day: number): { account: number; today: number; attempts: number } {
  let account = 0, today = 0, attempts = 0
  for (const r of rows) {
    // website reads are money in the wallet, not scan attempts
    if (r.tenant_id === tenantId && !isRead(r) && !releasedBeforeCost(r)) attempts++
    const cost = reservationCost(r)
    if (r.tenant_id === tenantId && !failedUncharged(r)) account += cost
    if (countsToday(r, day)) today += cost
  }
  return { account, today, attempts }
}

// This account's searches admitted since the start of the platform (UTC) month `day` falls in: how many count as used and
// what they cost, by the same rules as ledger() (a search that failed without charge, or stopped empty, is given back).
export function proMonthLedger(rows: LedgerRow[], tenantId: string, day: number): { attempts: number; usd: number } {
  const first = platformDay(monthStartSeconds(platformDayStart(day)))
  let attempts = 0, usd = 0
  for (const r of rows) {
    if (r.tenant_id !== tenantId || isRead(r) || Number(r.day) < first) continue
    if (!releasedBeforeCost(r)) attempts++
    if (!failedUncharged(r)) usd += reservationCost(r)
  }
  return { attempts, usd }
}
// The Pro allowance that funds this account's next search, or null: not configured, or the account is not on Pro.
export function* proFor(t: Tx, tenantId: string, env: Record<string, string | undefined> = process.env): TxBody<ProAllowance | null> {
  const a = proAllowance(env)
  return a && (yield* t.get(PRO_PLAN_SQL, [tenantId])) ? a : null
}
export async function proAllowanceFor(db: Db, tenantId: string, env: Record<string, string | undefined> = process.env): Promise<ProAllowance | null> {
  const a = proAllowance(env)
  return a && (await db.get(PRO_PLAN_SQL, [tenantId])) ? a : null
}

// The checks, as a transaction step: the reason a trial scan would be refused for this user now, or null.
// The attempts counter is the account's trial SCANS only (ledger: a website read is money in the wallet, not an
// attempt), and it is checked for every kind: an account that used its three scan attempts gets no funded read either
// (#409 "exhausted budget"), while reads never use up a scan attempt. Pinned by test/trial-admission-isolation.test.ts.
function* refusal(t: Tx, user: { id: string; email: string }, caps: TrialWallet, day: number, reserveUsd: number, env: Record<string, string | undefined> = process.env, pro: ProAllowance | null = null, scan = false): TxBody<TrialDecision | null> {
  // The operator's explicitly listed subscription searches cannot spend API-key dollars. Match the transport's
  // no-daily-cap identity exactly, only for scans: website reads, API-key mode and everyone else keep this ceiling.
  // Keep reservations and every other trial/plan check; do not reset historical estimates to make room.
  const subscription = scan && !apiKeyAccess(env) && env.DAZL_HERMES_SEARCH === '1' &&
    (env.DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS ?? '').split(',').some(id => id.trim() === user.id && id.trim() !== '*')
  // A paid Pro account's included searches (lib/billing/pro-allowance.ts): its own month allowance replaces the free
  // search's lifetime attempts and dollar total, and nothing else. Every sign-up rule of a free search is kept (Google
  // sign-in, one company domain, new accounts per domain a day: a payment loosens none of them until the owner decides
  // otherwise), and so are the paused-after-refusals rule and the deployment's day ceiling.
  if (pro) {
    for (const req of TRIAL_REQUIRES) {
      if (req === 'google_account' && stagingTrialWithoutGoogle(user.email, env)) continue
      if (!(yield* t.get(TRIAL_REQUIREMENT_CHECKS[req].sql, [user.id]))) return TRIAL_REQUIREMENT_CHECKS[req].refusal
    }
    if (!trialQaExempt(user.email, env)) {
      if (yield* companyDomainUsed(t, user)) return 'domain_used'
      if (yield* domainStartsBooked(t, user, day, env)) return 'global_daily_cap'
    }
    const rows = yield* t.all<LedgerRow>(LEDGER_SQL, [user.id, day, day, platformDayStart(day), platformDayStart(day)])
    const month = proMonthLedger(rows, user.id, day)
    if (month.attempts >= pro.searchesPerMonth) return 'plan_month_cap'
    if (month.usd + reserveUsd > proMonthMaxUsd(pro) + 1e-9) return 'plan_month_cap'
    if (releasedInARowToday(rows, user.id, day) >= RELEASED_ATTEMPTS_PER_DAY) return 'released_attempts_cap'
    if (!subscription && ledger(rows, user.id, day).today + reserveUsd > globalDailyCapUsd(caps.globalDailyUsd, day, env) + 1e-9) return 'global_daily_cap'
    return null
  }
  let attemptsCap = TRIAL_SCANS_PER_ACCOUNT
  // #1579: the operator's acceptance account (DAZL_TRIAL_QA_EXEMPT) skips the per-account checks below; the day's ceiling still binds it
  const exempt = trialQaExempt(user.email, env)
  for (const req of TRIAL_REQUIRES) {
    if (req === 'google_account' && stagingTrialWithoutGoogle(user.email, env)) continue
    const check = TRIAL_REQUIREMENT_CHECKS[req]
    if (yield* t.get(check.sql, [user.id])) continue
    // exempt: a confirmed address stands in for the Google sign-in; an unconfirmed one is refused below like any other
    if (exempt && req === 'google_account' && (yield* t.get(VERIFIED_SQL, [user.id]))) continue
    // #1095: without Google, a confirmed password account still runs its first scan (see PASSWORD_TRIAL_SCANS), and the website
    // read that comes before it in onboarding (owner, 2026-11-24: free website reads for every new account). Once that one scan
    // is used, the attempts check below asks for Google, for a read as for a scan.
    if (!(req === 'google_account' && passwordTrialOn(env) && (yield* passwordPathOpen(t, user)))) return check.refusal
    attemptsCap = PASSWORD_TRIAL_SCANS
  }
  // one trial per company domain: only a domain with evidence that it is one company's (companyDomainUsed, dazl-qa#1)
  if (!exempt && (yield* companyDomainUsed(t, user))) return 'domain_used'
  // a few new accounts a day per domain that is neither a listed mailbox provider nor such a company (domainStartsBooked)
  if (!exempt && (yield* domainStartsBooked(t, user, day, env))) return 'global_daily_cap'
  const rows = yield* t.all<LedgerRow>(LEDGER_SQL, [user.id, day, day, platformDayStart(day), platformDayStart(day)])
  const l = ledger(rows, user.id, day)
  // a small tolerance for float sums (0.1 + 0.2), far below a cent
  // three admitted attempts that can cost dazl money per account, paid failures and cancellations included
  // (#1095: one without Google; past it the answer is to link Google, which opens the rest)
  if (!exempt && l.attempts >= attemptsCap) return attemptsCap < TRIAL_SCANS_PER_ACCOUNT ? 'password_attempts_cap' : 'attempts_cap'
  if (!exempt && l.account + reserveUsd > caps.accountTotalUsd + 1e-9) return 'account_total_cap'
  // dazl-qa#48: searches that keep being refused at no cost are not an unlimited loop (releasedInARowToday)
  if (!exempt && releasedInARowToday(rows, user.id, day) >= RELEASED_ATTEMPTS_PER_DAY) return 'released_attempts_cap'
  if (!subscription && l.today + reserveUsd > globalDailyCapUsd(caps.globalDailyUsd, day, env) + 1e-9) return 'global_daily_cap'
  return null
}

// includedPlan: only a search a person starts (POST /api/scan) draws on a paid plan's included searches. A saved play's
// scheduled run or "Run now" (lib/play-funding.ts) leaves it out and stays on the free rules, whatever the plan.
export async function admitTrialScan(db: Db, user: { id: string; email: string }, o: { now?: number; env?: Record<string, string | undefined>; includedPlan?: boolean } = {}): Promise<Admission> {
  const caps = trialCaps(o.env)
  if (!caps) return { ok: false, reason: 'not_configured' }
  const now = o.now ?? Math.floor(Date.now() / 1000)
  // #2054 (as corrected): the reservation's day bucket is the platform (UTC) day, the same for every account
  const day = platformDay(now)
  return db.tx(function* (t: Tx): TxBody<Admission> {
    // every admission takes this row first (created by the first admission, so a freshly migrated store stays empty), so
    // two instances cannot both admit against the same remaining budget: the upsert locks the row until this commits
    yield* t.run('INSERT INTO trial_budget_lock (id, n) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET n = trial_budget_lock.n + 1')
    const pro = o.includedPlan ? yield* proFor(t, user.id, o.env ?? process.env) : null
    const reserveUsd = pro?.reserveUsd ?? caps.reserveUsd
    const why = publicTrialRefusal(yield* refusal(t, user, caps, day, reserveUsd, o.env ?? process.env, pro, true))
    if (why) return { ok: false, reason: why }
    const id = randomBytes(12).toString('hex')
    yield* t.run('INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at) VALUES (?, ?, NULL, ?, ?, ?)', [id, user.id, reserveUsd, day, now])
    return { ok: true, reservation: id }
  })
}

// #409: admit one trial-funded website read: the same checks and lock as a scan, against the read's own reserve, and a
// 'site_read' reservation of that reserve in the wallet. Settle it with settleTrialSiteRead once its call has ended.
// Gated by the wallet's money ceilings only (trialWalletCaps), never by the scan config: see trialWalletCaps.
export async function admitTrialSiteReadBudget(db: Db, user: { id: string; email: string }, o: { now?: number; env?: Record<string, string | undefined> } = {}): Promise<Admission> {
  const caps = trialWalletCaps(o.env)
  if (!caps) return { ok: false, reason: 'not_configured' }
  const now = o.now ?? Math.floor(Date.now() / 1000)
  // #2054 (as corrected): the reservation's day bucket is the platform (UTC) day, the same for every account
  const day = platformDay(now)
  return db.tx(function* (t: Tx): TxBody<Admission> {
    yield* t.run('INSERT INTO trial_budget_lock (id, n) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET n = trial_budget_lock.n + 1')
    const why = publicTrialRefusal(yield* refusal(t, user, caps, day, TRIAL_SITE_READ_RESERVE_USD, o.env ?? process.env))
    if (why) return { ok: false, reason: why }
    const id = randomBytes(12).toString('hex')
    yield* t.run("INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at, kind) VALUES (?, ?, NULL, ?, ?, ?, 'site_read')", [id, user.id, TRIAL_SITE_READ_RESERVE_USD, day, now])
    return { ok: true, reservation: id }
  })
}
// A read's call has ended. With the cost the provider reported, it counts as that from now on, even above its reserve.
// With null (the call failed, or reported no usable cost), or a non-finite or negative cost, it counts as its full
// reserve from now on: the money stays on the account, but the read has ended, so it no longer counts toward later
// days. Best effort: if this write fails the row stays unsettled (full reserve; READ_GRACE_S bounds its day count), and
// the failure is recorded (lib/ops/errors.ts), never swallowed.
export async function settleTrialSiteRead(db: Db, tenantId: string, reservation: string, spentUsd: number | null, nowS = Math.floor(Date.now() / 1000)): Promise<void> {
  const usd = spentUsd !== null && Number.isFinite(spentUsd) && spentUsd >= 0 ? spentUsd : TRIAL_SITE_READ_RESERVE_USD
  try { await db.run("UPDATE trial_reservations SET settled_at = ?, spent_usd = ? WHERE id = ? AND tenant_id = ? AND kind = 'site_read' AND settled_at IS NULL", [nowS, usd, reservation, tenantId]) }
  catch (e) { captureError(e, { source: 'process', where: 'trial-budget:settleTrialSiteRead', tenantId }) }
}

// For the free-scans counter: why a trial scan would be refused right now (null = it would run), without reserving.
// kind 'site_read' asks the same for a website read instead: the wallet's ceilings only (trialWalletCaps), against the
// read's reserve, so it agrees with admitTrialSiteReadBudget. reserveUsd overrides the amount checked.
type TrialRefusalOptions = { now?: number; env?: Record<string, string | undefined>; reserveUsd?: number; kind?: 'scan' | 'site_read' }

export async function trialRefusal(db: Db, user: { id: string; email: string }, o: TrialRefusalOptions = {}): Promise<TrialRefusal | null> {
  return publicTrialRefusal(await readTrialDecision(db, user, o, true))
}

// A scheduled repeat uses the free rules. Keep the password exhaustion detail for its preview only.
export function scheduledTrialRefusal(db: Db, user: { id: string; email: string }, o: Pick<TrialRefusalOptions, 'now' | 'env'> = {}) {
  return readTrialDecision(db, user, o, false)
}

async function readTrialDecision(db: Db, user: { id: string; email: string }, o: TrialRefusalOptions, includedPlan: boolean): Promise<TrialDecision | null> {
  const read = o.kind === 'site_read'
  const caps = read ? trialWalletCaps(o.env) : trialCaps(o.env)
  if (!caps) return 'not_configured'
  // #2054 (as corrected): the day checked is the platform (UTC) day, the same for every account
  const day = platformDay(o.now ?? Math.floor(Date.now() / 1000))
  const env = o.env ?? process.env
  return db.tx(function* (t: Tx): TxBody<TrialDecision | null> {
    // a website read keeps the free rules: only a search draws on the Pro allowance
    const pro = read || !includedPlan ? null : yield* proFor(t, user.id, env)
    const reserveUsd = o.reserveUsd ?? (read ? TRIAL_SITE_READ_RESERVE_USD : pro?.reserveUsd ?? (caps as TrialCaps).reserveUsd)
    return yield* refusal(t, user, caps, day, reserveUsd, env, pro, !read)
  })
}

// What is left of the account's trial dollar allowance, for the cost screen (read-only; admission and the caps are untouched): the account total
// minus what this account's trial work counts as now (the same ledger the admission check uses: settled scans and reads at what they recorded,
// running or unsettled ones at their full reserve, website reads included). null when the trial is not configured or the ledger cannot be read:
// the screen then shows no line, never a guessed one. Clamped to 0..total.
export async function trialAllowanceLeft(db: Db, tenantId: string, o: { now?: number; env?: Record<string, string | undefined> } = {}): Promise<{ left_usd: number; total_usd: number } | null> {
  const caps = trialWalletCaps(o.env)
  if (!caps) return null
  try {
    // #2054 (as corrected): the ledger's day is the platform (UTC) day; the account sum itself runs over every day,
    // so the allowance shown is the account's own figure and does not depend on any zone
    const day = platformDay(o.now ?? Math.floor(Date.now() / 1000))
    // #1579: the account total does not bind the operator's acceptance account, so there is no "left" to show: no line
    if (await trialQaExemptAccount(db, tenantId, o.env ?? process.env)) return null
    const l = ledger(await db.all<LedgerRow>(LEDGER_SQL, [tenantId, day, day, platformDayStart(day), platformDayStart(day)]), tenantId, day)
    if (!Number.isFinite(l.account)) return null
    return { left_usd: Math.min(caps.accountTotalUsd, Math.max(0, caps.accountTotalUsd - l.account)), total_usd: caps.accountTotalUsd }
  } catch { return null }
}

// The customer-facing outcome promises the free search back only once it is back: the search failed (not stopped by the person)
// and its current attempt has settled (failedUncharged, as SQL).
export async function interruptedTrialAttemptRestored(db: Db, tenantId: string, jobId: string): Promise<boolean> {
  const row = await db.get(`SELECT 1 FROM trial_reservations r JOIN scan_jobs j ON j.id = r.job_id AND j.user_id = r.tenant_id
    WHERE r.tenant_id = ? AND r.job_id = ? AND r.kind = 'scan'
      AND j.status = 'failed' AND COALESCE(j.error, '') <> 'cancelled' AND ${SETTLED_SQL}`,
    [tenantId, jobId]).catch(() => undefined)
  return row != null
}

// Called by the runner as the very last step of a trial scan's run (lib/scan/runner.ts), after the scan, its enrichment
// and every guarded paid call: the reservation may now count as what the scan recorded instead of its full reserve.
// Best effort: if this write fails, the reservation keeps counting in full (never less than it could spend).
export async function settleTrialReservation(db: DbLike, jobId: string, attempt: number, nowS = Math.floor(Date.now() / 1000), env: Record<string, string | undefined> = process.env): Promise<void> {
  const row = 'job_id = ? AND (settled_attempt IS NULL OR settled_attempt <= ?)'
  try { await settleAndGiveBack(asDb(db), row, [jobId, attempt], attempt, nowS, env) }
  catch (e) { captureError(e, { source: 'process', where: 'trial-budget:settleTrialReservation' }) } // stays at its full reserve; recorded (was silent on main)
}

// #1910: the give-back is decided by the statement that settles the reservation, so the two can never disagree: the settled row
// carries it or it does not. The account's one give-back goes to this reservation when the search it paid for ran to its end
// ('done' at the attempt being settled: never a failed, refused or cancelled search, which are 'failed', nor one the person
// stopped early), no lead of that search is saved, and no other reservation of the account holds it. A search that stopped at
// its spending limit before it found any company is left to its own rule (stoppedEmpty) and does not use the give-back up. An
// account on a paid plan's included searches has none. A row settled again keeps what it had only while it still qualifies.
// The statement runs under the lock every admission takes (LOCK_SQL), so two searches ending together are settled in turn and
// the second sees the first's give-back; the unique index (migrateTrialBudget) refuses a second one whoever writes it.
const LOCK_SQL = 'INSERT INTO trial_budget_lock (id, n) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET n = trial_budget_lock.n + 1'
const GIVE_BACK_SQL = `CASE WHEN kind = 'scan'
    AND EXISTS (SELECT 1 FROM scan_jobs j WHERE j.id = trial_reservations.job_id AND j.user_id = trial_reservations.tenant_id AND j.status = 'done' AND j.attempts = ?
      AND COALESCE(j.error, '') NOT IN ('cancelled', 'stopped_early')
      AND NOT (COALESCE(j.error, '') = '${TRIAL_BUDGET_REASON}' AND COALESCE(j.candidates, -1) = 0))
    AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.scan_job_id = trial_reservations.job_id)
    AND NOT EXISTS (SELECT 1 FROM trial_reservations o WHERE o.tenant_id = trial_reservations.tenant_id AND o.id <> trial_reservations.id AND o.given_back_at IS NOT NULL)
    AND (? = 0 OR NOT EXISTS (SELECT 1 FROM tenant_plans p WHERE p.tenant_id = trial_reservations.tenant_id AND p.plan = 'pro'))
  THEN COALESCE(given_back_at, ?) ELSE NULL END`
// One settle, for both callers (`row` picks the reservation). If the give-back cannot be decided (a store without one of the
// tables it reads), the reservation is still settled, as before, and nothing is given back: never less counted than was spent.
async function settleAndGiveBack(db: Db, row: string, rowParams: Param[], attempt: number, nowS: number, env: Record<string, string | undefined>): Promise<void> {
  const settle = 'UPDATE trial_reservations SET settled_at = ?, settled_attempt = ?'
  try {
    await db.tx(function* (t: Tx): TxBody<void> {
      yield* t.run(LOCK_SQL)
      yield* t.run(`${settle}, given_back_at = ${GIVE_BACK_SQL} WHERE ${row}`, [nowS, attempt, attempt, proAllowance(env) ? 1 : 0, nowS, ...rowParams])
    })
  } catch (e) {
    captureError(e, { source: 'process', where: 'trial-budget:giveBack' }) // recorded, so a give-back that never works is seen
    await db.run(`${settle} WHERE ${row}`, [nowS, attempt, ...rowParams])
  }
}

// The result screen says a search was not counted only once that is true: the give-back is on its reservation and the search is
// finished and settled (the same rule the counts use).
export async function emptySearchGivenBack(db: Db, tenantId: string, jobId: string): Promise<boolean> {
  const row = await db.get(`SELECT 1 FROM trial_reservations r JOIN scan_jobs j ON j.id = r.job_id AND j.user_id = r.tenant_id
    WHERE r.tenant_id = ? AND r.job_id = ? AND r.kind = 'scan' AND r.given_back_at IS NOT NULL AND j.status = 'done' AND ${SETTLED_SQL}`,
    [tenantId, jobId]).catch(() => undefined)
  return row != null
}

// A locally pinned run has no next attempt. Its launcher also calls this after an early return or crash before the
// runner's normal finalizer. Don't rewrite a completed settlement or reduce the reserve while any call is unsettled.
export async function settlePinnedTrialReservation(db: DbLike, tenantId: string, jobId: string, attempt: number, nowS = Math.floor(Date.now() / 1000), env: Record<string, string | undefined> = process.env): Promise<void> {
  try {
    await settleAndGiveBack(asDb(db), `tenant_id = ? AND job_id = ? AND kind = 'scan' AND settled_at IS NULL
        AND EXISTS (SELECT 1 FROM scan_jobs j WHERE j.id = ? AND j.user_id = ? AND j.attempts = ?
          AND (j.status = 'failed' OR (j.status = 'done' AND (j.enrich_started_at IS NULL OR j.enrich_finished_at IS NOT NULL))))
        AND NOT EXISTS (SELECT 1 FROM scan_spend_calls c WHERE c.scan_job_id = ? AND c.status = 'reserved')`,
    [tenantId, jobId, jobId, tenantId, attempt, jobId], attempt, nowS, env)
  } catch (e) {
    captureError(e, { source: 'process', where: 'trial-budget:settlePinnedTrialReservation' }) // uncertain or unreadable: hold in full
  }
}

// The scan the reservation paid for, once it exists. Until then (or if creating it failed) the reservation counts as
// its full reserve for the day.
export async function linkTrialReservation(db: Db, tenantId: string, reservation: string, jobId: string): Promise<void> {
  await db.run('UPDATE trial_reservations SET job_id = ? WHERE id = ? AND tenant_id = ? AND job_id IS NULL', [jobId, reservation, tenantId])
}

// An admission that ends with no scan (anything after the reservation threw before the job existed) is released: the attempt and the reserved budget are given back. Only a reservation
// of this tenant that was never linked to a job, or that was pre-linked to `neverCreatedJobId` - the id of a job whose creation was rolled back (the caller confirms it does not exist).
// A reservation linked to a real scan is never touched here, and neither is one that has settled (a website read whose
// call ended and recorded its cost, #409): a settled row is money spent, never released. Returns whether a row went.
export async function releaseTrialReservation(db: Db, tenantId: string, reservation: string, neverCreatedJobId?: string): Promise<boolean> {
  if (neverCreatedJobId) {
    const exists = await db.get('SELECT 1 AS x FROM scan_jobs WHERE id = ?', [neverCreatedJobId])
    if (exists) return false
    return (await db.run('DELETE FROM trial_reservations WHERE id = ? AND tenant_id = ? AND settled_at IS NULL AND (job_id IS NULL OR job_id = ?)', [reservation, tenantId, neverCreatedJobId])).changes > 0
  }
  return (await db.run('DELETE FROM trial_reservations WHERE id = ? AND tenant_id = ? AND settled_at IS NULL AND job_id IS NULL', [reservation, tenantId])).changes > 0
}

// Whose free trial a workspace draws on: the account that founded it, read on the server, and only while that account
// itself is acting (app/api/scan/route.ts, app/api/scan/icp-from-url/route.ts, app/api/usage/route.ts). A personal
// workspace's id is its founder's user id (lib/workspaces.ts createPersonalWorkspace); the principal is that users row,
// whose id carries the wallet, attempts and Google sign-in and whose email the one-trial-per-company-domain rule reads.
// The acting session's email never stands in for it. Another member acting in the workspace, a team workspace, or a
// workspace without its founder's users row has no trial principal: refused (fails closed). The trial stays with the
// workspace's founder account; it does not follow a member.
export async function trialPrincipal(db: Db, user: { tenantId: string; actorId: string }): Promise<{ id: string; email: string } | null> {
  if (user.actorId !== user.tenantId) return null
  const r = await db.get<{ id: string; email: string }>(
    "SELECT u.id, u.email FROM organizations o JOIN users u ON u.id = o.id AND u.id = o.created_by WHERE o.id = ? AND o.kind = 'personal'", [user.tenantId])
  return r && typeof r.email === 'string' && r.email.includes('@') ? { id: r.id, email: r.email } : null
}
