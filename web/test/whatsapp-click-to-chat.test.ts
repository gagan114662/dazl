// Contact depth: business phone numbers in full international form, a per-lead WhatsApp click-to-chat link built from the
// approved email (sent by the person, one lead at a time; dazl sends nothing), and opt-outs that cover email, phone and
// WhatsApp together.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { addEnrichment, migrateConnectors } from '../lib/connectors/store.ts'
import { migrateSequences } from '../lib/outreach/sequences.ts'
import { migrateSmtpMailboxes } from '../lib/email/smtp-store.ts'
import { approve, isSuppressed, recordOptOut, markAskedToStop, markSentManually, OutreachError, phoneOptedOut, saveSettings, unsubToken, unsubscribeByToken } from '../lib/outreach/service.ts'
import { manualFollowup, withCopyOut } from '../lib/outreach/copy-out.ts'
import { countryOfSite, toE164, whatsappHref, WHATSAPP_MAX } from '../lib/outreach/phone.ts'
import { extractContacts } from '../lib/connectors/sitecrawl.ts'
import { GAPS_S } from '../lib/outreach/sequences.ts'

const NOW = 1_800_000_000
const master = randomBytes(32)
const code = (c: string) => (e: unknown) => e instanceof OutreachError && e.code === c

test('numbers become international only from what is known, never by guessing', () => {
  assert.equal(toE164('+27 21 555 0100'), '+27215550100')
  assert.equal(toE164('0027 (21) 555-0100'), '+27215550100')
  assert.equal(toE164('021 555 0100', 'ZA'), '+27215550100')
  assert.equal(toE164('(021) 555-0100', null), null, 'a national number with no known country is left as printed')
  assert.equal(toE164('27 21 555 0100', 'ZA'), '+27215550100', 'written with the country code but no +')
  assert.equal(toE164('020 7946 0018', 'GB'), '+442079460018')
  assert.equal(toE164('+44 (0)20 7946 0018'), '+442079460018')
  assert.equal(toE164('0044 (0)20 7946 0018'), '+442079460018')
  assert.equal(toE164('+39 (0)6 1234 5678'), '+390612345678')
  assert.equal(toE164('09 123 4567', 'NZ'), '+6491234567')
  assert.equal(toE164('(416) 555-0123', 'CA'), '+14165550123')
  assert.equal(toE164('1-416-555-0123', 'US'), '+14165550123')
  assert.equal(toE164('06 1234 5678', 'IT'), '+390612345678', 'Italy keeps the leading 0')
  assert.equal(toE164('8 495 123 45 67', 'RU'), '+74951234567', 'Russia dials 8 at home')
  assert.equal(toE164('612 34 56 78', 'ES'), '+34612345678', 'Spain has no trunk prefix')
  assert.equal(toE164('+1 416 555 0123 ext. 204'), '+14165550123', 'an extension is dropped')
  assert.equal(toE164('CALL-NOW', 'US'), null)
  assert.equal(toE164('12345', 'ZA'), null)
  assert.equal(toE164('9 123 4567', 'NZ'), null, 'no trunk prefix and no country code: ambiguous, so left out')
})

test('the country of a website comes from its country-code ending, and generic endings say nothing', () => {
  assert.equal(countryOfSite('acme.co.za'), 'ZA')
  assert.equal(countryOfSite('https://www.acme.co.uk/contact'), 'GB')
  assert.equal(countryOfSite('acme.de'), 'DE')
  assert.equal(countryOfSite('acme.com'), null)
  assert.equal(countryOfSite('acme.io'), null, '.io is sold worldwide')
  assert.equal(countryOfSite('acme.co'), null)
})

test('the WhatsApp link opens a chat with the words filled in, and a too-long one is not offered', () => {
  const href = whatsappHref('+27215550100', 'Hi Sam,\r\nA question & an idea?')!
  assert.equal(href, 'https://wa.me/27215550100?text=Hi%20Sam%2C%0AA%20question%20%26%20an%20idea%3F')
  assert.equal(whatsappHref('+27215550100', 'x'.repeat(WHATSAPP_MAX)), null)
  assert.equal(whatsappHref('+12', 'hi'), null)
})

test('the site crawl reads a number printed after a phone label, and not dates, tax numbers or a tel: duplicate', () => {
  // real wording seen on small-business contact pages
  const html = '<p>Tel: 021 555 0100</p><a href="tel:0215550100">Call</a><p>WhatsApp: +27 82 555 0199</p><p>Call us on (021) 555-0111</p>' +
    '<p>Established 2009-2010. VAT No. 4123456789. Reg 2015/123456/07</p><p>Téléphone : 01 23 45 67 89</p>'
  const phones = extractContacts(html, 'https://acme.co.za/contact', 'acme.co.za').filter(f => f.kind === 'phone').map(f => f.value)
  assert.deepEqual(phones, ['0215550100', '+27 82 555 0199', '(021) 555-0111', '01 23 45 67 89'])
})

function setup() {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateSequences(db)
  db.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY); INSERT INTO users (id) VALUES ('A'), ('B')")
  migrateSmtpMailboxes(db)
  return db
}
function approvedWithPhone(db: Database.Database, tenant = 'A', o: { phone?: string; site?: string; email?: string; test?: boolean } = {}) {
  saveSettings(db, tenant, { sender_name: 'Pat Smith', postal_address: '100 Example Road, Suite 2, Exampletown EX 00000' })
  const job = createJob(db, tenant, { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex')
  const email = o.email ?? 'sam@acme.co.za'
  db.prepare('INSERT INTO leads (id, scan_job_id, company, name, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(lead, job, 'Acme', 'Sam Lee', email, 'Hiring roofers', 'https://acme.co.za/jobs', 'Acme is hiring roofers', 90)
  db.prepare("UPDATE leads SET human_confirmed_at = ?, human_confirmed_from = 'test_review' WHERE id = ?").run(NOW, lead)
  const site = o.site ?? 'acme.co.za'
  const e = (kind: string, value: string) => addEnrichment(db, tenant, lead, { connector: 'sitecrawl', kind, value, label: kind === 'phone' ? 'phone published on the company site' : 'evidence_own_domain', confidence: null, source_url: `https://${site}/contact`, source_date: '2026-12-14', retrieved_at: NOW })
  e('domain', `${site}|evidence_own_domain`)
  if (o.phone !== '') e('phone', o.phone ?? '021 555 0100')
  db.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, test) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(mid, tenant, lead, email, 'A quick question', 'Hi Sam,\n\nThis is a draft message for review, about your roofing crew & schedule.\n\nThanks,', o.test ? 1 : 0)
  approve(db, tenant, mid, false, { copyOut: true })
  return { lead, mid }
}
const rev = (db: Database.Database, id: string) => (db.prepare('SELECT words_rev FROM outreach_messages WHERE id = ?').get(id) as { words_rev: number }).words_rev
const viewOf = async (db: Database.Database, tenant: string, mid: string) => (await withCopyOut(db, tenant, [{ id: mid, status: (db.prepare('SELECT status FROM outreach_messages WHERE id = ?').get(mid) as { status: string }).status }], { master, baseUrl: 'https://app.test', now: NOW })).messages[0]

test('an approved email whose company publishes a number gets a click-to-chat link with the approved words, footer and unsubscribe link', async () => {
  const db = setup()
  const { mid } = approvedWithPhone(db)
  const v = await viewOf(db, 'A', mid)
  assert.ok(v.whatsapp, 'offered')
  assert.equal(v.whatsapp!.numbers[0].e164, '+27215550100', 'the national number is read with the country of the company\'s own website')
  assert.equal(v.whatsapp!.numbers[0].source_url, 'https://acme.co.za/contact')
  const text = decodeURIComponent(v.whatsapp!.numbers[0].href.split('?text=')[1])
  assert.match(text, /^Hi Sam,\n\nThis is a draft message for review/)
  assert.match(text, /Pat Smith\n100 Example Road/)
  assert.match(text, new RegExp(`https://app\\.test/api/unsubscribe\\?t=${mid}\\.[a-f0-9]{32}`))
  assert.equal(v.whatsapp!.words_rev, rev(db, mid))
})

test('no link on a guess, for a test message, or for a person or number that opted out', async () => {
  const db = setup()
  const guess = approvedWithPhone(db, 'A', { site: 'acme.com', email: 'sam@acme.com' })
  assert.equal((await viewOf(db, 'A', guess.mid)).whatsapp, undefined, 'a national number on a .com site with no account country is not read')
  const intl = approvedWithPhone(db, 'A', { site: 'acme.com', email: 'jo@acme.com', phone: '+27 21 555 0100' })
  assert.ok((await viewOf(db, 'A', intl.mid)).whatsapp, 'printed with its country code, it is read anywhere')
  const t = approvedWithPhone(db, 'A', { email: 'test@acme.co.za', test: true })
  assert.equal((await viewOf(db, 'A', t.mid)).whatsapp, undefined, 'a test message never goes to a real business number')
  const optedNumber = approvedWithPhone(db, 'A', { email: 'kim@acme.co.za', phone: '021 555 0177' })
  db.prepare("INSERT INTO phone_suppressions (tenant_id, phone, reason) VALUES ('B', '27215550177', 'unsubscribe')").run()
  assert.equal((await viewOf(db, 'A', optedNumber.mid)).whatsapp, undefined, 'an unsubscribe by number from any workspace covers every workspace')
})

test('I sent it on WhatsApp records the number, only one the company publishes and never one that opted out; no email follow-up is lined up', async () => {
  const db = setup()
  const { mid } = approvedWithPhone(db)
  await assert.rejects(markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW, whatsapp: '+27215559999' }), code('phone_not_published'))
  db.prepare("INSERT INTO phone_suppressions (tenant_id, phone, reason) VALUES ('A', '27215550100', 'manual')").run()
  await assert.rejects(markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW, whatsapp: '+27215550100' }), code('phone_opted_out'))
  db.prepare("DELETE FROM phone_suppressions").run()
  assert.equal(await markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW, whatsapp: '+27215550100' }), 'recorded')
  const r = db.prepare('SELECT status, sent_manually_at, whatsapp_to FROM outreach_messages WHERE id = ?').get(mid) as { status: string; sent_manually_at: number; whatsapp_to: string }
  assert.deepEqual(r, { status: 'sent', sent_manually_at: NOW, whatsapp_to: '+27215550100' })
  assert.deepEqual(manualFollowup(db, 'A', mid, { now: NOW + GAPS_S[1] + 1, master }), { state: 'held', reason: 'sent_on_whatsapp' })
  assert.equal(await markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW, whatsapp: '+27215550100' }), 'already_sent', 'a repeat records nothing')
})

test('an unsubscribe from the link in a WhatsApp message stops email and WhatsApp to that person in every workspace', async () => {
  const db = setup()
  const { mid } = approvedWithPhone(db)
  await markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW, whatsapp: '+27215550100' })
  assert.equal(unsubscribeByToken(db, unsubToken(mid, master), master), true)
  assert.equal(isSuppressed(db, 'A', 'sam@acme.co.za'), true)
  assert.equal(phoneOptedOut(db, 'A', '+27215550100'), true)
  assert.equal(phoneOptedOut(db, 'B', '+27 21 555 0100'), true, 'the same number written another way, from another workspace')
  const other = approvedWithPhone(db, 'B', { email: 'office@acme.co.za' })
  assert.equal((await viewOf(db, 'B', other.mid)).whatsapp, undefined)
})

test('they asked me to stop: one press stops email, phone and WhatsApp for that person', async () => {
  const db = setup()
  const { mid } = approvedWithPhone(db)
  await markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW, whatsapp: '+27215550100' })
  assert.throws(() => markAskedToStop(db, 'B', mid), code('not_found'), 'only the workspace that owns the message')
  assert.equal(markAskedToStop(db, 'A', mid), 'recorded')
  assert.equal(isSuppressed(db, 'A', 'sam@acme.co.za'), true)
  assert.equal(phoneOptedOut(db, 'A', '+27215550100'), true)
  assert.equal(markAskedToStop(db, 'A', mid), 'recorded', 'a repeat changes nothing')
  // an email-only send: the opt-out still covers the address, so no WhatsApp link is offered for them later
  const e = approvedWithPhone(db, 'A', { email: 'lee@acme.co.za', phone: '021 555 0123' })
  await markSentManually(db, 'A', e.mid, { wordsRev: rev(db, e.mid), now: NOW })
  markAskedToStop(db, 'A', e.mid)
  assert.equal(isSuppressed(db, 'A', 'lee@acme.co.za'), true)
})

test('the route takes both actions with a send-level role and a checked number, and a deleted workspace can keep phone opt-outs with its email ones', () => {
  const route = readFileSync(new URL('../app/api/outreach/[id]/route.ts', import.meta.url), 'utf8')
  assert.match(route, /action === 'sent_on_whatsapp'\) \{\n\s+\/\/[^\n]*\n\s+\/\/[^\n]*\n\s+const no = denied\(g\.user, 'send'\)/)
  assert.match(route, /\/\^\\\+\[1-9\]\\d\{7,14\}\$\/\.test\(body\.phone\)/)
  assert.match(route, /action === 'asked_to_stop'/)
  const life = readFileSync(new URL('../lib/tenant/lifecycle.ts', import.meta.url), 'utf8')
  assert.equal(life.split("['suppressions', 'phone_suppressions']").length - 1, 2)
})

test('#2258 a link unsubscribe promotes an existing local block on the sent number', async () => {
  const db = setup()
  try {
    const { mid } = approvedWithPhone(db)
    await markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW, whatsapp: '+27215550100' })
    recordOptOut(db, 'A', { phone: '+27215550100' }, 'manual')
    assert.equal(phoneOptedOut(db, 'B', '+27215550100'), false)
    const token = unsubToken(mid, master)
    assert.equal(unsubscribeByToken(db, token, master), true)
    assert.equal(unsubscribeByToken(db, token, master), true)
    recordOptOut(db, 'A', { phone: '+27215550100' }, 'manual')
    assert.equal(phoneOptedOut(db, 'B', '+27215550100'), true)
    const other = approvedWithPhone(db, 'B', { email: 'office@acme.co.za' })
    assert.equal((await viewOf(db, 'B', other.mid)).whatsapp, undefined)
  } finally { db.close() }
})

test('#2258 the optional trunk prefix cannot bypass a phone opt-out on an approved draft', async () => {
  const db = setup()
  try {
    const { mid } = approvedWithPhone(db, 'B', { phone: '+27 (0) 21 555 0100' })
    recordOptOut(db, 'A', { phone: '+27215550100' }, 'unsubscribe')
    assert.equal((await viewOf(db, 'B', mid)).whatsapp, undefined)
  } finally { db.close() }
})
