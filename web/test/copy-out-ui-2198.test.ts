// Copy-out (Refs #2198), the page side: the clipboard text and the mailto: link (encoding and length), plain words for every
// reason an email is held, and the Outreach page's controls (labelled, keyboard reachable, at least 44px, Connect your
// mailbox kept as the recommended path). The store side is covered in copy-out-2198.test.ts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { copyOutText, copyOutWords, COPY_OUT_WORDS, followupHeldWords, mailtoHref, MAILTO_MAX } from '../lib/outreach/copy-out-text.ts'
import { CHECKPOINTS, RULES, type Checkpoint } from '../lib/outreach/send-gate.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const email = { to: 'jordan.lee+sales@acme.example', subject: 'Roofing crew & schedule? 100% sure #1', body: 'Hi Jordan,\n\nLine two, with = and & and ? and #.\nCafé, naïve, 日本.\n\nThanks,' }

test('the clipboard text is plain: To, Subject, a blank line, then the body exactly', () => {
  assert.equal(copyOutText(email), `To: ${email.to}\nSubject: ${email.subject}\n\n${email.body}`)
})

test('the mailto link encodes every value, uses CRLF line breaks and keeps the address readable', () => {
  const href = mailtoHref(email)!
  assert.ok(href.startsWith('mailto:jordan.lee%2Bsales@acme.example?subject='), href)
  const url = new URL(href)
  assert.equal(url.protocol, 'mailto:')
  assert.equal(decodeURIComponent(url.pathname), email.to)
  const q = href.slice(href.indexOf('?') + 1).split('&').map(p => p.split('='))
  assert.deepEqual(q.map(p => p[0]), ['subject', 'body'], 'exactly two parameters: an & in the words never splits them')
  assert.equal(decodeURIComponent(q[0][1]), email.subject)
  assert.equal(decodeURIComponent(q[1][1]), email.body.replace(/\n/g, '\r\n'))
  assert.match(q[1][1], /%0D%0A%0D%0ALine%20two/)
  assert.doesNotMatch(href.slice(7), /[\s#]|%0A(?<!%0D%0A)/, 'no raw space, # or bare LF')
})

test('a link too long for email apps is not offered (Copy is), and a malformed address gives none', () => {
  const long = { ...email, body: 'x'.repeat(MAILTO_MAX) }
  assert.equal(mailtoHref(long), null)
  const fits = { ...email, body: 'y'.repeat(MAILTO_MAX - 200) }
  assert.ok(mailtoHref(fits)!.length <= MAILTO_MAX)
  for (const to of ['no-at-sign', '@acme.example', 'jordan@', 'a@b.example,c@d.example', 'a@b.example?cc=x@y.example', 'a b@c.example']) assert.equal(mailtoHref({ ...email, to }), null, to)
})

test('every reason an email can be held reads as plain words, never a code', () => {
  const service = read('../lib/outreach/service.ts')
  const block = service.slice(service.indexOf('function copyOutChecks'), service.indexOf('// Read-only: why this message may not be copied out'))
  const pre = service.slice(service.indexOf('function sendPreChecks'), service.indexOf('// Read-only: why sendMessage would refuse'))
  const followups = read('../lib/outreach/copy-out.ts')
  const codes = new Set<string>()
  for (const src of [block, pre, followups]) for (const m of src.matchAll(/(?:return|OutreachError\()\s*'([a-z_]+)'/g)) codes.add(m[1])
  // The send gate's rules at the checkpoints copy-out asks, each code as that checkpoint gives it (a rule asked only of an
  // automatic sender never holds the person's own copy), and the codes of the steps' own checks passed to the gate.
  for (const at of ['send', 'copy_out', 'copy_out.record', 'copy_out.followup', 'copy_out.followup_due'] as const)
    for (const e of (CHECKPOINTS[at] as Checkpoint).entries) if ('rule' in e && !e.automatic)
      for (const m of String(RULES.find(r => r.id === e.rule)!.check).matchAll(/[?:] '([a-z_]+)'/g)) codes.add(e.as?.[m[1]] ?? m[1])
  const hold = followups.slice(followups.indexOf('function followupHold'), followups.indexOf('const followupWho'))
  for (const src of [block, pre, hold]) for (const m of src.matchAll(/[?:] '([a-z_]+)'/g)) if (!(m[1] in CHECKPOINTS)) codes.add(m[1])
  for (const c of ['domain_unconfirmed', 'review_unreadable', 'lead_quarantined', 'recipient_provenance_missing', 'lead_ungraded', 'lead_excluded', 'not_approved', 'already_sending']) codes.add(c) // codes built from a hold function or a template
  for (const c of codes) {
    if (['recorded', 'already_sent'].includes(c)) continue // results, not refusals
    assert.ok(COPY_OUT_WORDS[c], `${c} has plain words`)
    assert.doesNotMatch(COPY_OUT_WORDS[c], /_/, `${c}: no code in the words`)
  }
  assert.match(copyOutWords('something_new'), /^This email is held for now/, 'an unknown code still reads as words')
  assert.match(followupHeldWords('reply_sync_stale'), /cannot see replies or unsubscribes to an email you sent yourself/)
  assert.equal(followupHeldWords('suppressed'), COPY_OUT_WORDS.suppressed)
})

test('the copy-out panel: Connect your mailbox first, then Copy, Open in my email app and I sent it, all labelled and touch-sized', () => {
  const panel = read('../app/app/outreach/copy-out.tsx')
  assert.match(panel, /const control = 'inline-flex items-center justify-center min-h-11 px-3 text-sm'/, '44px controls')
  assert.match(panel, /<a className=\{`btn-primary \$\{control\}`\} href="\/app\/settings#gmail">Connect your mailbox<\/a>/, 'connecting stays the recommended, primary path')
  assert.match(panel, /<button type="button" className=\{`btn-ghost \$\{control\}`\} onClick=\{\(\) => void copy\(\)\} aria-describedby=\{`\$\{id\}-status`\}>Copy email<\/button>/)
  assert.match(panel, /\{href && <a className=\{`btn-ghost \$\{control\}`\} href=\{href\}>Open in my email app<\/a>\}/)
  assert.match(panel, /disabled=\{busy\} onClick=\{\(\) => void sent\(\)\}>I sent it<\/button>/)
  assert.match(panel, /This email is too long to open in an email app from here\. Copy it instead\./)
  assert.match(panel, /role="status" aria-live="polite"/, 'the result of Copy is announced')
  assert.match(panel, /aria-labelledby=\{`\$\{id\}-title`\}/, 'the panel is a labelled region')
  assert.match(panel, /aria-label="Email to copy"/, 'the fallback text box when the clipboard is refused is labelled')
  assert.match(panel, /navigator\.clipboard\.writeText\(text\)/)
  assert.doesNotMatch(panel, /eslint-disable/)
})

test('the Outreach page: copy-out replaces Send now while no mailbox can send, approval works without one, and nothing shows a raw code', () => {
  const page = read('../app/app/outreach/outreach-client.tsx')
  assert.match(page, /act\(m\.id, mailboxReady \? 'approve' : 'approve_copy'\)/, 'with no mailbox, Approve approves for sending yourself')
  assert.match(page, /m\.status === 'approved' && !copy && <span/, 'Send now is not offered while the email is to be sent by hand')
  assert.match(page, /<CopyOut email=\{copy\.email\} title="No mailbox is connected"/)
  assert.match(page, /onSent=\{\(\) => recordSent\(m\.id, 'sent_manually', copy\.words_rev\)\}/, 'I sent it names the words that were copied')
  assert.match(page, /\{copyOutWords\(copy\.held\)\}/)
  assert.match(page, /\{followupHeldWords\(m\.manual_followup\.reason\)\}/)
  assert.match(page, /recordSent\(m\.id, 'followup_sent_manually'\)/)
  assert.match(page, /m\.sent_manually_at \? 'sent by you'/)
  assert.match(page, /setNote\(`Nothing was recorded\. \$\{copyOutWords\(j\.error \?\? ''\)\}`\)/)
  assert.doesNotMatch(page, /\{m\.copy_out\.held\}|\{copy\.held\}<|\{m\.manual_followup\.reason\}</, 'a hold code is never printed as it is')
})

test('the routes: the list carries copy-out, and the record actions need the send role and the copied words', () => {
  const list = read('../app/api/outreach/route.ts')
  assert.match(list, /await withCopyOut\(db, user\.tenantId, listMessages\(db, user\.tenantId, [^\n]*\)\)\n/)
  const route = read('../app/api/outreach/[id]/route.ts')
  assert.match(route, /else if \(action === 'approve_copy'\) approve\(db, g\.user\.tenantId, id, false, \{ copyOut: true \}\)/)
  const record = route.slice(route.indexOf("action === 'sent_manually' || action === 'followup_sent_manually'"), route.indexOf("else if (action === 'test')"))
  assert.match(record, /const no = denied\(g\.user, 'send'\); if \(no\) return no/)
  assert.match(record, /!Number\.isInteger\(body\?\.words_rev\)\) return NextResponse\.json\(\{ error: 'Bad request' \}, \{ status: 400 \}\)/)
  assert.match(record, /if \(result === 'recorded'\) await audit\(/, 'a repeat records nothing, not even an audit line')
})
