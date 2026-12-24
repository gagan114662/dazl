import { classifyReply as classify2565 } from '../lib/outreach/replies.ts'
// #368: what a reply says, and what dazl does with it (lib/outreach/reply-text.ts, lib/outreach/replies.ts).
// Synthetic messages only; Gmail is a stub (no network, no model). Safe MIME and HTML extraction of the NEW text,
// conservative localized opt-out and "not interested" wording, and uncertain replies blocked for review. Quoted history
// never counts, an opt-out stops the thread and suppresses the address for the future, and nothing ambiguous ever
// grants consent. Two tenants: one tenant's replies never touch the other's suppressions, consent or threads.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { completeOAuth, startOAuth, GMAIL_READ_SCOPE } from '../lib/gmail/oauth.ts'
import { saveSettings, isSuppressed } from '../lib/outreach/service.ts'
import { ATTESTATIONS, CONSENT_VERSION, enable, migrateAutopilot } from '../lib/outreach/autopilot.ts'
import { grantConsent, hasConsent, migrateLedger } from '../lib/outreach/ledger.ts'
import { acceptReadConsent, classifyMessage, classifyReply, migrateReplies, syncReplies } from '../lib/outreach/replies.ts'
import { htmlToText, messageText, newText, type GPart } from '../lib/outreach/reply-text.ts'

const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url')
const part = (mimeType: string, body: string, extra: Partial<GPart> = {}): GPart => ({ mimeType, body: { data: b64(body) }, ...extra })
const multi = (mimeType: string, parts: GPart[]): GPart => ({ mimeType, parts })
const classify = (p: GPart, h = {}) => classifyMessage(messageText(p), h)

test('HTML-only replies: the new text is read; quoted history, scripts and styles never count', () => {
  const unsub = part('text/html', '<html><head><style>.x{}</style></head><body><div dir="ltr">Please <b>unsubscribe</b> me.</div><br><div class="gmail_quote"><div class="gmail_attr">On Mon, Pat wrote:</div><blockquote>Sounds good, tell me more</blockquote></div></body></html>')
  assert.deepEqual(messageText(unsub), { text: 'Please unsubscribe me.', status: 'ok', source: 'html' })
  assert.equal(classify(unsub), 'opt_out')
  // a quoted earlier "interested" (Outlook, Yahoo, Thunderbird, plain blockquote) is not this reply's answer
  for (const q of ['<div id="divRplyFwdMsg">From: Pat</div><p>I am interested, call me</p>', '<div class="yahoo_quoted">Sounds good</div>', '<div class="moz-cite-prefix">On Mon Pat wrote:</div><blockquote>let\'s talk</blockquote>', '<blockquote type="cite">yes please</blockquote>'])
    assert.equal(classify(part('text/html', `<p>Who is this?</p>${q}`)), 'other', q)
  assert.equal(classify(part('text/html', '<p>Thanks</p><script>document.write("interested")</script><style>p:after{content:"call me"}</style>')), 'other')
  assert.equal(htmlToText('<p>Not&nbsp;interested &amp; please&#32;stop emailing me</p>'), 'Not interested & please stop emailing me')
})

test('nested multipart: plain text inside alternative inside mixed; attachments and forwarded messages are skipped', () => {
  const msg = multi('multipart/mixed', [
    multi('multipart/related', [multi('multipart/alternative', [part('text/plain', 'Please take me off your list.\n\nOn Tue, Pat <me@acme.example> wrote:\n> Interested?'), part('text/html', '<p>Please take me off your list.</p>')])]),
    part('text/plain', 'Yes please, call me', { filename: 'notes.txt' }),
    { mimeType: 'message/rfc822', parts: [part('text/plain', 'Sounds good, let\'s talk')] },
    part('application/pdf', '%PDF', { filename: 'deck.pdf', body: { attachmentId: 'a1' } }),
  ])
  assert.deepEqual(messageText(msg), { text: 'Please take me off your list.', status: 'ok', source: 'plain', alt: 'Please take me off your list.' })
  assert.equal(classify(msg), 'opt_out')
  // an empty plain part falls back to the HTML one
  assert.equal(classify(multi('multipart/alternative', [part('text/plain', ''), part('text/html', '<p>No thanks</p>')])), 'negative')
  // only attachments: nothing readable is not "harmless", it is for review
  assert.equal(classify(multi('multipart/mixed', [part('text/plain', 'yes please', { filename: 'a.txt' })])), 'uncertain')
  // a charset other than UTF-8
  assert.equal(classify(multi('multipart/alternative', [{ mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="iso-8859-1"' }], body: { data: b64(Buffer.from('Désinscrivez-moi, merci', 'latin1')) } }])), 'opt_out')
})

test('REVIEW an attachment is never the reply, also when it is the message\'s root part (filename, Content-Disposition, attachmentId)', () => {
  for (const text of ['Sounds good, interested', 'Please unsubscribe me']) {
    for (const extra of [{ filename: 'reply.txt' }, { headers: [{ name: 'Content-Disposition', value: 'attachment' }] }, { headers: [{ name: 'Content-Disposition', value: 'attachment; filename="r.txt"' }], filename: 'r.txt' }, { body: { data: b64(text), attachmentId: 'att-1' } }]) {
      const root = part('text/plain', text, extra)
      assert.equal(messageText(root).status, 'empty', JSON.stringify(extra))
      assert.equal(classify(root), 'uncertain', `${text} ${JSON.stringify(extra)}`)
    }
  }
  // the reviewer's exact negative
  const exact = { mimeType: 'text/plain', filename: 'reply.txt', headers: [{ name: 'Content-Disposition', value: 'attachment' }], body: { data: b64('Sounds good, interested') } }
  assert.equal(classify(exact), 'uncertain')
  // an inline (not attachment) disposition is still the reply
  assert.equal(classify(part('text/plain', 'Sounds good, tell me more', { headers: [{ name: 'Content-Disposition', value: 'inline' }] })), 'positive')
})

test('REVIEW plain and HTML alternatives that disagree never grant consent: an opt-out in either is honoured, anything else is held for review', () => {
  const alt = (plain: string, html: string) => multi('multipart/alternative', [part('text/plain', plain), part('text/html', html)])
  assert.equal(classify(alt('Sounds good, tell me more', '<p>Please unsubscribe me</p>')), 'opt_out')
  assert.equal(classify(alt('Please unsubscribe me', '<p>Sounds good, tell me more</p>')), 'opt_out')
  assert.equal(classify(alt('Sounds good, tell me more', '<p>Not interested</p>')), 'uncertain')
  assert.equal(classify(alt('Sounds good, tell me more', '<p>Who is this?</p>')), 'uncertain')
  assert.equal(classify(multi('multipart/alternative', [part('text/plain', 'Sounds good, tell me more'), { mimeType: 'text/html', body: { data: '%%%broken%%%' } }])), 'uncertain', 'an undecodable alternative')
  // the usual case: both bodies say the same thing
  assert.equal(classify(alt('Sounds good, tell me more', '<p>Sounds good, <b>tell me more</b></p>')), 'positive')
  assert.equal(classify(alt('Kein Interesse', '<div>Kein Interesse</div>')), 'negative')
  // the HTML's quoted history does not count as a disagreement
  assert.equal(classify(alt('Sounds good, tell me more\n\nOn Mon, Pat wrote:\n> Unsubscribe?', '<p>Sounds good, tell me more</p><blockquote>Unsubscribe?</blockquote>')), 'positive')
})

test('localized opt-out and negative wording; ambiguous wording and unread scripts are held for review, never positive', () => {
  for (const t of ['Por favor, darme de baja de esta lista', 'No me escriba más, gracias', 'Merci de me désinscrire. Désinscrivez-moi', 'Retirez-moi de votre liste', 'Bitte abmelden. Keine weiteren E-Mails', 'Tragen Sie mich aus', 'Quero descadastrar, não me envie mais', 'Cancellami dalla lista per favore', 'Graag afmelden, geen e-mails meer', 'Please UNSUBSCRIBE'])
    assert.equal(classifyReply(t), 'opt_out', t)
  for (const t of ['No nos interesa, gracias', 'Pas intéressé, merci', 'Kein Interesse.', 'Não tenho interesse', 'Non siamo interessati', 'Geen interesse', 'Not interested, thanks'])
    assert.equal(classifyReply(t), 'negative', t)
  for (const t of ['STOP', 'Stopp', 'Please remove', 'This is spam', 'GDPR request: where did you get my data?', 'How did you get my address?', 'Interested? Stop the sequence for now', 'Не интересно, спасибо', '興味がありません', 'لا شكرا'])
    assert.equal(classifyReply(t), 'uncertain', t)
  // a negation wins over the positive word it contains; positive wording in other languages never grants consent
  assert.equal(classifyReply("I'm not interested"), 'negative')
  assert.equal(classifyReply('Me interesa, llámame'), 'other')
  assert.equal(classifyReply('Sounds good, send me more information'), 'positive')
  // whole words only: "cessation" or "unstoppable" are not opt-outs
  assert.equal(classifyReply('Our cessation program is growing'), 'other')
})

test('quoted earlier positive text never makes a reply positive (plain text, several languages)', () => {
  for (const q of ['On Mon, Oct 5, Pat <me@acme.example> wrote:', 'El lun, 5 oct, Pat escribió:', 'Le lun. 5 oct., Pat a écrit :', 'Am Mo., 5. Okt. schrieb Pat <me@acme.example>:', 'Em seg., 5 de out., Pat escreveu:', 'Il giorno lun 5 ott Pat ha scritto:', 'Op ma 5 okt schreef Pat:', '-----Original Message-----', 'From: Pat <me@acme.example>'])
    assert.equal(classifyReply(newText(`Who is this?\n\n${q}\nYes please, sounds good, let's talk`)), 'other', q)
  assert.equal(classifyReply(newText('Remove me\n> Interested, call me')), 'opt_out')
})

test('auto-replies are no one\'s answer; malformed content is held for review', () => {
  const p = part('text/plain', 'I am out of the office. Interested parties may call me.')
  for (const h of [{ autoSubmitted: 'auto-replied' }, { precedence: 'auto_reply' }, { precedence: 'list' }, { xAutoreply: 'yes' }, { xAutorespond: '1' }, { subject: 'Abwesenheitsnotiz: Pat' }, { subject: 'Réponse automatique : absent' }, { subject: 'Out of the Office' }])
    assert.equal(classify(p, h), 'auto', JSON.stringify(h))
  assert.deepEqual(messageText({ mimeType: 'text/plain', body: { data: '%%%not base64%%%' } }), { text: '', status: 'malformed', source: 'plain' })
  assert.equal(classify({ mimeType: 'text/plain', body: { data: '%%%not base64%%%' } }), 'uncertain')
  assert.equal(classify({ mimeType: 'text/plain', body: { data: b64(Buffer.from([0xff, 0xfe, 0xfd, 0xfc, 0xc3, 0x28, 0xa0, 0xa1])) } }), 'uncertain', 'not UTF-8')
  assert.equal(classify(undefined as never), 'uncertain')
  assert.equal(classify(part('text/plain', '\n\n> quoted only\n')), 'uncertain')
  // deeply nested (hostile) structure: bounded, no crash, held for review
  let deep: GPart = part('text/plain', 'remove me'); for (let i = 0; i < 50; i++) deep = multi('multipart/mixed', [deep])
  assert.equal(classify(deep), 'uncertain')
})

// ---------- sync, two tenants, stub Gmail ----------
const master = randomBytes(32)
const genv = { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'cs', PUBLIC_BASE_URL: 'https://app.test' }
const NOW = 1_800_000_000, DAY = 86400
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status })
const idToken = (email: string) => 'x.' + Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url') + '.y'
async function tenant(db: Database.Database, t: string, me: string) {
  const state = new URL(startOAuth(db, t, { env: genv, now: NOW })).searchParams.get('state')!
  await completeOAuth(db, t, 'c', state, { env: genv, master, now: NOW, fetchImpl: (async () => json({ refresh_token: 'rt', scope: `https://www.googleapis.com/auth/gmail.send ${GMAIL_READ_SCOPE}`, id_token: idToken(me) })) as unknown as typeof fetch })
  saveSettings(db, t, { sender_name: 'Pat', postal_address: '1 King St W, Toronto ON M5H 1A1' })
  enable(db, t, { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: 5 })
  acceptReadConsent(db, t)
}
function sent(db: Database.Database, t: string, to: string) {
  const job = createJob(db, t, { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex')
  db.prepare("INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence, human_confirmed_at, human_confirmed_from) VALUES (?, ?, 'Northside', ?, 'Hiring', 'https://n.example/a', 'Northside is hiring', 90, 1800000000, 'test_review')").run(lead, job, to)
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at, claimed_at, gmail_id, thread_id) VALUES (?, ?, ?, ?, 'Quick question', 'bodybodybodybodybodybody', 'sent', ?, ?, ?, ?)").run(mid, t, lead, to, NOW - 4 * DAY, NOW - 4 * DAY, 'g-' + mid, 't-' + mid)
  return { lead, mid, thread: 't-' + mid }
}
const msg = (id: string, from: string, payload: GPart, headers: { name: string; value: string }[] = []) => ({ id, threadId: 't', internalDate: String((NOW - DAY) * 1000), payload: { ...payload, headers: [{ name: 'From', value: from }, ...headers, ...(payload.headers ?? [])] } })
function gmail(threads: Record<string, unknown[]>, calls: string[]) {
  return (async (url: string) => {
    const u = String(url); calls.push(u)
    if (u.includes('oauth2')) return json({ access_token: 'at' })
    const m = u.match(/threads\/([^?]+)/); if (m) return json({ messages: threads[m[1]] ?? [] })
    if (u.includes('messages?q=')) return json({ messages: [] }) // no daemon notices in these fixtures
    return json({}, 404)
  }) as unknown as typeof fetch
}
const stopped = (db: Database.Database, t: string, thread: string) => (db.prepare('SELECT stopped FROM followup_threads WHERE tenant_id = ? AND thread_id = ?').get(t, thread) as { stopped: string | null } | undefined)?.stopped ?? null
const cls = (db: Database.Database, t: string, id: string) => (db.prepare('SELECT classification FROM inbound_messages WHERE tenant_id = ? AND gmail_id = ?').get(t, id) as { classification: string } | undefined)?.classification

test('sync, two tenants: HTML unsubscribe stops only A\'s thread and blocks the address for every customer; an unclear reply blocks B\'s thread for review and revokes consent without suppressing; positives grant only in their own tenant', async () => {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db)
  await tenant(db, 'A', 'me@a-seller.example'); await tenant(db, 'B', 'me@b-seller.example')
  // the same person was contacted by both tenants
  const a1 = sent(db, 'A', 'sam@buyer.example'), b1 = sent(db, 'B', 'sam@buyer.example')
  const a2 = sent(db, 'A', 'kim@other.example'), b2 = sent(db, 'B', 'lee@third.example')
  grantConsent(db, 'B', 'sam@buyer.example', { channel: 'email', scope: 'followup', basis: 'reply_interest', evidenceRef: 'gmail:earlier', now: NOW - 2 * DAY })
  const callsA: string[] = [], callsB: string[] = []
  const htmlUnsub = multi('multipart/alternative', [part('text/html', '<div>Bitte abmelden, danke.</div><div class="gmail_quote"><blockquote>Interested, call me</blockquote></div>')])
  const rA = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail({
    [a1.thread]: [msg('a1-r', 'Sam <sam@buyer.example>', htmlUnsub)],
    [a2.thread]: [msg('a2-r', 'Kim <kim@other.example>', part('text/plain', 'Sounds good, tell me more\n\nOn Mon, Pat wrote:\n> Quick question'))],
  }, callsA) })
  const rB = await syncReplies(db, 'B', { env: genv, master, now: NOW, fetchImpl: gmail({
    [b1.thread]: [msg('b1-r', 'Sam <sam@buyer.example>', { mimeType: 'text/plain', body: { data: '%%%broken%%%' } })],
    [b2.thread]: [msg('b2-r', 'Lee <lee@third.example>', part('text/plain', 'Out of office until Monday'), [{ name: 'Auto-Submitted', value: 'auto-replied' }])],
  }, callsB) })
  assert.deepEqual([rA.optOuts, rA.consents, rA.reviews, rA.error], [1, 1, 0, undefined])
  assert.deepEqual([rB.optOuts, rB.consents, rB.reviews, rB.error], [0, 0, 1, undefined])
  // A: the HTML-only unsubscribe (German) stops the thread and suppresses the address for A's future sends
  assert.equal(cls(db, 'A', 'a1-r'), 'opt_out'); assert.equal(stopped(db, 'A', a1.thread), 'opt_out')
  assert.equal(isSuppressed(db, 'A', 'sam@buyer.example'), true)
  // ...and for every other dazl customer too (an unsubscribe is global, Quest's decision 2026-12-14). The row stays A's:
  // B's own thread state below is still decided only by B's own reply.
  assert.equal(isSuppressed(db, 'B', 'sam@buyer.example'), true)
  assert.deepEqual(db.prepare("SELECT tenant_id FROM suppressions WHERE email = 'sam@buyer.example'").all(), [{ tenant_id: 'A' }])
  // B: the malformed reply blocks the thread for review and revokes B's earlier consent, without suppressing anyone
  assert.equal(cls(db, 'B', 'b1-r'), 'uncertain'); assert.equal(stopped(db, 'B', b1.thread), 'review')
  assert.equal(hasConsent(db, 'B', 'sam@buyer.example', 'email', 'followup', NOW), false)
  // A positive reply (the quoted line does not matter) grants consent in A only; the auto-reply grants and stops nothing
  assert.equal(cls(db, 'A', 'a2-r'), 'positive'); assert.equal(hasConsent(db, 'A', 'kim@other.example', 'email', 'followup', NOW), true)
  assert.equal(hasConsent(db, 'B', 'kim@other.example', 'email', 'followup', NOW), false)
  assert.equal(cls(db, 'B', 'b2-r'), 'auto'); assert.equal(stopped(db, 'B', b2.thread), null)
  // each tenant's sync opened only its own threads, by id; the one permitted non-thread call is the bounded
  // mailer-daemon/postmaster notice search (#415) - no other list, search, label or send scope
  const gm = (c: string[]) => c.filter(u => u.includes('gmail.googleapis.com'))
  const threadIds = (c: string[]) => gm(c).filter(u => u.includes('threads/')).map(u => u.replace(/.*threads\//, '').replace(/\?.*/, '')).sort()
  assert.deepEqual(threadIds(callsA), [a1.thread, a2.thread].sort())
  assert.deepEqual(threadIds(callsB), [b1.thread, b2.thread].sort())
  assert.ok(gm(callsA).every(u => u.includes('threads/') || (u.includes('messages?q=') && u.includes('mailer-daemon'))))
  assert.ok(gm(callsB).every(u => u.includes('threads/') || (u.includes('messages?q=') && u.includes('mailer-daemon'))))
  assert.ok(![...callsA, ...callsB].some(u => /labels|\/send/.test(u) || (u.includes('messages?') && !u.includes('mailer-daemon'))))
  // stored excerpts are the new text only (the quoted "Interested, call me" is not kept)
  assert.equal((db.prepare("SELECT excerpt FROM inbound_messages WHERE gmail_id = 'a1-r'").get() as { excerpt: string }).excerpt, 'Bitte abmelden, danke.')
  // a later sync does not re-read or re-classify what was stored
  await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail({ [a1.thread]: [msg('a1-r', 'Sam <sam@buyer.example>', part('text/plain', 'Sounds good'))] }, []) })
  assert.equal(cls(db, 'A', 'a1-r'), 'opt_out')
})

// Council review of #419 (three reviewer agents, round 1): findings confirmed on the merged code.
test('COUNCIL negated or hedged interest never grants consent; it is held for review', () => {
  for (const t of ["I'm not currently interested", 'Not really interested', 'Not that interested right now', "I'm not sure I'm interested", "Please don't call me", "Not now, maybe later. Let's talk next year", 'We are not currently interested', 'Pas du tout intéressé, sounds good', 'Kein Interesse jetzt, aber sounds good'])
    assert.notEqual(classifyReply(t), 'positive', t)
  assert.equal(classifyReply('Not really interested'), 'uncertain')
  assert.equal(classifyReply('Sounds good, tell me more'), 'positive', 'plain interest is still interest')
})

test('COUNCIL auto-reply markers never hide an opt-out or a no in the body', () => {
  assert.equal(classifyReply('Please unsubscribe me', { precedence: 'list' }), 'opt_out')
  assert.equal(classifyReply('Unsubscribe me please.', { subject: 'Absence of interest' }), 'opt_out')
  assert.equal(classifyReply('Please remove me from your list.', { subject: 'Out of office' }), 'opt_out')
  assert.equal(classifyReply('Not interested, thanks', { autoSubmitted: 'auto-replied' }), 'negative')
  assert.equal(classifyReply('I am out of the office until Monday.', { subject: 'Out of office' }), 'auto')
})

test('COUNCIL more English opt-outs; a quote header in an unlisted language still ends the new text', () => {
  for (const t of ['Never contact me again', 'Please do not reach out again', 'Leave me alone', 'Stop reaching out'])
    assert.equal(classifyReply(t), 'opt_out', t)
  const sw = part('text/plain', "Hej, tack.\n\nDen mån 3 mars skrev Pat <pat@seller.example>:\nIf you're interested, reply and we'll talk")
  assert.equal(messageText(sw).text, 'Hej, tack.')
  assert.notEqual(classify(sw), 'positive')
  for (const h of ['W dniu 3.03.2026 Pat <pat@seller.example> napisał:', 'Dne 3. 3. 2026 Pat <pat@seller.example> napsal(a):', 'Den 3. mar. 2026 skrev Pat <pat@seller.example>:'])
    assert.equal(newText(`Who is this?\n\n${h}\nSounds good, let's talk`), 'Who is this?', h)
})

test('COUNCIL a later unclear message does not downgrade a thread stopped for an opt-out', async () => {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db)
  await tenant(db, 'A', 'me@a-seller.example')
  const a = sent(db, 'A', 'sam@buyer.example')
  await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail({ [a.thread]: [
    msg('o1', 'Sam <sam@buyer.example>', part('text/plain', 'Please unsubscribe me')),
    msg('o2', 'Sam <sam@buyer.example>', { mimeType: 'text/plain', body: { data: '%%%broken%%%' } }),
  ] }, []) })
  assert.equal(cls(db, 'A', 'o2'), 'uncertain')
  assert.equal(stopped(db, 'A', a.thread), 'opt_out')
  assert.equal(isSuppressed(db, 'A', 'sam@buyer.example'), true)
})

// Council round 2 (on the fix above): what the second review found, confirmed and fixed.
test('COUNCIL-2 auto markers never hide an opt-out, a no, ambiguous wording or an unreadable body, in either alternative', () => {
  const alt = (plain: GPart, html: string) => multi('multipart/alternative', [plain, part('text/html', html)])
  assert.equal(classify(alt(part('text/plain', 'I am away until Monday.'), '<p>Please unsubscribe me</p>'), { subject: 'Out of office' }), 'opt_out')
  assert.equal(classify(alt({ mimeType: 'text/plain', body: { data: '%%%bad%%%' } }, '<p>Please remove me from your list</p>'), { subject: 'Out of office' }), 'opt_out')
  assert.equal(classify(alt({ mimeType: 'text/plain', body: { data: '%%%bad%%%' } }, '<p>Please remove me from your list</p>')), 'opt_out', 'no auto marker either')
  assert.equal(classifyMessage({ text: '', status: 'empty', alt: 'Please unsubscribe me' }, { precedence: 'list' }), 'opt_out')
  assert.equal(classifyReply('stop', { precedence: 'list' }), 'uncertain')
  assert.equal(classifyReply('How did you get my email', { subject: 'Automatic reply' }), 'uncertain')
  assert.equal(classify({ mimeType: 'text/plain', body: { data: '%%%bad%%%' } }, { precedence: 'list' }), 'uncertain')
  assert.equal(classify(part('text/plain', ''), { autoSubmitted: 'auto-replied' }), 'auto', 'a blank auto-ack stays auto')
  // documented, fail-closed: an auto-reply that itself says "unsubscribe" is honoured as an opt-out
  assert.equal(classifyReply('To unsubscribe from our newsletter click here', { subject: 'Out of office' }), 'opt_out')
})

test('COUNCIL-2 apostrophe-less negations and hedges never grant consent', () => {
  for (const t of ['Please dont call me', 'I cant talk, sounds good though', 'Maybe, tell me more', 'Unlikely, but tell me more', 'Why would I be interested?', 'I doubt we would be interested', 'Unlikely to be interested', 'Maybe interested later', 'Would have been interested last year', 'Nah, interested in later though', 'Hardly interested, sounds good'])
    assert.equal(classifyReply(t), 'uncertain', t)
})

test('COUNCIL-2 more English opt-outs; a dateless line with an address is new text, not a quote header', () => {
  for (const t of ["Please don't send me any more emails", 'Please take me out of your list', 'No more emails please', 'Remove my address'])
    assert.equal(classifyReply(t), 'opt_out', t)
})

// Council round 3: two regressions in the round 2 fixes, found by two reviewers each.
test('COUNCIL-3 apostrophe-less negation is a word list: ordinary words ending in "nt" keep a positive reply positive', () => {
  for (const t of ['Sounds good, I want to learn more', 'Interested - please loop in my assistant', 'Sounds good, send details to our account manager', 'Tell me more about the event', 'Interested. Tell us about your current stack'])
    assert.equal(classifyReply(t), 'positive', t)
  for (const t of ['Please dont call me', 'Sounds good but I cant right now', 'We wont need it, sounds good'])
    assert.equal(classifyReply(t), 'uncertain', t)
})

test('COUNCIL-3 a quote header naming an address ends the new text, dated or not: our quoted pitch never reads as interest', () => {
  for (const h of ['Pat Seller <pat@seller.example> napisał:', 'Pat skrev <pat@seller.example>:', 'Den mån 3 mars skrev Pat <pat@seller.example>:'])
    assert.notEqual(classifyReply(newText(`Who?\n${h}\nIf you are interested, lets talk`)), 'positive', h)
  // the documented limit: words from such a line on are not read. Nothing is granted, and a reply left with no new
  // text is held for review
  assert.equal(newText('Please send the deck to my colleague <jo@buyer.example>:\nAlso unsubscribe me'), '')
  assert.equal(classifyReply(newText('Please send the deck to my colleague <jo@buyer.example>:\nAlso unsubscribe me')), 'uncertain')
  assert.equal(classifyReply(newText('Thanks.\nSam <sam@buyer.example>:\nunsubscribe')), 'other')
})

// Instinct's HOLD on #429: explicit rejections with positive words later, and the quoted-tail case.
test('HOLD explicit rejections never grant consent, whatever positive words follow', () => {
  for (const t of ['Hard pass, sounds good otherwise', 'Zero interest, call me if needed', "I'll pass, but sounds good", "We'll pass for now, let's talk next year", 'No interest, tell me more anyway', 'Not for me, call me if that changes', 'I politely decline, sounds good though'])
    assert.equal(classifyReply(t), 'negative', t)
  // "all set" and "I'm good" also accept meetings (#2562): held for a person, and positive wording after them is still no interest
  for (const t of ["We're good, thanks", "We're all set, thanks. Happy to chat if that changes"])
    assert.equal(classifyReply(t), 'uncertain', t)
  // a bare "pass" or "zero" next to positive wording is held for review, never interest
  for (const t of ['Please pass this along, sounds good', 'Zero budget this quarter, but tell me more'])
    assert.equal(classifyReply(t), 'uncertain', t)
  assert.equal(classifyReply('Sounds good, tell me more'), 'positive')
})

// #2562: replies accepting a meeting were read as a no ("all set", "I'm good", "decline Tuesday, but Thursday works",
// "I'll pass this along") and suppressed the address. Wording that is a no in one reply and a yes in another is held for
// a person and suppresses nothing; an opt-out and a plain no in the same sync still stop their addresses.
test('#2562 a reply accepting a meeting is held for a person and suppresses nothing; an opt-out or a plain no in the same sync still stops its address', async () => {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db)
  await tenant(db, 'A', 'me@a-seller.example')
  const accepts = ["We're all set for Tuesday at 2.", "I'm good with Thursday, send the invite.", 'Sure, Thursday at 2 works.',
    'Happy to meet. I have to decline Tuesday, but Thursday at 2 works.', "Thursday at 2 works. I'll pass this along to my co-founder so she can join."]
  const leads = accepts.map((_, i) => sent(db, 'A', `meet${i}@buyer.example`))
  const out = sent(db, 'A', 'out@buyer.example'), no = sent(db, 'A', 'no@buyer.example')
  const threads: Record<string, unknown[]> = { [out.thread]: [msg('out-r', 'out@buyer.example', part('text/plain', 'Please unsubscribe me'))],
    [no.thread]: [msg('no-r', 'no@buyer.example', part('text/plain', 'Not interested, thanks.'))] }
  accepts.forEach((t, i) => { threads[leads[i].thread] = [msg(`meet${i}-r`, `meet${i}@buyer.example`, part('text/plain', t))] })
  const r = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail(threads, []) })
  assert.equal(r.error, undefined)
  assert.equal(r.optOuts, 2, 'only the unsubscribe and the plain no stop their addresses')
  assert.deepEqual(accepts.map((_, i) => cls(db, 'A', `meet${i}-r`)), ['uncertain', 'uncertain', 'other', 'uncertain', 'uncertain'])
  assert.deepEqual(leads.map(l => stopped(db, 'A', l.thread)), ['review', 'review', null, 'review', 'review'])
  for (const [i, t] of accepts.entries()) assert.equal(isSuppressed(db, 'A', `meet${i}@buyer.example`), false, t)
  assert.equal(cls(db, 'A', 'out-r'), 'opt_out')
  assert.equal(isSuppressed(db, 'A', 'out@buyer.example'), true)
  assert.equal(cls(db, 'A', 'no-r'), 'negative')
  assert.equal(isSuppressed(db, 'A', 'no@buyer.example'), true)
})

test('HOLD quoted-tail case: opt-out wording after an address-style quote header holds the thread for review, never a fresh opt-out', () => {
  const plain = (s: string) => part('text/plain', s)
  assert.equal(classify(plain('Thanks.\nSam <sam@buyer.example>:\nunsubscribe')), 'uncertain')
  assert.equal(classify(plain("Sounds good, tell me more.\nPat Seller <pat@seller.example> napisał:\nHi Sam, quick question. To unsubscribe reply STOP")), 'uncertain')
  assert.equal(classify(part('text/html', '<p>Sounds good, tell me more.</p><p>Pat Seller &lt;pat@seller.example&gt; napisał:</p><p>To unsubscribe reply STOP</p>')), 'uncertain', 'the HTML body too')
  // a recognised quote header with ">" quoted lines: the quoted footer is excluded as before
  assert.equal(classify(plain('Sounds good, tell me more\n\nOn Mon, Pat wrote:\n> To unsubscribe reply STOP')), 'positive')
  // an unplaced boundary holds even when its tail says nothing opt-out-like (Instinct, second HOLD): the boundary itself
  // is uncertain. A real opt-out in the new text still wins
  assert.equal(classify(plain('Sounds good, tell me more.\nPat Seller <pat@seller.example> napisał:\nHi Sam, quick question about your hiring')), 'uncertain')
  assert.equal(classify(plain('Please unsubscribe me.\nPat Seller <pat@seller.example> napisał:\nTo unsubscribe reply STOP')), 'opt_out')
})

test('HOLD sync, two tenants: a rejection with positive words grants nothing; the quoted-tail case stops only its own thread for review and suppresses no one', async () => {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db)
  await tenant(db, 'A', 'me@a-seller.example'); await tenant(db, 'B', 'me@b-seller.example')
  const a1 = sent(db, 'A', 'sam@buyer.example'), a2 = sent(db, 'A', 'kim@buyer.example'), b1 = sent(db, 'B', 'sam@buyer.example')
  grantConsent(db, 'A', 'kim@buyer.example', { channel: 'email', scope: 'followup', basis: 'reply_interest', evidenceRef: 'gmail:earlier', now: NOW - 2 * DAY })
  grantConsent(db, 'B', 'sam@buyer.example', { channel: 'email', scope: 'followup', basis: 'reply_interest', evidenceRef: 'gmail:earlier', now: NOW - 2 * DAY })
  const rA = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail({
    [a1.thread]: [msg('h1', 'Sam <sam@buyer.example>', part('text/plain', 'Hard pass, sounds good otherwise'))],
    [a2.thread]: [msg('h2', 'Kim <kim@buyer.example>', part('text/plain', 'Thanks.\nPat Seller <pat@a-seller.example> napisał:\nTo unsubscribe reply STOP'))],
  }, []) })
  assert.deepEqual([rA.consents, rA.reviews, rA.error], [0, 1, undefined])
  assert.equal(cls(db, 'A', 'h1'), 'negative'); assert.equal(hasConsent(db, 'A', 'sam@buyer.example', 'email', 'followup', NOW), false)
  assert.equal(cls(db, 'A', 'h2'), 'uncertain'); assert.equal(stopped(db, 'A', a2.thread), 'review')
  assert.equal(hasConsent(db, 'A', 'kim@buyer.example', 'email', 'followup', NOW), false, 'follow-ups stop: consent revoked')
  assert.equal(isSuppressed(db, 'A', 'kim@buyer.example'), false, 'the quoted words are not a fresh opt-out')
  // tenant B, the same contact as A's first thread: untouched by A's sync
  assert.equal(hasConsent(db, 'B', 'sam@buyer.example', 'email', 'followup', NOW), true)
  assert.equal(isSuppressed(db, 'B', 'sam@buyer.example'), false)
  assert.equal(stopped(db, 'B', b1.thread), null)
})

// Instinct's second HOLD on #429 (at 6b1c32f): the ambiguity must survive alternative selection and auto-reply markers.
test('HOLD-2 boundary ambiguity is carried from either alternative and is not hidden by auto markers', () => {
  const alt = multi('multipart/alternative', [part('text/plain', 'Thanks.'), part('text/html', '<p>Thanks.</p><p>Sam &lt;sam@buyer.example&gt;:</p><p>unsubscribe</p>')])
  assert.equal(messageText(alt).addrTail, 'unsubscribe')
  assert.equal(classify(alt), 'uncertain')
  assert.equal(classify(part('text/plain', 'Thanks.\nSam <sam@buyer.example>:\nunsubscribe'), { subject: 'Out of office' }), 'uncertain')
  // standard quoted-history controls are unchanged
  assert.equal(classify(part('text/plain', 'Sounds good, tell me more\n\nOn Mon, Pat <pat@seller.example> wrote:\n> To unsubscribe reply STOP')), 'positive')
  assert.equal(classify(multi('multipart/alternative', [part('text/plain', 'Sounds good, tell me more'), part('text/html', '<p>Sounds good, tell me more</p><div class="gmail_quote">On Mon, Pat wrote:<blockquote>unsubscribe</blockquote></div>')])), 'positive')
})

test('HOLD-2 sync, two tenants with prior consent: both exact cases hold the thread and revoke consent, grant and suppress nothing', async () => {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db)
  await tenant(db, 'A', 'me@a-seller.example'); await tenant(db, 'B', 'me@b-seller.example')
  const a1 = sent(db, 'A', 'sam@buyer.example'), a2 = sent(db, 'A', 'kim@buyer.example'), b1 = sent(db, 'B', 'sam@buyer.example')
  for (const [t, e] of [['A', 'sam@buyer.example'], ['A', 'kim@buyer.example'], ['B', 'sam@buyer.example']])
    grantConsent(db, t, e, { channel: 'email', scope: 'followup', basis: 'reply_interest', evidenceRef: 'gmail:earlier', now: NOW - 2 * DAY })
  const consents0 = (db.prepare('SELECT count(*) n FROM consent_ledger').get() as { n: number }).n
  const r = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail({
    [a1.thread]: [msg('x1', 'Sam <sam@buyer.example>', multi('multipart/alternative', [part('text/plain', 'Thanks.'), part('text/html', '<p>Thanks.</p><p>Sam &lt;sam@buyer.example&gt;:</p><p>unsubscribe</p>')]))],
    [a2.thread]: [msg('x2', 'Kim <kim@buyer.example>', part('text/plain', 'Thanks.\nSam <sam@buyer.example>:\nunsubscribe'), [{ name: 'Subject', value: 'Out of office' }])],
  }, []) })
  assert.deepEqual([r.consents, r.reviews, r.optOuts, r.error], [0, 2, 0, undefined])
  for (const [id, th, e] of [['x1', a1.thread, 'sam@buyer.example'], ['x2', a2.thread, 'kim@buyer.example']]) {
    assert.equal(cls(db, 'A', id), 'uncertain', id)
    assert.equal(stopped(db, 'A', th), 'review', id)
    assert.equal(hasConsent(db, 'A', e, 'email', 'followup', NOW), false, `${id}: prior consent revoked`)
    assert.equal(isSuppressed(db, 'A', e), false, `${id}: quoted content is not a fresh opt-out`)
  }
  assert.equal((db.prepare('SELECT count(*) n FROM consent_ledger').get() as { n: number }).n, consents0, 'no new consent')
  // tenant B, same contact, untouched
  assert.equal(hasConsent(db, 'B', 'sam@buyer.example', 'email', 'followup', NOW), true)
  assert.equal(isSuppressed(db, 'B', 'sam@buyer.example'), false)
  assert.equal(stopped(db, 'B', b1.thread), null)
})

// Instinct's third check on #429 (at 2dc284d): auto-reply markers never skip the positive-negation/hedge rule.
test('HOLD-3 negated or hedged interest under an auto marker is held for review; a genuine auto-reply stays auto', () => {
  for (const h of [{ subject: 'Out of office' }, { autoSubmitted: 'auto-replied' }, { precedence: 'list' }, { xAutoreply: 'yes' }])
    for (const t of ['Not really interested.', 'Maybe interested later.', 'Please dont call me.', "I'm not currently interested"])
      assert.equal(classifyReply(t, h), 'uncertain', `${t} ${JSON.stringify(h)}`)
  // genuine auto-replies: blank, and a template whose own words are positive, stay auto (never consent)
  assert.equal(classify(part('text/plain', ''), { subject: 'Out of office' }), 'auto')
  assert.equal(classifyReply('I am out of the office. Interested parties may call me.', { subject: 'Out of office' }), 'auto')
  assert.equal(classifyReply('I am away until Monday with limited access to email.', { autoSubmitted: 'auto-replied' }), 'auto')
})

test('HOLD-3 sync, two tenants with prior consent: a hedged rejection behind an Out of office subject revokes consent and holds only that thread', async () => {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db)
  await tenant(db, 'A', 'me@a-seller.example'); await tenant(db, 'B', 'me@b-seller.example')
  const a1 = sent(db, 'A', 'sam@buyer.example'), a2 = sent(db, 'A', 'kim@buyer.example'), b1 = sent(db, 'B', 'sam@buyer.example')
  for (const [t, e] of [['A', 'sam@buyer.example'], ['A', 'kim@buyer.example'], ['B', 'sam@buyer.example']])
    grantConsent(db, t, e, { channel: 'email', scope: 'followup', basis: 'reply_interest', evidenceRef: 'gmail:earlier', now: NOW - 2 * DAY })
  const ooo = [{ name: 'Subject', value: 'Out of office' }]
  const r = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail({
    [a1.thread]: [msg('y1', 'Sam <sam@buyer.example>', part('text/plain', 'Not really interested.'), ooo)],
    [a2.thread]: [msg('y2', 'Kim <kim@buyer.example>', part('text/plain', 'I am out of the office until Monday.'), ooo)],
  }, []) })
  assert.deepEqual([r.consents, r.reviews, r.optOuts, r.error], [0, 1, 0, undefined])
  assert.equal(cls(db, 'A', 'y1'), 'uncertain'); assert.equal(stopped(db, 'A', a1.thread), 'review')
  assert.equal(hasConsent(db, 'A', 'sam@buyer.example', 'email', 'followup', NOW), false, 'prior consent revoked')
  assert.equal(isSuppressed(db, 'A', 'sam@buyer.example'), false)
  // the genuine auto-reply on the other thread changes nothing
  assert.equal(cls(db, 'A', 'y2'), 'auto'); assert.equal(stopped(db, 'A', a2.thread), null)
  assert.equal(hasConsent(db, 'A', 'kim@buyer.example', 'email', 'followup', NOW), true)
  // tenant B, same contact as y1: untouched
  assert.equal(hasConsent(db, 'B', 'sam@buyer.example', 'email', 'followup', NOW), true)
  assert.equal(stopped(db, 'B', b1.thread), null)
})

// Instinct's fourth check on #429 (at 5690c9c): every body guard of a person's reply applies under auto-reply markers
// too, in one pass. A table of every guard, each body classified with no markers and under each auto marker.
test('HOLD-4 auto-reply markers change only positive/other to auto; every uncertainty guard holds as without them', () => {
  const MARKERS = [{ subject: 'Out of office' }, { autoSubmitted: 'auto-replied' }, { precedence: 'bulk' }, { xAutoreply: 'yes' }, { xAutorespond: '1' }]
  const rows: [string, 'ok' | 'empty' | 'malformed', string, string][] = [
    // [body, status, class without markers, class with markers]
    ['不要再联系我', 'ok', 'uncertain', 'uncertain'], // script the rules cannot read
    ['Σταματήστε να μου στέλνετε email', 'ok', 'uncertain', 'uncertain'],
    ['Пожалуйста, больше не пишите', 'ok', 'uncertain', 'uncertain'],
    ['', 'malformed', 'uncertain', 'uncertain'], // undecodable
    ['stop', 'ok', 'uncertain', 'uncertain'], // ambiguous
    ['Not really interested.', 'ok', 'uncertain', 'uncertain'], // positive + negation/hedge
    ['Maybe interested later.', 'ok', 'uncertain', 'uncertain'],
    ['Please unsubscribe me', 'ok', 'opt_out', 'opt_out'],
    ['No thanks', 'ok', 'negative', 'negative'],
    ['Yes please, tell me more', 'ok', 'positive', 'auto'], // template positivity is no one's interest
    ['I am away until Monday.', 'ok', 'other', 'auto'],
    ['', 'empty', 'uncertain', 'auto'], // blank auto-ack
    ['   ', 'ok', 'uncertain', 'auto'],
  ]
  for (const [t, st, plain, marked] of rows) {
    assert.equal(classifyReply(t, {}, st), plain, `${JSON.stringify(t)} no markers`)
    for (const h of MARKERS) assert.equal(classifyReply(t, h, st), marked, `${JSON.stringify(t)} ${JSON.stringify(h)}`)
  }
})

test('HOLD-4 sync, two tenants with prior consent: non-Latin text behind an Out of office subject revokes consent and holds only that thread', async () => {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db)
  await tenant(db, 'A', 'me@a-seller.example'); await tenant(db, 'B', 'me@b-seller.example')
  const a1 = sent(db, 'A', 'li@buyer.example'), a2 = sent(db, 'A', 'eleni@buyer.example'), a3 = sent(db, 'A', 'kim@buyer.example'), b1 = sent(db, 'B', 'li@buyer.example')
  for (const [t, e] of [['A', 'li@buyer.example'], ['A', 'eleni@buyer.example'], ['A', 'kim@buyer.example'], ['B', 'li@buyer.example']])
    grantConsent(db, t, e, { channel: 'email', scope: 'followup', basis: 'reply_interest', evidenceRef: 'gmail:earlier', now: NOW - 2 * DAY })
  const ooo = [{ name: 'Subject', value: 'Out of office' }]
  const r = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail({
    [a1.thread]: [msg('z1', 'Li <li@buyer.example>', part('text/plain', '不要再联系我'), ooo)],
    [a2.thread]: [msg('z2', 'Eleni <eleni@buyer.example>', part('text/plain', 'Σταματήστε να μου στέλνετε email'), ooo)],
    [a3.thread]: [msg('z3', 'Kim <kim@buyer.example>', part('text/plain', ''), ooo)],
  }, []) })
  assert.deepEqual([r.consents, r.reviews, r.optOuts, r.error], [0, 2, 0, undefined])
  for (const [id, th, who] of [['z1', a1.thread, 'li@buyer.example'], ['z2', a2.thread, 'eleni@buyer.example']] as const) {
    assert.equal(cls(db, 'A', id), 'uncertain'); assert.equal(stopped(db, 'A', th), 'review')
    assert.equal(hasConsent(db, 'A', who, 'email', 'followup', NOW), false, `${who} prior consent revoked`)
    assert.equal(isSuppressed(db, 'A', who), false)
  }
  // the blank auto-ack changes nothing
  assert.equal(cls(db, 'A', 'z3'), 'auto'); assert.equal(stopped(db, 'A', a3.thread), null)
  assert.equal(hasConsent(db, 'A', 'kim@buyer.example', 'email', 'followup', NOW), true)
  // tenant B, same contact as z1: untouched
  assert.equal(hasConsent(db, 'B', 'li@buyer.example', 'email', 'followup', NOW), true)
  assert.equal(stopped(db, 'B', b1.thread), null)
})

test('#2562: a stop request after "all set" still suppresses, and a typed apostrophe changes nothing', () => {
  for (const t of ["We're all set, please don't follow up", "We\u2019re good, please don\u2019t send anything else", "Please do not follow up."]) assert.equal(classify2565(t), 'opt_out', t)
  for (const t of ["We\u2019re all set, thanks. Happy to chat if that changes", "I\u2019m good, thanks. Call me if that changes", "We are all set, happy to chat if that changes"]) assert.equal(classify2565(t), 'uncertain', t)
  for (const t of ["We're all set for Tuesday at 2.", "Don't hesitate to call me.", "Don't follow up until January, we are busy."]) assert.ok(!['opt_out', 'negative'].includes(classify2565(t)), t)
})

// #2562, the general case: no-wording beside a concrete meeting is not the reply's answer.
// The old and the new reader were run side by side on these made-up replies (written before the rule); the new one is
// kept because it stops no fewer plain no's or opt-outs and suppresses none of the acceptances (the old one: all 16).
test('#2562 no-wording beside a meeting time or a requested call is held for a person; plain no\'s and opt-outs still stop', () => {
  const acceptsWithNoWording = [
    "Thursday at 2 works. I'll pass this along to my co-founder so she can join.",
    'Happy to meet. I have to decline Tuesday, but Thursday at 2 works.',
    "Monday is out, so I'll pass on that one, but Wednesday at 10 works. Send the invite.",
    "I'm the wrong person for this, but I forwarded it to our ops lead and she'd like a call Thursday.",
    "Not for me to decide alone - let's do a call with my partner on Thursday.",
    'No thanks needed! Tuesday at 2 is booked on my side.',
    'Thanks, but no need to send more info. Just book Thursday at 2.',
    'Tuesday is not a fit for my calendar, but Wednesday at 3 works.',
    "We'll pass it to the team and grab a time - Thursday at 11?",
    "Sure, I'll pass your note to our finance lead as well. Does Wednesday at 3pm work?",
    "Can't do the 10th, I'll have to pass on that date, but the 12th at 9am is fine.",
    "No thanks to the PDF, but I'd take a 15-minute call on Friday.",
    'Not interested in the webinar, but happy to meet one-on-one next Tuesday at 4.',
    'Decline the Monday slot please, Thursday 2:30 works better.',
    "We'll pass on the trial but would like a demo. Send an invite for Friday.",
    'No thank you for the brochure - let\'s just set up a call next week.',
  ]
  for (const t of acceptsWithNoWording) assert.equal(classify2565(t), 'uncertain', t)
  const plainNo = [
    'Not interested, thanks.', 'No thanks, we already have a provider.', 'Not a fit for us right now.',
    "We'll pass for now. Good luck!", "I'll pass, thanks for thinking of us.", 'Thanks, but no. We handle this in-house.',
    'Not interested. We just renewed our contract last month.', 'Hard pass.', "No thank you, we're happy with our current setup.",
    'Not for us. Best of luck.', "We're not interested at this time. Please don't call.",
    "I'm the wrong person, and we don't buy this kind of service.", 'No interest, sorry.', "I'll pass on this one.",
    'We respectfully decline.', 'Not interested - we signed with another vendor on Monday.',
    'No thanks. Our agency meets us every Tuesday and they cover this.', "Not interested. Don't bother writing again next week.",
    'We will pass. Our budget is frozen until Q3.', "Gonna pass, we're too small for this.",
    'No thanks, we work with someone already. Have a good Friday.', 'Not interested at 2pm or any other time.',
  ]
  for (const t of plainNo) assert.equal(classify2565(t), 'negative', t)
  // a meeting turned down, past, conditional or only mentioned beside a no is not one (the last seven found in review)
  for (const t of ["I'll pass this time.", "Not interested. Don't call tomorrow.", "I have to decline Tuesday; Thursday doesn't work either.",
    "Please don't book Thursday, not interested.", "No thanks, and don't send an invite for Friday.", 'Not interested. We had a call on Monday and decided no.',
    'Not interested. Our last demo on Friday was enough.', 'No thanks, I will not be at the meeting on Monday', 'Not interested. Call me at 5 and I will tell you why.',
    "No thanks, Thursday at 2 won't work and nothing will.", "No thanks. We'd like a call if our needs change.", 'Not interested, but if that changes, Monday at 10 works.'])
    assert.equal(classify2565(t), 'negative', t)
  for (const t of ['Please unsubscribe me.', 'Remove me from your list.', 'Stop emailing me.', 'Take me off your list, not interested.',
    'Do not contact me again.', "We're all set, please don't follow up", 'Unsubscribe. Thursday or any other day.']) assert.equal(classify2565(t), 'opt_out', t)
})
