// #2122: the Inbox notice (gmail-gate.tsx) and the Settings Replies panel, rendered from what the REAL
// GET /api/outreach/replies answers for each kind of mailbox. In-memory store, stubbed session, no network, no mailbox.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import Database from 'better-sqlite3'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as jsx from 'react/jsx-runtime'
import ts from 'typescript'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../../lib/db/client.ts'
import { saveSmtpMailbox } from '../../lib/email/smtp-store.ts'
import { acceptReadConsent } from '../../lib/outreach/replies.ts'
import * as view from '../../lib/outreach/replies-view.ts'
import * as explainer from '../../lib/auth-google-explainer.ts'

const raw = new Database(':memory:'); migrateAllSqlite(raw); setScanDb(raw)
const { GET } = await import('../../app/api/outreach/replies/route.ts')

// The component as shipped, with its loaded answer already in its first state slot (effects do not run in a static render).
function render(file: string, info: unknown, props: Record<string, string> = {}): string {
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../../app/app/${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: file })
  let slot = 0
  const modules: Record<string, unknown> = {
    react: { useEffect: () => {}, useState: (initial: unknown) => [slot++ === 0 ? info : initial, () => {}] },
    'react/jsx-runtime': jsx, '@/lib/auth-google-explainer': explainer, '@/lib/outreach/replies-view': view, './ui/icons': { Icon: () => null },
  }
  const exports = {} as { default: ComponentType<Record<string, string>> }
  runInNewContext(outputText, { exports, require: (key: string) => { assert.ok(key in modules, key); return modules[key] } })
  return renderToStaticMarkup(createElement(exports.default, { intro: '', ...props }))
}

// What the Follow-ups page really hands the notice.
function followupsGateProps(): Record<string, string> {
  const tag = readFileSync(new URL('../../app/app/follow-ups/followups-client.tsx', import.meta.url), 'utf8').match(/<GmailGate ([^>]*)\/>/)
  assert.ok(tag, 'the Follow-ups page shows the notice')
  return Object.fromEntries([...tag[1].matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], m[2]]))
}

async function shown(tenant: string, o: { own?: 'send' | 'read'; gmail?: 'active' | 'needs_reconnect'; consent?: boolean }) {
  raw.prepare("INSERT INTO users (id, email, password_hash, salt) VALUES (?, ?, 'x', 'y')").run(tenant, `${tenant}@seller.example`)
  if (o.own) await saveSmtpMailbox(sqliteDb(raw), tenant, { host: 'smtp.mailhost.example', port: 465, username: `${tenant}@acme.example`, password: 'x',
    imap: o.own === 'read' ? { host: 'imap.mailhost.example', port: 993 } : null }, Buffer.alloc(32, 3))
  if (o.gmail) raw.prepare("INSERT INTO gmail_accounts (tenant_id, email, refresh_ct, status, read_granted) VALUES (?, 'pat@gmail.example', 'ct', ?, 0)").run(tenant, o.gmail)
  if (o.consent) acceptReadConsent(raw, tenant)
  setUser({ id: tenant, business_name: 'Test Co' })
  const response = await GET()
  assert.equal(response.status, 200)
  const info = await response.json()
  return { gate: render('gmail-gate.tsx', info), followups: render('gmail-gate.tsx', info, followupsGateProps()), panel: render('settings/replies-panel.tsx', info) }
}

test('an own mailbox that can be read, reading not turned on: told to turn it on, not to open Gmail', async () => {
  const { gate, panel } = await shown('off', { own: 'read' })
  assert.match(gate, /Reply reading is off.*href="\/app\/settings#replies"/)
  assert.doesNotMatch(gate, /Gmail/)
  assert.match(panel, /Turn on reply reading/)
})

test('an own mailbox connected for sending only: told what to add, not to open or connect Gmail', async () => {
  const { gate, panel } = await shown('send', { own: 'send' })
  assert.match(gate, /Check replies in your own mailbox.*incoming mail server.*href="\/app\/settings#gmail"/)
  assert.match(panel, /connected for sending only.*incoming mail server/)
  for (const html of [gate, panel]) assert.doesNotMatch(html, /Gmail/)
})

test('an own mailbox beside a Gmail connection that stopped working: the own mailbox is what sends', async () => {
  const { gate, panel } = await shown('stale', { own: 'send', gmail: 'needs_reconnect' })
  for (const html of [gate, panel]) assert.doesNotMatch(html, /Gmail/)
})

test('an own mailbox that is read says so and leads to the Inbox', async () => {
  const { gate, followups } = await shown('on', { own: 'read', consent: true })
  assert.match(gate, /Reply reading is on.*href="\/app\/inbox"/)
  assert.match(followups, /Automatic follow-ups to people who replied are not sent from this mailbox/, 'reading being on is not why follow-ups are off')
  assert.doesNotMatch(gate, /follow-ups/)
  assert.doesNotMatch(gate, /Gmail/)
})

test('controls: Gmail workspaces, and one with no mailbox beside another workspace that has one, read as before', async () => {
  const active = await shown('gmail', { gmail: 'active' })
  assert.match(active.gate, /Check replies in Gmail/)
  assert.match(active.panel, /Gmail is connected send-only/)
  assert.match((await shown('both', { own: 'send', gmail: 'active' })).gate, /Check replies in Gmail/, 'Gmail is what sends')
  assert.match((await shown('broken', { gmail: 'needs_reconnect' })).gate, /Gmail needs to reconnect/)
  const none = await shown('none', {})
  assert.match(none.gate, /Check replies in Gmail/)
  assert.match(none.panel, /Connect Gmail/)
})
