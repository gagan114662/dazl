import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { Writable } from 'node:stream'
import { createElement, type ComponentType } from 'react'
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import Database from 'better-sqlite3'
import { FREE_BETA_TERMS, PRIVACY } from '../lib/legal/policy.ts'
import * as site from '../lib/site.ts'
import { IMAP_READ_LIMITS } from '../lib/email/imap-monitor.ts'
import { IMAP_HEADER_FIELDS } from '../lib/email/imap-client.ts'
import { imapReadingMailbox, imapReadTenants } from '../lib/outreach/mailbox.ts'
import { acceptReadConsent, revokeReadConsent } from '../lib/outreach/replies.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createJob } from '../lib/scan/store-db.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import { historyJobs } from '../lib/scan/history-jobs.ts'
import { unfinishedRuns } from '../lib/scan/unfinished-runs.ts'
import { runStatusOf } from '../lib/run-status.ts'
import { plainRun } from '../lib/plain-problem.ts'
import type { ScanRecord } from '../lib/scan/scan-outcome.ts'
import * as savedPlays from '../lib/saved-plays.ts'
import * as holdWords from '../lib/outreach/hold-words.ts'
import * as unfinished from '../lib/scan/unfinished-runs.ts'

const read = (p: string) => readFileSync(new URL('../' + p, import.meta.url), 'utf8')
const require = createRequire(import.meta.url)
// Loads a real page module without a browser: its hooks are handed the state it would have after loading.
function pageModule(path: string, imports: Record<string, unknown>): { default: ComponentType<Record<string, unknown>>; [name: string]: unknown } {
  const { outputText } = ts.transpileModule(read(path), { fileName: path, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } })
  const exports = {} as { default: ComponentType<Record<string, unknown>> }
  vm.runInNewContext(outputText, { exports, Intl, URL, require: (id: string) => imports[id] ?? (id.startsWith('@/') || id.startsWith('.') ? new Proxy({ default: () => null }, { get: (t, k) => k in t ? t[k as 'default'] : () => null }) : require(id)) })
  return exports
}
const component = (path: string, imports: Record<string, unknown>) => pageModule(path, imports).default
const text = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ')

const KEPT = "You weren't charged, and this search didn't use up a free search."
const NOW = 1_800_000_000
function store() {
  const raw = new Database(':memory:'); migrateAllSqlite(raw)
  for (const id of ['T', 'P']) raw.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'n', 'b', 'x', 'y')").run(id, `${id}@example.test`)
  return { raw, db: sqliteDb(raw) }
}

test('#2122 the privacy page describes both ways to connect a mailbox, and when replies are read, as the code does it', () => {
  const said = PRIVACY.find(s => s.heading === 'Your mailbox and replies')?.paragraphs.join('\n') ?? ''
  assert.match(said, /Gmail connected through Google: .*send access only.*does not read your replies through this connection/)
  assert.match(said, /dazl reads replies only when you have added your incoming mail server and turned on reply reading in Settings/)
  assert.doesNotMatch(PRIVACY.flatMap(s => s.paragraphs).join('\n'), /does not read your replies\./, 'never said of every mailbox')

  // both conditions, each on its own not enough; turning either off stops the reading
  const { raw } = store()
  const mailbox = (imap: string | null) => raw.prepare("INSERT OR REPLACE INTO mailbox_connections (id, tenant_id, provider, smtp_host, smtp_port, smtp_username, smtp_password_encrypted, imap_host, imap_port, imap_username, imap_password_encrypted, created_at, updated_at) VALUES ('m', 'T', 'smtp', 'smtp.example.test', 587, 't@example.test', 'x', ?, 993, 't@example.test', ?, '', '')").run(imap, imap && 'x')
  const reads = () => [!!imapReadingMailbox(raw, 'T'), imapReadTenants(raw).includes('T')]
  mailbox('imap.example.test'); assert.deepEqual(reads(), [false, false], 'a server without the person turning reading on')
  acceptReadConsent(raw, 'T'); assert.deepEqual(reads(), [true, true])
  mailbox(null); assert.deepEqual(reads(), [false, false], 'turned on without an incoming server')
  mailbox('imap.example.test'); revokeReadConsent(raw, 'T'); assert.deepEqual(reads(), [false, false])
  raw.close()

  // when and what: on the schedule and on request, three header lines, a week back at first, nothing changed in the mailbox
  assert.match(said, /automatically every few minutes, and when you ask it to check/)
  assert.match(said, /sender and message-reference lines/); assert.equal(IMAP_HEADER_FIELDS, 'FROM IN-REPLY-TO REFERENCES')
  assert.match(said, /at least the week before/); assert.equal(IMAP_READ_LIMITS.windowDays, 7)
  assert.match(said, /does not mark, move or delete/)
})

test('#2122 the home page does not say every email goes from Gmail', async () => {
  // The visitor's session decides which calls to action the page streams; the copy about mail must hold for each.
  const strings = (props: Record<string, unknown>) => Object.fromEntries(Object.entries(props).filter(([, value]) => typeof value === 'string'))
  const child = (props: Record<string, unknown>) => createElement('span', { 'data-component-props': JSON.stringify(strings(props)) })
  const home = (session: () => Promise<boolean>) => pageModule('app/page.tsx', {
    'next/link': { default: 'a' }, 'next/image': { default: (props: Record<string, unknown>) => createElement('img', strings(props)) },
    './trial-allowance': { PublicTrialAllowance: child }, './landing-intro': { default: child }, './source-story': { default: child },
    './landing-menu': { default: child }, './landing-demo': { default: child },
    'next/headers': { cookies: async () => ({ get: () => undefined }) },
    'next/server': { connection: async () => undefined },
    '@/lib/site': site, '@/lib/legal/policy': { FREE_BETA_TERMS },
    '@/lib/auth-gate': { checkSessionWithin: session },
  })
  const streamed = (Home: ComponentType<Record<string, unknown>>) => new Promise<string>((resolve, reject) => {
    let html = ''
    const sink = new Writable({
      write(chunk, _encoding, done) { html += chunk.toString(); done() },
      final(done) { resolve(html); done() },
    })
    sink.on('error', reject)
    const stream = renderToPipeableStream(createElement(Home), { onAllReady() { stream.pipe(sink) }, onError: reject })
  })
  const Banner = component('app/banner.tsx', {})
  const signedOutHtml = await streamed(home(async () => false).default)
  const signedInHtml = await streamed(home(async () => true).default)
  // Before the session check answers, the streamed shell shows each Suspense fallback.
  const checkingHtml = renderToStaticMarkup(createElement(home(() => new Promise<boolean>(() => {})).default))
  const [signedOut, signedIn, checking] = [signedOutHtml, signedInHtml, checkingHtml].map(text)
  assert.ok(signedOut.includes('Start free') && !signedOut.includes('Open your workspace'), 'signed-out calls to action')
  assert.ok(signedIn.includes('Open your workspace') && !signedIn.includes('Start free'), 'signed-in calls to action')
  assert.ok(checking.includes('Get started') && !checking.includes('Open your workspace') && !checking.includes('Go to app'), 'fallbacks while the session is checked')
  for (const [view, page, html] of [['signed out', signedOut, signedOutHtml], ['signed in', signedIn, signedInHtml], ['checking the session', checking, checkingHtml]]) {
    assert.equal((html.match(/own Gmail/g) ?? []).length, 1, view)
    assert.ok(page.includes('dazl uses Google APIs only to sign you in and to send emails you approve from your own Gmail.'), view)
    assert.ok(page.includes('it goes from your own mailbox: Gmail, or another email account that allows app passwords.'), view)
  }
  // Search results and link previews show the exported metadata, not the page body.
  const metadata = home(async () => false).metadata as { title: unknown; description: unknown; openGraph: { title: unknown; description: unknown }; twitter: { title: unknown; description: unknown } }
  const previews = [metadata.title, metadata.description, metadata.openGraph.title, metadata.openGraph.description, metadata.twitter.title, metadata.twitter.description]
  for (const shown of previews) assert.ok(typeof shown === 'string' && shown.length > 0)
  assert.doesNotMatch(JSON.stringify(metadata), /own Gmail/)
  const bannerHtml = renderToStaticMarkup(createElement(Banner))
  assert.match(text(bannerHtml), /reach them from your own mailbox/)
  assert.doesNotMatch(bannerHtml, /Gmail/)
})

test('#1042 #1571 Plays promises no repeat to an account that has none, and Leads offers a weekly one only where it can run', () => {
  const plays = (watches: object[]) => {
    const list = watches.map(w => ({ key: 'watch-w', kind: 'watch', id: 'w', query: 'bakeries', runs: [], last_job_id: null, last_run_at: null, last_status: null, ...w }))
    const first = [{ plays: list, watches, monitors: [], emails: false }]
    const Page = component('app/app/plays/plays-client.tsx', {
      react: { useState: (init: unknown) => [first.length ? first.shift() : init, () => {}], useEffect: () => {}, useRef: (v: unknown) => ({ current: v }), useCallback: (f: unknown) => f },
      'next/link': { default: 'a' }, '@/lib/saved-plays': savedPlays,
    })
    return text(renderToStaticMarkup(createElement(Page)))
  }
  const empty = plays([])
  assert.match(empty, /No plays yet/)
  assert.doesNotMatch(empty, /every day|daily|by itself/i)
  assert.match(empty, /It runs once\. To search again, start it again from Leads\./)
  assert.doesNotMatch(empty, /weekly/i, 'a new account has no AI key, and lib/watch.ts pauses its repeat at the first run')
  const row = { id: 'w', query: 'bakeries', icp: null, active: true, next_run_at: NOW, last_run_at: null, paused_reason: null, last_job_id: null, last_status: null, new_leads: 0 }
  assert.doesNotMatch(plays([{ ...row, auto: false, interval_s: 604800 }]), /daily/i)
  assert.match(plays([{ ...row, auto: true, interval_s: 86400 }]), /Your first play's daily repeat can use your free searches/, 'an older account whose daily repeat still runs is told what it uses')
})

test('#1862 #1727 a failed free search says it did not use up a free search, only when that is what the count says', async () => {
  const { raw, db } = store()
  raw.prepare("INSERT INTO tenant_plans (tenant_id, plan) VALUES ('P', 'pro')").run()
  type Row = { tenant?: string; error?: string; funded?: string; settled?: number | null; status?: string }
  const add = async (o: Row) => {
    const tenant = o.tenant ?? 'T', id = await createJob(db, tenant, { business_name: 'b', industry: 'i', location: 'l' }, null, NOW)
    raw.prepare("UPDATE scan_jobs SET status = 'running', claimed_at = ?, attempts = 1 WHERE id = ?").run(NOW, id)
    raw.prepare("INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at, settled_at, settled_attempt) VALUES (?, ?, ?, 0.75, 1, ?, ?, ?)").run('r' + id, tenant, id, NOW, o.settled === null ? null : NOW, o.settled === null ? null : o.settled ?? 1)
    raw.prepare('UPDATE scan_jobs SET status = ?, error = ?, finished_at = ?, claimed_at = NULL, funded_by = ?, spend_reserved_usd = 0.4 WHERE id = ?').run(o.status ?? 'failed', o.error ?? 'source_error', NOW + 9, o.funded ?? 'trial', id)
    return { id, tenant }
  }
  const says = async ({ id, tenant }: { id: string; tenant: string }) => {
    const page = (await readScanStatus(db, tenant, id))?.outcome as { free_search_kept?: true }
    const rec = (await historyJobs(db, tenant)).find(j => j.id === id) as unknown as ScanRecord
    const home = unfinishedRuns([rec], 0)[0] as { note?: string } | undefined
    return [page.free_search_kept === true, home?.note ?? null, plainRun(runStatusOf(rec)).detail === KEPT]
  }
  for (const error of ['source_error', 'accounting_uncertain', 'provider_rejected', 'provider_rate_limited', 'internal_error', 'spend_refused'])
    assert.deepEqual(await says(await add({ error })), [true, KEPT, true], error)
  for (const [why, o] of Object.entries({
    'the person stopped it, so it counts': { error: 'cancelled' },
    'its run has not settled, so it still counts': { settled: null },
    'only an earlier attempt settled': { settled: 0 },
    'it did not run on a free search': { funded: 'user' },
    'a paid plan has no free searches': { tenant: 'P' },
    'it finished': { status: 'done', error: '' },
  } as Record<string, Row>)) assert.deepEqual((await says(await add(o))).map(Boolean), [false, false, false], why)
  raw.close()

  const job = (i: number, kept: boolean) => ({ id: String(i).repeat(24), created_at: NOW + i, status: 'failed', error: 'source_error', query: `Request ${i}`, has_retry_offer: true, ...(kept ? { free_search_kept: true } : {}) })
  const state = [{ since: 0, window_days: 30, tiles: { leads: 0, contacted: 0, replied: 0, interested: 0 }, latest_leads: [], latest_replies: [] }, { ready: 0, judged: 0 }, [job(1, true), job(2, false)]]
  const Home = component('app/app/home-results.tsx', { react: { useState: () => [state.shift()], useEffect: () => {} }, 'next/link': { default: 'a' }, './home-results.css': {}, '@/lib/outreach/hold-words': holdWords, '@/lib/scan/unfinished-runs': unfinished })
  const rows = renderToStaticMarkup(createElement(Home)).match(/<li\b.*?<\/li>/g)!.map(text)
  assert.deepEqual(rows.map(r => [/Request \d/.exec(r)![0], r.includes(KEPT)]), [['Request 2', false], ['Request 1', true]])
})
