// #2668 (split from #2606): a draft to a shared inbox never greets a person by name. The first-touch template already says "Hi there,"
// at any address not shaped like the person's name (shared-inbox-draft-2606.test.ts); this is the Outreach page's AI rewrite of such a
// draft. The lead is the #2606 staging dental shape (a co-owner named on the team page, the clinic's info@ inbox) with the clinic, the
// person and the addresses replaced, stored as a lead the person drafts to by hand.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { migrateKeys, saveKey } from '../lib/llm/key-store.ts'
import type { Provider } from '../lib/llm/provider.ts'
import { migrateMemory, saveMemory } from '../lib/memory.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { polishDraft } from '../lib/outreach/draft-llm.ts'
import { createSequence } from '../lib/outreach/sequences.ts'
import { createDraft, saveSettings } from '../lib/outreach/service.ts'

const master = randomBytes(32)
const tenant = 'shared-inbox-polish-workspace'
const domain = 'maplegrovedental.example'
const said = 'Dr. Amira Haddad is a general dentist and co-owner of Maple Grove Dental.'

function draftTo(t: TestContext, contact: string, name = 'Dr. Amira Haddad') {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db); migrateKeys(db); migrateMemory(db)
  saveKey(db, tenant, 'anthropic', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', master)
  saveSettings(db, tenant, { sender_name: 'Harbourline Supply', postal_address: '1 King St W, Toronto ON, Canada', booking_url: null })
  saveMemory(db, tenant, { positioning: 'same-day dental supply delivery for clinics' })
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status) VALUES ('j1', ?, 'Harbourline Supply', 'Dental supply', 'Cedarford, Ontario', 'running')").run(tenant)
  db.prepare("INSERT INTO leads (id, scan_job_id, name, company, company_domain, contact, signal, source_url, evidence_excerpt, confidence, human_confirmed_at, human_confirmed_from) VALUES ('l1', 'j1', ?, 'Maple Grove Dental', ?, ?, ?, ?, ?, 80, 1800000000, 'test_review')")
    .run(name, domain, contact, said, `https://www.${domain}/team`, said)
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = 'j1'").run()
  return { db, id: createDraft(db, tenant, 'l1', 'Harbourline Supply', { manual: true }) }
}
// What the model is sent, and the rewrite it returns.
function model(answer: string) {
  const prompts: string[] = []
  const providers: Record<string, Provider> = { anthropic: { research: async () => ({ text: '', citedUrls: [] }), complete: async (_key, prompt) => { prompts.push(prompt); return answer } } }
  return { prompts, providers }
}
const body = (db: Database.Database, id: string) => (db.prepare('SELECT body FROM outreach_messages WHERE id = ?').get(id) as { body: string }).body
const named = 'Subject: Dental supplies for Maple Grove\n\nHi Amira,\n\nWe deliver dental supplies to clinics the same day. Would a short call this week make sense?\n\nThanks,'
const namedAfter = 'Subject: Dental supplies for Maple Grove\n\nHi there, Amira,\n\nWe deliver dental supplies to clinics the same day. Would a short call this week make sense?\n\nThanks,'
const nobody = 'Subject: Dental supplies for Maple Grove\n\nHi there,\n\nWe deliver dental supplies to clinics the same day. Would a short call this week make sense?\n\nThanks,'

test('#2668 the AI rewrite of a draft to the clinic\'s info@ inbox is not given the person\'s name and never greets them', async t => {
  const { db, id } = draftTo(t, `info@${domain}`)
  assert.match(body(db, id), /^Hi there,\n/, 'the template draft greets no one')
  const greets = model(named)
  assert.deepEqual(await polishDraft(db, tenant, id, 'Harbourline Supply', { master, providers: greets.providers as never }), { rewritten: false, reason: 'unusable' })
  assert.match(greets.prompts[0], /\nname: null\n/)
  assert.match(greets.prompts[0], /Write the greeting line as exactly "Hi there,", alone on its line/)
  assert.match(body(db, id), /^Hi there,\n/, 'a rewrite that greets the person by name is refused and the template stays')
  assert.deepEqual(await polishDraft(db, tenant, id, 'Harbourline Supply', { master, providers: model(namedAfter).providers as never }), { rewritten: false, reason: 'unusable' }, 'so is one that names them after "Hi there,"')
  const plain = model(nobody)
  assert.deepEqual(await polishDraft(db, tenant, id, 'Harbourline Supply', { master, providers: plain.providers as never }), { rewritten: true, vendor: 'anthropic' })
  assert.equal(body(db, id), nobody.split('\n\n').slice(1).join('\n\n'))
})

test('#2668 the AI rewrite of a draft to the person\'s own address still greets them by name', async t => {
  const { db, id } = draftTo(t, `amira.haddad@${domain}`)
  assert.match(body(db, id), /^Hi Amira,\n/)
  const greets = model(named)
  assert.deepEqual(await polishDraft(db, tenant, id, 'Harbourline Supply', { master, providers: greets.providers as never }), { rewritten: true, vendor: 'anthropic' })
  assert.match(greets.prompts[0], /\nname: "Dr\. Amira Haddad"\n/)
  assert.match(body(db, id), /^Hi Amira,\n/)
})

test('#2668 a lead with no named person, whose evidence quote names one, gets no greeting by that name either', async t => {
  const { db, id } = draftTo(t, `info@${domain}`, '')
  const greets = model(named)
  assert.deepEqual(await polishDraft(db, tenant, id, 'Harbourline Supply', { master, providers: greets.providers as never }), { rewritten: false, reason: 'unusable' })
  assert.match(greets.prompts[0], /Write the greeting line as exactly "Hi there,"/)
  assert.match(body(db, id), /^Hi there,\n/)
})

for (const [address, greeting] of [['info', 'Hi there,'], ['jordan', 'Hi there,'], ['amira.haddad', 'Hi Amira,']]) {
  test(`#2668 all three sequence drafts greet the actual recipient at ${address}@`, t => {
    const { db, id } = draftTo(t, `${address}@${domain}`)
    const sequenceId = createSequence(db, tenant, id)
    const steps = db.prepare('SELECT body FROM sequence_steps WHERE sequence_id = ? ORDER BY step').all(sequenceId) as { body: string }[]
    assert.deepEqual(steps.map(step => step.body.split('\n')[0]), Array(3).fill(greeting))
  })
}
