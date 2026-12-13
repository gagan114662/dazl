// The signed-in pages say things in plain words: a held company's reason, a failed request, an example lead on the homepage.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { heldReasonWords, HELD_REASON_CODES, HELD_REASON_FALLBACK } from '../lib/leads/held-reason-words.ts'
import { plainError } from '../lib/ui/plain-error.ts'
import { EXAMPLES } from '../lib/landing-examples.ts'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
const looksLikeCode = (s: string) => /\b[a-z]+_[a-z_]+\b/.test(s)

test('every code a held company can carry has its own plain sentence, and no code is shown as itself', () => {
  // the review reasons the Leads page already has words for, and the final-check reasons GET /api/leads works out
  const review = [...read('../app/app/leads/leads-client.tsx').match(/const REVIEW: Record<string, string> = \{[^\n]*/)![0].matchAll(/(?:\{|, {1,2})([a-z_]+): '/g)].map(m => m[1])
  assert.ok(review.length >= 20, 'the page\'s review reasons were read')
  const route = read('../app/api/leads/route.ts')
  const final = [route.slice(route.indexOf('const FINAL_GAP_REASON'), route.indexOf('export async function GET')), route.slice(route.indexOf('const finalCheckReason'), route.indexOf('const held = heldRows'))].flatMap(part => [...part.matchAll(/'([a-z]+(?:_[a-z]+)+)'/g)].map(m => m[1]))
  for (const code of ['no_named_buyer_with_contact_route', 'company_domain_unconfirmed', 'outside_requested_window', 'required_gate_failed', 'held_by_final_checks']) assert.ok(final.includes(code), `${code} read from the route`)
  const contact = ['no_verified_buying_role_person', 'no_verified_email_or_linkedin', 'linkedin_only_no_verified_work_email', 'no_company_site_established', 'competitor_excluded', 'verification_unavailable', 'research_budget_stopped']
  for (const code of new Set([...review, ...final, ...contact])) {
    const words = heldReasonWords(code)
    assert.notEqual(words, HELD_REASON_FALLBACK, `${code} has its own sentence`)
    assert.ok(!looksLikeCode(words) && /^[A-Z]/.test(words) && !/\.$/.test(words), `${code}: "${words}" is a plain sentence`)
  }
  for (const code of HELD_REASON_CODES) assert.ok(!looksLikeCode(heldReasonWords(code)), code)
  // the code from the report: once printed as "no verified buying role person"
  assert.equal(heldReasonWords('no_verified_buying_role_person'), 'No named person in a buying role could be confirmed')
  for (const unknown of ['some_new_reason', 'constructor', 'toString', '', null, undefined]) assert.equal(heldReasonWords(unknown), HELD_REASON_FALLBACK)
  const page = read('../app/app/leads/leads-client.tsx')
  assert.match(page, /data-testid="held-reason"> · \{heldReasonWords\(h\.hold_reason\)\}/)
  assert.doesNotMatch(page, /hold_reason\.replace\(/, 'the code is no longer printed with its underscores swapped for spaces')
})

test('a failed request shows a sentence: the route\'s own when it wrote one, the page\'s when it sent a code', () => {
  const fallback = 'Could not save. Try again.'
  assert.equal(plainError('Add your name before saving.', fallback), 'Add your name before saving.')
  for (const code of ['no_api_key', 'reauth_required', 'not_found', '503', 'blocked', 'daily-cap', 'E_FAIL', '', '   ', null, undefined, 42, { error: 'x' }]) assert.equal(plainError(code, fallback), fallback)
  assert.equal(plainError('{"error":"bad thing happened"}', fallback), fallback, 'serialized data is not a sentence')
  assert.equal(plainError('TypeError: x is undefined at run (/srv/app.js:1:2)', fallback), fallback, 'a stack line is not a sentence')
  assert.equal(plainError('x '.repeat(200), fallback), fallback)
  for (const f of ['app/leads/leads-client.tsx', 'app/leads/qualify-preview.tsx', 'app/leads/work-email.tsx', 'app/outreach/outreach-client.tsx', 'app/outreach/sequences-client.tsx', 'app/sender-inline.tsx', 'app/settings/account-panel.tsx', 'app/settings/memory-panel.tsx', 'app/settings/reauth-gate.tsx', 'app/settings/linkedin-connect.tsx']) {
    const src = read(`../app/${f}`)
    assert.match(src, /plainError\(/, f)
    assert.doesNotMatch(src, /set[A-Za-z]*\((?:j|b)\??\.error \|\| '|= String\(j\.error\)|\$\{j\.error \?\? r\.status\}/, `${f}: no request error is printed unchecked`)
  }
})

test('the lead list keeps the status inside the table: a wide enough column, and a pill that shortens instead of being cut', () => {
  const table = read('../app/app/leads/leads-table.tsx'), css = read('../app/app-linear.css')
  assert.match(table, /<col className="w-\[264px\] max-sm:hidden" \/>\s*<\/colgroup>/, 'the status column fits its usual pills')
  assert.doesNotMatch(table, /<col className="w-40 max-sm:hidden"/, 'the 160px column cut "Contact found, role unconfirmed" at the edge')
  assert.match(table, /className="lead-status [^"]*" data-testid="lead-status" title=\{statusWords\(l\)\}/, 'the full words stay available')
  assert.match(css, /\.lead-rows \.lead-status > \* \{[^}]*max-width: 100%;[^}]*text-overflow: ellipsis;/)
  assert.match(table, /DISCOVER_STATE_LABEL\[discoverState\(l\)\]/, 'a lead with no pill says its state, so the cell is never blank')
})

test('homepage example leads are marked as examples and name no real publication or brand', () => {
  assert.equal(EXAMPLES.real, false)
  const demo = read('../app/landing-demo.tsx')
  assert.match(demo, /\{!EXAMPLES\.real && <span[^>]*data-testid="demo-lead-example">Example<\/span>\}/, 'each example lead row carries its own mark')
  for (const s of EXAMPLES.scenarios) for (const l of s.leads) {
    assert.equal(l.url, null, 'an example links no source')
    assert.match(l.source, /^[a-z-]+\.example$/, `${l.source}: a reserved example name`)
    assert.ok(/-news\.example$/.test(l.source) || l.source.replace(/\.example$/, '') === l.company.toLowerCase().replace(/[^a-z]/g, ''), `${l.source}: a generic news name or the example company's own`)
  }
})

test('placeholders and empty states: no city or trade in a placeholder, and an empty step names the next one', () => {
  assert.doesNotMatch(read('../app/app/leads/app-search-start.tsx'), /Oakville/)
  assert.doesNotMatch(read('../app/app/sender-inline.tsx'), /Columbus/)
  for (const f of ['../app/app/settings/sells-panel.tsx', '../app/app/welcome/welcome-client.tsx']) assert.doesNotMatch(read(f), /placeholder="(?:Booking software for clinics|Restaurants, caterers)"/, f)
  assert.match(read('../app/app/outreach/outreach-client.tsx'), /data-testid="outreach-empty">[\s\S]{0,400}href="\/app\/leads\?latest=1">Go to your leads<\/Link>/)
  assert.match(read('../app/app/gmail-gate.tsx'), /data-testid="gmail-gate-next">[\s\S]{0,200}href="\/app\/outreach"/)
  // Settings: each field is its own row, so the second label cannot be laid over the first
  assert.equal((read('../app/app/settings/sells-panel.tsx').match(/className="sells-row/g) ?? []).length, 2)
  assert.doesNotMatch(read('../app/app-linear.css'), /\[data-testid="sells-panel"\] > label \{ grid-column: 1; grid-row: 1;/)
})
