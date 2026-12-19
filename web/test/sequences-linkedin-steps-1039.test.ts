// #1039: manual LinkedIn steps in a sequence. A step is something the person does themselves on LinkedIn; dazl drafts the
// words from the email they already reviewed, shows the stored profile link, records what the person says they did and
// waits. dazl sends nothing and makes no request to LinkedIn. Invented data (example.* names).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { migrateAutopilot } from '../lib/outreach/autopilot.ts'
import { migrateLedger } from '../lib/outreach/ledger.ts'
import { migrateReplies } from '../lib/outreach/replies.ts'
import { migrateSequences, createSequence } from '../lib/outreach/sequences.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { suppress } from '../lib/outreach/service.ts'
import { LINKEDIN_MESSAGE_GAP_S, LINKEDIN_NOTE_MAX, addLinkedinStep, createLinkedinSteps, linkedinStepText, linkedinSteps, linkedinStepsPage, linkedinTouchCount, markLinkedinStep, recordLinkedinReply, removeLinkedinStep } from '../lib/outreach/linkedin-steps.ts'

const NOW = 1800000000, DAY = 86400
const BODY = 'Hi Jane,\n\nI saw your job posting for roofers.\n\nAt Northwind, we offer crew scheduling.\n\nOpen to a quick chat?\n\nThanks,\nPat'
const PROFILE = 'https://www.linkedin.com/in/jane-doe-example/'

function setup() {
  const raw = new Database(':memory:')
  migrateScan(raw); migrateOutreach(raw); migrateConnectors(raw); migrateAutopilot(raw); migrateLedger(raw); migrateReplies(raw); migrateSequences(raw)
  return { raw, db: sqliteDb(raw) }
}
function add(raw: Database.Database, tenant = 'A', o: { profile?: boolean; body?: string } = {}) {
  const job = createJob(raw, tenant, { business_name: 'Northwind', industry: 'x', location: 'y' })
  raw.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex'), email = `jane-${lead.slice(0, 6)}@acme.example`
  raw.prepare("INSERT INTO leads (id,scan_job_id,company,name,contact,signal,source_url,evidence_excerpt,confidence,source_kind) VALUES (?,?,?,?,?,?,?,?,?,'discover')").run(lead, job, 'Acme', 'Jane Doe', email, 'Hiring roofers', 'https://acme.example/jobs', 'Hiring roofers', 90)
  raw.prepare("UPDATE leads SET human_confirmed_at=1800000000, human_confirmed_from='test_review' WHERE id = ?").run(lead)
  const row = raw.prepare("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, source_url, source_date, retrieved_at) VALUES (?, ?, ?, 'discover', ?, ?, NULL, 'https://acme.example/team', '2026-11-01', ?)")
  row.run(randomBytes(8).toString('hex'), lead, tenant, 'person', 'Jane Doe, Head of Operations', NOW)
  if (o.profile !== false) row.run(randomBytes(8).toString('hex'), lead, tenant, 'linkedin', PROFILE, NOW)
  raw.prepare("INSERT INTO outreach_messages (id,tenant_id,lead_id,to_email,subject,body) VALUES (?,?,?,?,'Quick question for Acme',?)").run(mid, tenant, lead, email, o.body ?? BODY)
  const seq = createSequence(raw, tenant, mid)
  return { job, lead, mid, seq, email }
}
const emailSide = (raw: Database.Database) => JSON.stringify([raw.prepare('SELECT * FROM sequences ORDER BY id').all(), raw.prepare('SELECT * FROM sequence_steps ORDER BY sequence_id, step').all(), raw.prepare('SELECT id, status, subject, body, sent_at FROM outreach_messages ORDER BY id').all()])
const sent = (raw: Database.Database, mid: string, at: number) => raw.prepare("UPDATE outreach_messages SET status = 'sent', sent_at = ? WHERE id = ?").run(at, mid)

test('#1039 a new sequence gets a connect step and a message step, worded from the reviewed email, with the stored profile only', async () => {
  const { raw, db } = setup(), s = add(raw)
  assert.equal(await createLinkedinSteps(db, 'A', s.seq, undefined, NOW), 2)
  assert.equal(await createLinkedinSteps(db, 'A', s.seq, undefined, NOW), 0, 'creating again adds nothing')
  const steps = await linkedinSteps(db, 'A', NOW)
  assert.deepEqual(steps.map(x => x.kind).sort(), ['connect', 'message'])
  const connect = steps.find(x => x.kind === 'connect')!, message = steps.find(x => x.kind === 'message')!
  assert.equal(connect.body, 'Hi Jane, I saw your job posting for roofers. I would be glad to connect.')
  assert.ok(connect.body.length <= LINKEDIN_NOTE_MAX)
  assert.match(message.body, /^Hi Jane,\n\nI also sent you a short email\. I saw your job posting for roofers\.\n\n/)
  assert.equal(connect.profile_url, PROFILE)
  assert.equal(connect.person_name, 'Jane Doe')
  assert.equal(connect.company, 'Acme')
  // no stored profile: the step still exists, and no link is made up from the name or the company
  const t = add(raw, 'A', { profile: false })
  await createLinkedinSteps(db, 'A', t.seq, undefined, NOW)
  assert.deepEqual((await linkedinSteps(db, 'A', NOW)).filter(x => x.sequence_id === t.seq).map(x => x.profile_url), [null, null])
})

test('#1039 the note never cuts a sentence and never carries a link or an unreviewed claim', () => {
  const long = `Hi Jane,\n\nI saw that ${'the company opened a new regional office and '.repeat(6)}is hiring.\n\nAt Northwind, we offer x.\n\nOpen to a quick chat?\n\nThanks,`
  assert.equal(linkedinStepText('connect', 'Jane Doe', long), 'Hi Jane, I would be glad to connect.')
  assert.equal(linkedinStepText('connect', 'Jane Doe', 'Hi Jane,\n\nSee https://acme.example/jobs for details.\n\nOffer.\n\nThanks,'), 'Hi Jane, I would be glad to connect.')
  assert.equal(linkedinStepText('connect', null, 'One paragraph only.'), 'Hi there, I would be glad to connect.')
  assert.doesNotMatch(linkedinStepText('message', 'Jane Doe', 'One paragraph only.'), /One paragraph/)
})

test('#1039 the connect step is due at once; the message step waits for the connect step and for a day after email 1', async () => {
  const { raw, db } = setup(), s = add(raw)
  await createLinkedinSteps(db, 'A', s.seq, undefined, NOW)
  const due = async (now: number) => (await linkedinSteps(db, 'A', now)).filter(x => x.due).map(x => x.kind)
  assert.deepEqual(await due(NOW), ['connect'])
  sent(raw, s.mid, NOW)
  assert.deepEqual(await due(NOW + LINKEDIN_MESSAGE_GAP_S + 1), ['connect'], 'the message step keeps its place after the connect step')
  const connect = (await linkedinSteps(db, 'A', NOW)).find(x => x.kind === 'connect')!
  assert.equal(await markLinkedinStep(db, 'A', connect.id, 'done', NOW + 60), true)
  assert.deepEqual(await due(NOW + LINKEDIN_MESSAGE_GAP_S - 1), [], 'not before a day after email 1')
  assert.ok((await linkedinSteps(db, 'A', NOW + 100)).find(x => x.kind === 'message')!.waiting)
  assert.deepEqual(await due(NOW + LINKEDIN_MESSAGE_GAP_S), ['message'])
})

test('#1039 marking done records a dated touch and leaves every email step as it was; skipping records no touch', async () => {
  const { raw, db } = setup(), s = add(raw), t = add(raw)
  await createLinkedinSteps(db, 'A', s.seq, undefined, NOW); await createLinkedinSteps(db, 'A', t.seq, undefined, NOW)
  const before = emailSide(raw)
  const mine = async (seq: string) => (await linkedinSteps(db, 'A', NOW)).filter(x => x.sequence_id === seq)
  const c1 = (await mine(s.seq)).find(x => x.kind === 'connect')!, c2 = (await mine(t.seq)).find(x => x.kind === 'connect')!
  assert.equal(await markLinkedinStep(db, 'A', c1.id, 'done', NOW + 5), true)
  assert.equal(await markLinkedinStep(db, 'A', c1.id, 'done', NOW + 9), false, 'a finished step cannot be marked again')
  assert.equal(await markLinkedinStep(db, 'A', c2.id, 'skipped', NOW + 6), true)
  assert.equal(emailSide(raw), before)
  const all = await linkedinSteps(db, 'A', NOW + 10)
  const done = all.find(x => x.id === c1.id)!, skipped = all.find(x => x.id === c2.id)!
  assert.deepEqual([done.status, done.done_at, done.due], ['done', NOW + 5, false])
  assert.deepEqual([skipped.status, skipped.done_at], ['skipped', null])
  // Outcomes counts the done step for the play that holds its lead, and only that one, for its own workspace
  assert.deepEqual(await linkedinTouchCount(db, 'A', s.job), { count: 1, latest: NOW + 5 })
  assert.deepEqual(await linkedinTouchCount(db, 'A', t.job), { count: 0, latest: null })
  assert.deepEqual(await linkedinTouchCount(db, 'B', s.job), { count: 0, latest: null })
})

test('#1039 another workspace cannot read, mark, remove, add to or stop these steps', async () => {
  const { raw, db } = setup(), s = add(raw)
  await createLinkedinSteps(db, 'A', s.seq, undefined, NOW)
  const connect = (await linkedinSteps(db, 'A', NOW)).find(x => x.kind === 'connect')!
  assert.deepEqual(await linkedinSteps(db, 'B', NOW), [])
  assert.equal(await createLinkedinSteps(db, 'B', s.seq, undefined, NOW), 0)
  assert.equal(await markLinkedinStep(db, 'B', connect.id, 'done', NOW), false)
  assert.equal(await removeLinkedinStep(db, 'B', connect.id), false)
  assert.equal(await addLinkedinStep(db, 'B', s.seq, 'connect', NOW), false)
  assert.equal(await markLinkedinStep(db, 'A', connect.id, 'done', NOW), true)
  assert.equal(await recordLinkedinReply(db, 'B', connect.id, NOW), false)
  assert.equal((raw.prepare('SELECT status FROM sequences WHERE id = ?').get(s.seq) as { status: string }).status, 'draft')
  assert.equal((await linkedinSteps(db, 'A', NOW)).length, 2)
})

test('#1039 a reply recorded by hand stops the sequence, and nothing more comes due', async () => {
  const { raw, db } = setup(), s = add(raw)
  await createLinkedinSteps(db, 'A', s.seq, undefined, NOW)
  const connect = (await linkedinSteps(db, 'A', NOW)).find(x => x.kind === 'connect')!
  assert.equal(await recordLinkedinReply(db, 'A', connect.id, NOW), false, 'only a step that was done can have a reply')
  await markLinkedinStep(db, 'A', connect.id, 'done', NOW)
  sent(raw, s.mid, NOW)
  assert.equal(await recordLinkedinReply(db, 'A', connect.id, NOW + 50), true)
  assert.deepEqual(raw.prepare('SELECT status, stop_reason FROM sequences WHERE id = ?').get(s.seq), { status: 'replied', stop_reason: 'reply' })
  const after = await linkedinSteps(db, 'A', NOW + 5 * DAY)
  assert.deepEqual(after.filter(x => x.due), [])
  assert.equal(after.find(x => x.id === connect.id)!.replied_at, NOW + 50)
  const message = after.find(x => x.kind === 'message')!
  assert.equal(await markLinkedinStep(db, 'A', message.id, 'done', NOW + 5 * DAY), false, 'a stopped sequence takes no more steps')
})

test('#1039 a step that is not done yet can be removed and added back; a done step stays', async () => {
  const { raw, db } = setup(), s = add(raw)
  await createLinkedinSteps(db, 'A', s.seq, undefined, NOW)
  const [connect, message] = ['connect', 'message'].map(async k => (await linkedinSteps(db, 'A', NOW)).find(x => x.kind === k)!)
  assert.equal(await removeLinkedinStep(db, 'A', (await message).id), true)
  assert.deepEqual((await linkedinSteps(db, 'A', NOW)).map(x => x.kind), ['connect'])
  assert.equal(await addLinkedinStep(db, 'A', s.seq, 'message', NOW), true)
  assert.equal(await addLinkedinStep(db, 'A', s.seq, 'message', NOW), false, 'one step of each kind')
  await markLinkedinStep(db, 'A', (await connect).id, 'done', NOW)
  assert.equal(await removeLinkedinStep(db, 'A', (await connect).id), false)
  assert.equal((await linkedinSteps(db, 'A', NOW)).length, 2)
})

test('#1039 nothing here makes a network request', async () => {
  const real = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => { calls++; throw new Error('no network in this feature') }) as typeof fetch
  try {
    const { raw, db } = setup(), s = add(raw)
    await createLinkedinSteps(db, 'A', s.seq, undefined, NOW)
    const connect = (await linkedinSteps(db, 'A', NOW)).find(x => x.kind === 'connect')!
    await markLinkedinStep(db, 'A', connect.id, 'done', NOW)
    await recordLinkedinReply(db, 'A', connect.id, NOW)
  } finally { globalThis.fetch = real }
  assert.equal(calls, 0)
})

test('#1039 the sequences route creates, lists and records LinkedIn steps for the caller\'s workspace only (real handlers)', () => {
  const env = { ...process.env }
  delete (env as Record<string, unknown>).NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs',
    '--test', '--test-reporter=tap', './test/helpers/sequences-linkedin-steps-route-runtime.mts',
  ], { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120000 })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /# pass 1/)
})

// Review of PR #2380: what stops the emails must also stop the LinkedIn steps, whatever state the sequence is in.
const inbound = (raw: Database.Database, lead: string, classification: string, at: number) =>
  raw.prepare("INSERT INTO inbound_messages (gmail_id, tenant_id, thread_id, lead_id, from_email, excerpt, classification, received_at) VALUES (?, 'A', 'th1', ?, 'jane@acme.example', 'Thanks', ?, ?)").run(randomBytes(6).toString('hex'), lead, classification, at)
const dueNow = async (db: ReturnType<typeof sqliteDb>, now: number) => (await linkedinSteps(db, 'A', now)).filter(x => x.due).map(x => x.kind)

test('#1039 a sequence never approved: email 1 sent by hand, the lead replies by email, and no LinkedIn step comes due', async () => {
  const { raw, db } = setup(), s = add(raw)
  await createLinkedinSteps(db, 'A', s.seq, undefined, NOW)
  const connect = (await linkedinSteps(db, 'A', NOW)).find(x => x.kind === 'connect')!
  await markLinkedinStep(db, 'A', connect.id, 'done', NOW)
  sent(raw, s.mid, NOW)
  inbound(raw, s.lead, 'auto', NOW + 10)
  assert.deepEqual(await dueNow(db, NOW + 2 * DAY), ['message'], 'an automatic reply is not a reply from the person')
  inbound(raw, s.lead, 'positive', NOW + 20)
  assert.equal((raw.prepare('SELECT status FROM sequences WHERE id = ?').get(s.seq) as { status: string }).status, 'draft', 'the sequence itself was never approved, so nothing stopped it')
  assert.deepEqual(await dueNow(db, NOW + 2 * DAY), [])
  const message = (await linkedinSteps(db, 'A', NOW + 2 * DAY)).find(x => x.kind === 'message')!
  assert.deepEqual([message.live, message.closed], [false, 'They replied by email.'])
  assert.equal(await markLinkedinStep(db, 'A', message.id, 'done', NOW + 2 * DAY), false)
})

test('#1039 all emails sent: a later email reply or an opt-out closes the LinkedIn steps still waiting', async () => {
  for (const how of ['reply', 'unsubscribe'] as const) {
    const { raw, db } = setup(), s = add(raw)
    await createLinkedinSteps(db, 'A', s.seq, undefined, NOW)
    sent(raw, s.mid, NOW)
    raw.prepare("UPDATE sequences SET status = 'done' WHERE id = ?").run(s.seq)
    assert.deepEqual(await dueNow(db, NOW + 9 * DAY), ['connect'], 'still open after the last email')
    if (how === 'reply') inbound(raw, s.lead, 'negative', NOW + 9 * DAY); else suppress(raw, 'A', s.email, 'unsubscribe')
    assert.deepEqual(await dueNow(db, NOW + 10 * DAY), [], how)
    const connect = (await linkedinSteps(db, 'A', NOW + 10 * DAY)).find(x => x.kind === 'connect')!
    assert.equal(connect.closed, how === 'reply' ? 'They replied by email.' : 'Email to this address has stopped (an opt-out, your do-not-contact list or a bounce).')
    assert.equal(await markLinkedinStep(db, 'A', connect.id, 'done', NOW + 10 * DAY), false, how)
  }
})

test('#1039 a LinkedIn reply after every email was sent: nothing more comes due for that lead', async () => {
  const { raw, db } = setup(), s = add(raw)
  await createLinkedinSteps(db, 'A', s.seq, undefined, NOW)
  const connect = (await linkedinSteps(db, 'A', NOW)).find(x => x.kind === 'connect')!
  await markLinkedinStep(db, 'A', connect.id, 'done', NOW)
  sent(raw, s.mid, NOW)
  raw.prepare("UPDATE sequences SET status = 'done' WHERE id = ?").run(s.seq)
  assert.deepEqual(await dueNow(db, NOW + 9 * DAY), ['message'])
  assert.equal(await recordLinkedinReply(db, 'A', connect.id, NOW + 9 * DAY), true)
  assert.deepEqual(await dueNow(db, NOW + 10 * DAY), [])
  const message = (await linkedinSteps(db, 'A', NOW + 10 * DAY)).find(x => x.kind === 'message')!
  assert.equal(message.closed, 'They replied on LinkedIn.')
  assert.equal(await markLinkedinStep(db, 'A', message.id, 'done', NOW + 10 * DAY), false)
  assert.equal(await addLinkedinStep(db, 'A', s.seq, 'message', NOW + 10 * DAY), false)
})

test('#1039 a list that is cut says so, and never keeps a message step without its connect step', async () => {
  const { raw, db } = setup(), s = add(raw)
  await createLinkedinSteps(db, 'A', s.seq, undefined, NOW)
  assert.deepEqual([(await linkedinStepsPage(db, 'A', NOW)).cut, (await linkedinStepsPage(db, 'A', NOW)).steps.length], [false, 2])
  const page = await linkedinStepsPage(db, 'A', NOW, 1)
  assert.deepEqual([page.cut, page.steps.map(x => x.kind)], [true, ['connect']])
})
