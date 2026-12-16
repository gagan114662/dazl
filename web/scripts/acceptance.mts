// The acceptance suite of docs/SPEC.md. It drives the deployed product exactly as a signed-in person does (public HTTP API,
// a test account's session), scores every search against the spec's pass bar, saves the result and prints one table.
//
//   node --experimental-strip-types web/scripts/acceptance.mts
//
// Settings (environment):
//   ACCEPT_BASE          the site to test (default https://dazl.ai)
//   ACCEPT_COOKIES       comma-separated cookie files, one per test account ([{name,value}] as saved by a browser session).
//                        TEST ACCOUNTS ONLY: the run clears each account's saved "do not approach" list before it starts.
//                        The product runs one search per account at a time, so the number of accounts is the parallelism.
//   ACCEPT_ONLY          comma-separated case numbers to run (default: all)
//   ACCEPT_RANDOM        how many new random seller/place pairs to add (default 2)
//   ACCEPT_JOBS          "3=<job id>,7=<job id>": score searches that already ran instead of starting them (each is read by
//                        the account that ran it; the id of every search is printed as it ends, to take a stopped run up again)
//   ACCEPT_NOTE          one line added under the table's heading (for example which cases ran on an earlier build)
//   ACCEPT_GRADER        a shell command that reads a prompt on stdin and prints JSON (the AI grader for "is this a competitor",
//                        "does this title decide this purchase"). Unset: those bars are reported as not graded, never as passed.
//   ACCEPT_OUT           directory for the JSON (default bench/acceptance under the repository root)
//   ACCEPT_MAX_MINUTES   how long to wait for one search (default 60)
//   TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID   post the table there too
//
// Nothing here knows the product's code: a case is a seller and a place in plain words, and every number is read from what
// the product returned. The fixed list is the spec's; the random pairs change every run so nothing can be tuned to a list.
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type Case = { n: number; seller: string; place: string; random?: boolean }
export const SPEC_CASES: Case[] = [
  { n: 1, seller: 'Commercial cleaning company', place: 'Mississauga, Canada' },
  { n: 2, seller: 'Dental equipment supplier', place: 'Vancouver, Canada' },
  { n: 3, seller: 'Bookkeeping firm', place: 'Austin, Texas, USA' },
  { n: 4, seller: 'Web design agency', place: 'London, UK' },
  { n: 5, seller: 'IT support company', place: 'Dubai, UAE' },
  { n: 6, seller: 'HR software', place: 'Mumbai, India' },
  { n: 7, seller: 'Solar installer', place: 'Phoenix, Arizona, USA' },
  { n: 8, seller: 'Recruiting agency', place: 'Sydney, Australia' },
  { n: 9, seller: 'Wedding photographer', place: 'Toronto, Canada' },
  { n: 10, seller: 'Specialty coffee roaster', place: 'Berlin, Germany' },
]
// Test data for the two rotating pairs: sellers and places that are NOT on the fixed list. Paired at random per run.
const RANDOM_SELLERS = ['Commercial printing shop', 'Payroll service', 'Corporate catering company', 'Security guard company', 'Translation agency', 'Industrial packaging supplier', 'Office furniture dealer', 'Fleet maintenance garage', 'Video production studio', 'Employee training provider', 'Commercial HVAC contractor', 'Uniform supplier', 'Freight forwarder', 'Accounting software reseller', 'Event equipment rental company', 'Laboratory supplies distributor', 'Signage manufacturer', 'Pest control company', 'Corporate travel agency', 'Waste management company']
const RANDOM_PLACES = ['Nairobi, Kenya', 'Lyon, France', 'Auckland, New Zealand', 'Sao Paulo, Brazil', 'Manchester, UK', 'Denver, Colorado, USA', 'Singapore', 'Warsaw, Poland', 'Calgary, Canada', 'Cape Town, South Africa', 'Bangalore, India', 'Mexico City, Mexico', 'Dublin, Ireland', 'Osaka, Japan', 'Rotterdam, Netherlands', 'Riyadh, Saudi Arabia', 'Lagos, Nigeria', 'Seville, Spain', 'Perth, Australia', 'Halifax, Canada']

export const BAR = { companies: 30, competitors: 0, namedShare: 0.6, contactShare: 0.6, datedShare: 0.8, minutes: 15, reasonDays: 90 } as const

export function randomCases(count: number, pick: () => number = Math.random): Case[] {
  const sellers = [...RANDOM_SELLERS], places = [...RANDOM_PLACES], out: Case[] = []
  for (let i = 0; i < count && sellers.length && places.length; i++) {
    const seller = sellers.splice(Math.floor(pick() * sellers.length), 1)[0], place = places.splice(Math.floor(pick() * places.length), 1)[0]
    out.push({ n: SPEC_CASES.length + 1 + i, seller, place, random: true })
  }
  return out
}

type Lead = Record<string, unknown>
const text = (v: unknown): string => typeof v === 'string' ? v.trim() : ''
const enrich = (l: Lead, kind: string): Record<string, unknown> | undefined =>
  (Array.isArray(l.enrichments) ? l.enrichments as Record<string, unknown>[] : []).find(e => e.kind === kind)

/** The person's title as the product stored it (the person row's label or value carries it). */
export function titleOf(l: Lead): string {
  const direct = text(l.title) || text(l.contact_title)
  if (direct) return direct
  const person = enrich(l, 'person'), value = text(person?.value)
  const after = /[,–—-]\s*(.+)$/.exec(value)?.[1] ?? ''
  return after.trim()
}
/** Seconds since 1970 of the dated reason, from whichever field the product filled; null when it gave no date. */
export function reasonDate(l: Lead): number | null {
  for (const k of ['event_date', 'published_at', 'signal_date']) {
    const v = l[k]
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v > 1e11 ? Math.floor(v / 1000) : v
    if (typeof v === 'string' && v.trim()) { const t = Date.parse(v); if (Number.isFinite(t)) return Math.floor(t / 1000) }
  }
  return null
}
export const hasVerifiedContact = (l: Lead): boolean => l.discover_state === 'ready_email' || l.discover_state === 'ready_linkedin'
export const isNamed = (l: Lead): boolean => text(l.name).split(/\s+/).filter(Boolean).length >= 2

export type Score = {
  companies: number; named: number; named_fit: number | null; contact: number; dated: number; dated_with_link: number; links_checked: number; links_ok: number
  competitors: number | null; minutes: number | null; usd: number | null; status: string; error: string | null
  shares: { named: number; named_fit: number | null; contact: number; dated: number }
  pass: Record<string, boolean | null>; passed: boolean
}
/** Pure scoring of one finished search. `linkOk` and `graded` come from the network and the AI grader; absent means not checked. */
export function score(leads: Lead[], meta: { status: string; error?: string | null; seconds: number | null; usd: number | null; nowS: number },
  linkOk: Map<string, boolean> = new Map(), graded: { competitors: number | null; titleFits: Set<string> | null } = { competitors: null, titleFits: null }): Score {
  const n = leads.length, share = (x: number) => n ? x / n : 0
  const named = leads.filter(isNamed)
  const fit = graded.titleFits ? named.filter(l => graded.titleFits!.has(text(l.id))).length : null
  const contact = leads.filter(l => isNamed(l) && hasVerifiedContact(l)).length
  const recent = leads.filter(l => { const d = reasonDate(l); return d !== null && d <= meta.nowS + 86400 && meta.nowS - d <= BAR.reasonDays * 86400 })
  const withLink = recent.filter(l => linkOk.get(text(l.source_url)) === true).length
  const minutes = meta.seconds === null ? null : meta.seconds / 60
  const shares = { named: share(named.length), named_fit: fit === null ? null : share(fit), contact: share(contact), dated: share(withLink) }
  const pass: Record<string, boolean | null> = {
    finished: meta.status === 'done',
    companies: n >= BAR.companies,
    competitors: graded.competitors === null ? null : graded.competitors <= BAR.competitors,
    named: shares.named_fit === null ? null : shares.named_fit >= BAR.namedShare,
    contact: shares.contact >= BAR.contactShare,
    dated: shares.dated >= BAR.datedShare,
    time: minutes !== null && minutes < BAR.minutes,
  }
  // A bar that was not graded is not a pass: the search passes only when every bar is true.
  return { companies: n, named: named.length, named_fit: fit, contact, dated: recent.length, dated_with_link: withLink, links_checked: linkOk.size, links_ok: [...linkOk.values()].filter(Boolean).length,
    competitors: graded.competitors, minutes, usd: meta.usd, status: meta.status, error: meta.error ?? null, shares, pass, passed: Object.values(pass).every(v => v === true) }
}

const pct = (v: number | null) => v === null ? 'n/g' : Math.round(v * 100) + '%'
export function table(rows: { c: Case; s: Score | null; note?: string }[]): string {
  const head = ['#', 'Seller, place', 'Cos', 'Rivals', 'Named fit', 'Contact', 'Dated', 'Min', 'US$', 'Pass']
  const body = rows.map(({ c, s, note }) => s ? [String(c.n) + (c.random ? '*' : ''), `${c.seller}, ${c.place}`.slice(0, 44), String(s.companies), s.competitors === null ? 'n/g' : String(s.competitors),
    pct(s.shares.named_fit) + ` (${pct(s.shares.named)} named)`, pct(s.shares.contact), pct(s.shares.dated), s.minutes === null ? '-' : s.minutes.toFixed(0), s.usd === null ? '-' : s.usd.toFixed(2), s.passed ? 'PASS' : 'FAIL']
    : [String(c.n) + (c.random ? '*' : ''), `${c.seller}, ${c.place}`.slice(0, 44), '-', '-', '-', '-', '-', '-', '-', note ?? 'NOT RUN'])
  const w = head.map((h, i) => Math.max(h.length, ...body.map(r => r[i].length)))
  const line = (r: string[]) => r.map((x, i) => x.padEnd(w[i])).join('  ')
  return [line(head), w.map(x => '-'.repeat(x)).join('  '), ...body.map(line)].join('\n')
}

// ---------- the run (network) ----------
type Account = { cookie: string; label: string }
// What the live site's API answers, as far as this script reads it. Every field is optional and read through optional chaining:
// the body is whatever the server sent, so a field may be missing or carry another type.
type ScanStarted = { job_id?: string; error?: unknown }
type Enrichment = { state?: unknown; started_at?: unknown; finished_at?: unknown }
type ScanStatus = { status?: unknown; created_at?: unknown; last_progress_at?: unknown; stop_refusal_reason?: string | null; cost?: { actual?: unknown } | null; enrichment?: Enrichment | null }
type LeadsPage = Lead[] | { leads?: Lead[] }
type Profile = { skip_kinds?: unknown }
type Health = { commit?: unknown }
type GradeRow = { id?: unknown; competitor?: unknown; title_fits?: unknown }
type Grades = { rows?: GradeRow[] }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function api<T>(base: string, a: Account, path: string, body?: unknown): Promise<{ status: number; json: T | null }> {
  const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { Cookie: a.cookie, Origin: base, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(90_000) })
  let json: T | null = null; try { json = await res.json() as T } catch { /* not JSON */ }
  return { status: res.status, json }
}
async function linkWorks(url: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(url)) return false
  for (const method of ['HEAD', 'GET']) {
    try {
      const r = await fetch(url, { method, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; dazl-acceptance/1.0)' }, signal: AbortSignal.timeout(15_000) })
      if (r.status < 400) return true
      if (method === 'GET') return false
    } catch { if (method === 'GET') return false }
  }
  return false
}
async function pool<T, R>(items: T[], size: number, work: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length); let next = 0
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await work(items[i]) } }))
  return out
}
function grade(cmd: string, prompt: string): Promise<Grades | null> {
  return new Promise<Grades | null>(done => {
    const p = spawn('/bin/sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'ignore'] }); let out = ''
    const timer = setTimeout(() => { p.kill('SIGKILL'); done(null) }, 10 * 60_000)
    p.stdout.on('data', d => { out += d }); p.on('error', () => { clearTimeout(timer); done(null) })
    p.on('close', () => { clearTimeout(timer); const m = /\{[\s\S]*\}/.exec(out); try { done(m ? JSON.parse(m[0]) as Grades : null) } catch { done(null) } })
    p.stdin.end(prompt)
  })
}
const usdOf = (status: ScanStatus | null): number | null => {
  const a = status?.cost?.actual; if (!a || typeof a !== 'object') return null
  for (const k of ['final_usd', 'total_usd', 'usd', 'total']) { const v = (a as Record<string, unknown>)[k]; if (typeof v === 'number') return v; if (v && typeof v === 'object') { const usd = (v as { usd?: unknown }).usd; if (typeof usd === 'number') return usd } }
  return null
}

async function runCase(base: string, a: Account, c: Case, known: string | undefined, maxMinutes: number, grader: string | undefined) {
  let job = known
  if (!job) {
    for (let attempt = 0; attempt < 120 && !job; attempt++) {   // up to an hour for the account's previous search to end
      const r = await api<ScanStarted>(base, a, '/api/scan', { query: `${c.seller} in ${c.place}`, offer: c.seller, budget: { paid_fallback: false, credit_enrichment: false, judge: false } })
      if (r.json?.job_id) { job = r.json.job_id; break }
      if (r.status === 409 && String(r.json?.error) === 'scan_active') { await sleep(30_000); continue }
      return { c, job: null, s: null, note: `REFUSED ${r.status} ${String(r.json?.error ?? '')}`.trim(), leads: [] as Lead[] }
    }
    if (!job) return { c, job: null, s: null, note: 'REFUSED (account busy)', leads: [] as Lead[] }
  }
  const started = Date.now(); let status: ScanStatus | null = null
  for (let first = true; ; first = false) {
    if (!(known && first)) await sleep(20_000)   // a search that already ran is read at once; one still running is waited for like any other
    status = (await api<ScanStatus>(base, a, '/api/scan/status?job_id=' + job).catch(() => ({ json: null }))).json
    const enrichment = status?.enrichment
    const active = ['pending', 'queued', 'running', 'enriching'].includes(String(status?.status)), enriching = enrichment && enrichment.state !== 'finished' && enrichment.state !== 'none' && enrichment.started_at
    if (status && !active && !(enriching && !enrichment.finished_at)) break
    if (Date.now() - started > maxMinutes * 60_000) break
  }
  const got = (await api<LeadsPage>(base, a, '/api/leads?job_id=' + job)).json, leads: Lead[] = Array.isArray(got) ? got : got?.leads ?? []
  const end = status?.enrichment?.finished_at ?? status?.last_progress_at ?? null, createdAt = status?.created_at
  const seconds = typeof end === 'number' && typeof createdAt === 'number' ? end - createdAt : null
  const nowS = Math.floor(Date.now() / 1000)
  const dated = leads.filter(l => { const d = reasonDate(l); return d !== null && nowS - d <= BAR.reasonDays * 86400 })
  const urls = [...new Set(dated.map(l => text(l.source_url)).filter(Boolean))]
  const linkOk = new Map<string, boolean>((await pool(urls, 8, async u => [u, await linkWorks(u)] as const)))
  let graded: { competitors: number | null; titleFits: Set<string> | null } = { competitors: null, titleFits: null }, grades: Grades | null = null
  if (grader && leads.length) {
    const rows = leads.map(l => ({ id: text(l.id), company: text(l.company), person: isNamed(l) ? text(l.name) : null, title: titleOf(l) || null }))
    grades = await grade(grader, `You are grading leads for a seller. SELLER: ${JSON.stringify(c.seller)} in ${JSON.stringify(c.place)}.\nFor each row decide two things.\n"competitor": true only when the company is in the SAME business as the seller (it sells what the seller sells), false when it could buy from the seller.\n"title_fits": true only when a person and a title are given and that title is one that decides or strongly influences buying what the seller sells at that company; false when the title is missing, unrelated or junior.\nReturn ONLY JSON: {"rows":[{"id":"...","competitor":true|false,"title_fits":true|false}]} with one entry per row, same ids.\nROWS: ${JSON.stringify(rows)}`)
    if (grades && Array.isArray(grades.rows) && grades.rows.length >= Math.floor(rows.length * 0.9))
      graded = { competitors: grades.rows.filter(r => r.competitor === true).length, titleFits: new Set(grades.rows.filter(r => r.title_fits === true).map(r => String(r.id))) }
  }
  const s = score(leads, { status: String(status?.status ?? 'unknown'), error: status?.stop_refusal_reason ?? null, seconds, usd: usdOf(status), nowS }, linkOk, graded)
  return { c, job, s, note: undefined as string | undefined, leads, grades }
}

async function main() {
  const base = (process.env.ACCEPT_BASE ?? 'https://dazl.ai').replace(/\/$/, '')
  const accounts: Account[] = (process.env.ACCEPT_COOKIES ?? '').split(',').map(s => s.trim()).filter(Boolean).map((file, i) => {
    const jar = JSON.parse(readFileSync(file, 'utf8')) as { name: string; value: string }[]
    return { cookie: jar.map(k => `${k.name}=${k.value}`).join('; '), label: 'account ' + (i + 1) }
  })
  if (!accounts.length) throw new Error('ACCEPT_COOKIES names no cookie file')
  // Each test account starts as a new person's would: no saved "do not approach" list left over from another test (one such
  // list, left on an account, told every later search on it to leave those kinds of company out).
  for (const a of accounts) {
    const r = await api<Profile>(base, a, '/api/settings/profile', { skip_kinds: '' })
    if (r.status !== 200 || text(r.json?.skip_kinds)) throw new Error(`${a.label}: the saved "do not approach" list could not be cleared (${r.status})`)
  }
  const health = await (await fetch(base + '/api/health', { signal: AbortSignal.timeout(20_000) })).json().catch(() => null) as Health | null
  const commit = String(health?.commit ?? 'unknown'), day = new Date().toISOString().slice(0, 10)
  const only = new Set((process.env.ACCEPT_ONLY ?? '').split(',').map(s => Number(s.trim())).filter(Boolean))
  const known = new Map((process.env.ACCEPT_JOBS ?? '').split(',').map(s => s.trim().split('=')).filter(p => p.length === 2).map(p => [Number(p[0]), p[1]] as const))
  const cases = [...SPEC_CASES, ...randomCases(Number(process.env.ACCEPT_RANDOM ?? 2))].filter(c => !only.size || only.has(c.n))
  type Result = { c: Case; job: string | null; s: Score | null; note?: string; leads: Lead[]; grades?: Grades | null }
  const results: Result[] = [], maxMinutes = Number(process.env.ACCEPT_MAX_MINUTES ?? 60)
  const done = (r: Result) => {
    // The search's id is printed with each result, so a run that was stopped can be taken up again with ACCEPT_JOBS.
    results.push(r); console.error(`case ${r.c.n} done (search ${r.job ?? 'none'}): ${r.s ? `${r.s.companies} companies, ${r.s.passed ? 'PASS' : 'FAIL'}` : r.note}`)
  }
  const failed = (c: Case, job: string | null) => (e: unknown): Result => ({ c, job, s: null, note: 'ERROR ' + String(e).slice(0, 60), leads: [] })
  // A search that already ran is read back by the account that ran it: to any other account it does not exist, and a runner
  // that pulled it would wait out the whole time limit and score nothing.
  for (const c of cases.filter(c => known.has(c.n))) {
    const job = known.get(c.n)!
    let owner: Account | undefined
    for (const a of accounts) {
      const st = (await api<ScanStatus>(base, a, '/api/scan/status?job_id=' + job).catch(() => ({ json: null }))).json
      if (st && typeof st.status === 'string') { owner = a; break }
    }
    done(owner ? await runCase(base, owner, c, job, maxMinutes, process.env.ACCEPT_GRADER).catch(failed(c, job)) : { c, job, s: null, note: 'NOT FOUND (no test account owns this search)', leads: [] as Lead[] })
  }
  const queue = cases.filter(c => !known.has(c.n))
  await Promise.all(accounts.map(async a => {
    for (let c = queue.shift(); c; c = queue.shift()) done(await runCase(base, a, c, undefined, maxMinutes, process.env.ACCEPT_GRADER).catch(failed(c, null)))
  }))
  results.sort((x, y) => x.c.n - y.c.n)
  const out = table(results.map(r => ({ c: r.c, s: r.s, note: r.note })))
  const passed = results.filter(r => r.s?.passed).length
  const summary = `dazl acceptance ${day} on ${commit.slice(0, 8)} (${base})\n${passed} of ${results.length} searches pass. Bar: >=${BAR.companies} companies, 0 rivals, >=60% named with a fitting title, >=60% verified contact, >=80% dated reason with a working link, under ${BAR.minutes} min. n/g = not graded (counts as not passed). * = random pair.\nSend flow: not run by this script yet. Draft check: not run by this script yet.`
    + (process.env.ACCEPT_NOTE ? '\n' + process.env.ACCEPT_NOTE : '')
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'), dir = process.env.ACCEPT_OUT ?? join(root, 'bench', 'acceptance')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${day}-${commit.slice(0, 8)}.json`)
  // Contact details are not saved: the file keeps counts and, per lead, only what the score was computed from.
  writeFileSync(file, JSON.stringify({ day, commit, base, bar: BAR, passed, total: results.length, send_flow: 'not_run', draft_check: 'not_run',
    cases: results.map(r => ({ ...r.c, job: r.job, note: r.note ?? null, score: r.s, leads: r.leads.map(l => ({ id: l.id, company: l.company, named: isNamed(l), title: titleOf(l) || null, state: l.discover_state, reason_date: reasonDate(l), source_url: l.source_url })) })) }, null, 1))
  console.log(summary + '\n\n' + out + '\n\nsaved ' + file)
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID)
    await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text: summary + '\n\n```\n' + out + '\n```', parse_mode: 'Markdown' }) }).catch(() => {})
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(e => { console.error(e); process.exit(1) })
