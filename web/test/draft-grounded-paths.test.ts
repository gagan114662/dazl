// Lane DRAFTS: the grounding rules on the real writers. The AI rewrite, the reply follow-ups and the sequence steps each run
// with an injected fake model (no network, nothing billed), and what they keep must cite the lead's checked evidence and the
// seller's own offer; anything else is discarded and the template (written from the same stored words) stays. Uses only
// entry points that existed before the rules, so the same file shows the old behaviour when run on the previous source.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { saveSettings, createDraft } from '../lib/outreach/service.ts'
import { polishDraft, llmFollowupText } from '../lib/outreach/draft-llm.ts'
import { followupText } from '../lib/outreach/followups.ts'
import { createSequence, draftSequenceSteps } from '../lib/outreach/sequences.ts'
import { saveMemory } from '../lib/memory.ts'
import type { Provider } from '../lib/llm/provider.ts'

const master = randomBytes(32)
const OFFER = 'refrigerated van leasing for food producers'
const QUOTE = 'Harbour Bakehouse opened a second production kitchen in Leeds and is adding 12 wholesale routes'
const SOURCE = 'https://harbour-bakehouse.example/news/second-kitchen'
const SUMMARY = 'expanding production capacity'
const BOOK = 'https://calendar.example/coldline'

function setup(booking: string | null = null) {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  saveKey(db, 'A', 'anthropic', 'sk-ant-test-AAAA', master)
  saveSettings(db, 'A', { sender_name: 'Rae', postal_address: '4 Dock Road, Hull, United Kingdom', booking_url: booking })
  saveMemory(db, 'A', { positioning: OFFER })
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status) VALUES ('j1', 'A', 'b', 'i', 'l', 'running')").run()
  const ins = db.prepare('INSERT INTO leads (id, scan_job_id, name, company, contact, signal, source_url, evidence_excerpt, confidence, human_confirmed_at, human_confirmed_from) VALUES (?, \'j1\', ?, \'Harbour Bakehouse\', ?, ?, ?, ?, ?, ?, ?)')
  // checked: dazl found the quote on the page. confirmed: the person vouched for the lead, the quote was never checked.
  ins.run('checked', 'Dana Okafor', 'dana@harbour-bakehouse.example', SUMMARY, SOURCE, QUOTE, 80, 1800000000, 'test_review')
  ins.run('confirmed', 'Dana Okafor', 'dana.o@harbour-bakehouse.example', SUMMARY, SOURCE, QUOTE, null, 1800000000, 'test_review')
  ins.run('noname', '', 'dana.k@harbour-bakehouse.example', SUMMARY, SOURCE, QUOTE, 80, 1800000000, 'test_review')
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = 'j1'").run()
  return db
}
const model = (text: string, seen: { calls: number; prompt?: string } = { calls: 0 }) => ({ seen, providers: { anthropic: {
  research: async () => ({ text: '', citedUrls: [] }),
  complete: async (_k: string, prompt: string) => { seen.calls++; seen.prompt = prompt; return text },
  completeDetailed: async (_k: string, prompt: string) => { seen.calls++; seen.prompt = prompt; return { text, model: 'm', request_id: 'r', usage: { input_tokens: 10, output_tokens: 10 } } },
} } as unknown as Record<string, Provider> })
const words = (db: Database.Database, id: string) => db.prepare('SELECT subject, body FROM outreach_messages WHERE id = ?').get(id) as { subject: string; body: string }
const outcomes = (db: Database.Database) => (db.prepare('SELECT outcome FROM outreach_llm_usage ORDER BY id').all() as { outcome: string }[]).map(r => r.outcome)

const GOOD = 'Subject: Your second kitchen\n\nHi Dana,\n\nI read on a public page that Harbour Bakehouse opened a second production kitchen in Leeds and is adding 12 wholesale routes.\n\nAt Coldline Fleet we lease refrigerated vans to food producers, which is why I am writing.\n\nWould a short call be useful?\n\nThanks,'

test('the first draft cites the checked quote and the seller offer, with no link and no scan wording', () => {
  const db = setup()
  const d = words(db, createDraft(db, 'A', 'checked', 'Coldline Fleet'))
  assert.match(d.body, /second production kitchen in Leeds/)
  assert.match(d.body, /refrigerated van leasing for food producers/)
  assert.doesNotMatch(d.body, /https?:|expanding production capacity/)
})

test('an AI rewrite is kept only when it cites the checked quote and the seller offer', async () => {
  const db = setup()
  const id = createDraft(db, 'A', 'checked', 'Coldline Fleet')
  const m = model(GOOD)
  assert.equal((await polishDraft(db, 'A', id, 'Coldline Fleet', { master, providers: m.providers })).rewritten, true)
  assert.match(words(db, id).body, /I read on a public page/)
  assert.match(m.seen.prompt!, /second production kitchen/, 'the model is shown the checked quote')
  assert.doesNotMatch(m.seen.prompt!.replace(QUOTE, '').replace(OFFER, ''), /posting|hire|funding|raise|round/i, 'the instructions carry no example signal of their own')
})

const REJECTED: [string, string][] = [
  ['an unfilled name slot', GOOD.replace('Hi Dana,', 'Hi [Name],')],
  ['a templated company slot in the subject', GOOD.replace('Subject: Your second kitchen', 'Subject: An idea for {{company}}')],
  ['a generic opener that cites nothing found', 'Subject: Quick idea\n\nHi Dana,\n\nI came across Harbour Bakehouse recently and was impressed by your growth.\n\nAt Coldline Fleet we lease refrigerated vans to food producers.\n\nWould a short call be useful?\n\nThanks,'],
  ['no word of what the seller offers', 'Subject: Your second kitchen\n\nHi Dana,\n\nI read that Harbour Bakehouse opened a second production kitchen in Leeds.\n\nI would love to explore how we might work together.\n\nWould a short call be useful?\n\nThanks,'],
  ['an invented figure', GOOD.replace('which is why I am writing', 'and customers typically cut delivery costs by 30%')],
  ['a different count than the page states', GOOD.replace('12 wholesale routes', '20 wholesale routes')],
  ['a link of its own', GOOD.replace('Would a short call be useful?', 'See https://coldline.example/case-studies for more.')],
]
for (const [what, text] of REJECTED) {
  test(`an AI rewrite with ${what} is discarded and the template stays`, async () => {
    const db = setup()
    const id = createDraft(db, 'A', 'checked', 'Coldline Fleet')
    const before = words(db, id)
    const r = await polishDraft(db, 'A', id, 'Coldline Fleet', { master, providers: model(text).providers })
    assert.equal(r.rewritten, false)
    assert.equal((r as { reason: string }).reason, 'ungrounded')
    assert.deepEqual(words(db, id), before)
    assert.deepEqual(outcomes(db), ['ungrounded'], 'the paid attempt is still on record, under its own outcome')
  })
}

test('a lead with no checked quote is not rewritten at all: no model call, so nothing can be made up about it', async () => {
  const db = setup()
  const id = createDraft(db, 'A', 'confirmed', 'Coldline Fleet')
  const before = words(db, id)
  assert.doesNotMatch(before.body, /kitchen|Leeds|expanding/, 'the template states nothing about the lead either')
  assert.match(before.body, /refrigerated van leasing/)
  const m = model(GOOD)
  assert.deepEqual(await polishDraft(db, 'A', id, 'Coldline Fleet', { master, providers: m.providers }), { rewritten: false, reason: 'no_evidence' })
  assert.equal(m.seen.calls, 0)
  assert.deepEqual(words(db, id), before)
})

test('a lead with no named person: the template greets plainly and a rewrite that leaves a name slot is discarded', async () => {
  const db = setup()
  const id = createDraft(db, 'A', 'noname', 'Coldline Fleet', { manual: true })
  assert.match(words(db, id).body, /^Hi there,/)
  const m = model(GOOD.replace('Hi Dana,', 'Hi <first name>,'))
  assert.equal((await polishDraft(db, 'A', id, 'Coldline Fleet', { master, providers: m.providers })).rewritten, false)
  assert.match(m.seen.prompt!, /If the contact name is empty, greet with "Hi there,"/)
  assert.match(words(db, id).body, /^Hi there,/)
})

// ---- follow-ups ----
const LEAD = { company: 'Harbour Bakehouse', name: 'Dana Okafor', signal: SUMMARY, source_url: SOURCE, evidence_excerpt: QUOTE, confidence: 80, human_confirmed_at: null, review_reason: null }
const NUDGE = `Hi Dana,\n\nFollowing up on my note about the second production kitchen Harbour Bakehouse opened in Leeds. We lease refrigerated vans to food producers.\n\nWould a short call make sense? ${BOOK}\n\nThanks,`

test('the follow-up templates cite the checked quote and the offer, and paste neither the scan summary nor the source link', () => {
  for (const step of [0, 1]) {
    const t = (followupText as (...a: unknown[]) => string)(step, LEAD, 'Coldline Fleet', BOOK, OFFER)
    assert.match(t, /^Hi Dana,/)
    assert.match(t, /second production kitchen in Leeds/)
    assert.match(t, /refrigerated van leasing for food producers/)
    assert.ok(t.includes(BOOK))
    assert.ok(!t.includes(SOURCE) && !t.includes(SUMMARY), 'no source link, no scan summary line')
  }
  // no checked quote: nothing is said about the lead
  const bare = (followupText as (...a: unknown[]) => string)(0, { ...LEAD, confidence: null, human_confirmed_at: 1800000000 }, 'Coldline Fleet', null, OFFER)
  assert.doesNotMatch(bare, /kitchen|Leeds|expanding/)
})

test('a model-written reply follow-up is used only when grounded; otherwise the caller falls back to the template', async () => {
  const db = setup()
  const lead = { ...LEAD, lead_id: 'checked' }
  const ask = (text: string) => llmFollowupText(db, 'A', 0, lead, 'Coldline Fleet', BOOK, { master, providers: model(text).providers })
  assert.equal(await ask(NUDGE), NUDGE)
  assert.equal(await ask(NUDGE.replace('Hi Dana,', 'Hi {{first_name}},')), null, 'unfilled slot')
  assert.equal(await ask(`Hi Dana,\n\nJust floating this back to the top of your inbox. We lease refrigerated vans to food producers.\n\n${BOOK}\n\nThanks,`), null, 'cites nothing found about the lead')
  assert.equal(await ask(`Hi Dana,\n\nFollowing up on the second production kitchen Harbour Bakehouse opened in Leeds. Happy to help however we can.\n\n${BOOK}\n\nThanks,`), null, 'does not say what the seller offers')
  assert.equal(await ask(NUDGE.replace('Would a short call', 'We helped 40 bakeries last year. Would a short call')), null, 'invented figure')
  assert.equal(await ask(NUDGE.replace('Thanks,', 'More at https://coldline.example/proof\n\nThanks,')), null, 'a link other than the booking link')
  const m = model(NUDGE)
  await llmFollowupText(db, 'A', 1, lead, 'Coldline Fleet', BOOK, { master, providers: m.providers })
  assert.match(m.seen.prompt!, /second production kitchen/, 'the follow-up model is shown the checked quote')
  assert.ok(!m.seen.prompt!.includes(SOURCE), 'and not handed the source link to paste')
})

test('sequence steps 2 and 3: the stored templates are grounded, and a model-written step replaces one only when grounded', async () => {
  const db = setup(BOOK)
  const seq = createSequence(db, 'A', createDraft(db, 'A', 'checked', 'Coldline Fleet'), { businessName: 'Coldline Fleet' })
  const bodies = () => (db.prepare('SELECT body FROM sequence_steps WHERE sequence_id = ? AND step > 1 ORDER BY step').all(seq) as { body: string }[]).map(r => r.body)
  const templates = bodies()
  assert.equal(templates.length, 2)
  for (const t of templates) {
    assert.match(t, /second production kitchen in Leeds/)
    assert.match(t, /refrigerated van leasing for food producers/)
    assert.ok(t.includes(BOOK) && !t.includes(SOURCE) && !t.includes(SUMMARY))
    assert.doesNotMatch(t, /examples/, 'nothing is promised that the seller never wrote down')
  }
  assert.match(templates[1], /won't follow up again/)
  const reply = (text: string) => (async () => new Response(JSON.stringify({ content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200 })) as unknown as typeof fetch
  await draftSequenceSteps(db, 'A', seq, 'Coldline Fleet', { fetchImpl: reply(`Hi [First Name],\n\nChecking in about growth at your company - we doubled results for 50 firms.\n\n${BOOK}\n\nThanks,`), master })
  assert.deepEqual(bodies(), templates, 'ungrounded model steps are not stored')
  await draftSequenceSteps(db, 'A', seq, 'Coldline Fleet', { fetchImpl: reply(NUDGE), master })
  assert.deepEqual(bodies(), [NUDGE, NUDGE], 'a grounded model step is')
})
