// #1711: an action refused because the session ended or the role is view-only said "we couldn't confirm" the save or the send, as
// if it might have gone through. #1926: a draft refused for a public-sector body or a rejected lead said the same.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { accessCode, ACCESS_WORDS, requestDraft } from '../lib/outreach/draft-feedback.ts'
import { reviewDrafts } from '../lib/outreach/review-drafts.ts'
import { CHECKPOINTS, RULES, type Checkpoint } from '../lib/outreach/send-gate.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const lead = 'a'.repeat(24)
const answer = (v: unknown, status: number) => async () => Response.json(v, { status })
const signedOut = { error: 'Not signed in' }
const viewOnly = { error: 'forbidden', needs: 'operate' }

test('#1711 the routes answer a lost session and a view-only role with the bodies read here', () => {
  for (const route of ['../app/api/outreach/route.ts', '../app/api/outreach/[id]/route.ts', '../app/api/outreach/polish/route.ts']) {
    assert.match(read(route), /error: 'Not signed in' \}, \{ status: 401 \}/)
    assert.match(read(route), /denied\((?:user|g\.user), (?:'operate'|action)\)|denied\(user, action\)/)
  }
  assert.match(read('../lib/workspace-access.ts'), /error: 'forbidden', needs: action \}, \{ status: 403 \}/)
})

test('#1711 a review of several drafts names the lost session or the role, and stops', async () => {
  const rows = [{ id: lead, draft_revision: 0 }, { id: 'b'.repeat(24), draft_revision: 0 }]
  assert.deepEqual(await reviewDrafts(rows, 'approve', () => true, answer(signedOut, 401)), [{ id: lead, ok: false, error: 'signed_out' }])
  assert.deepEqual(await reviewDrafts(rows, 'skip', () => true, answer(viewOnly, 403)), [{ id: lead, ok: false, error: 'forbidden' }])
  // control: a server failure stays unknown, never one of these
  assert.deepEqual(await reviewDrafts(rows, 'skip', () => true, answer({}, 500)), [{ id: lead, ok: false, error: '' }])
  assert.equal(accessCode(409, 'draft_changed'), 'draft_changed')
})

test('#1711 the page has its own words for both, on every action, and a refused save keeps the editor open', () => {
  const ui = read('../app/app/outreach/outreach-client.tsx')
  assert.equal(ui.match(/\.\.\.ACCESS_WORDS/g)?.length, 2, 'the single actions, the selection and the rewrite')
  assert.match(ui, /words\(ERR, accessCode\(r\.status, j\.error\), unknown\)/)
  assert.match(ui, /words\(REWRITE, j\?\.reason \?\? accessCode\(r\.status, j\?\.error\)/)
  const save = ui.slice(ui.indexOf('async function save('), ui.indexOf("const btn ="))
  assert.match(save, /problem\(words\(SAVE_ERR, accessCode\(r\.status, j\?\.error\), unknown\)\)[\s\S]{0,120}return\n/)
  for (const code of ['signed_out', 'forbidden']) assert.match(ui, new RegExp(`    ${code}: '[^']*nothing was saved\\. Your edits are still here`))
  for (const text of Object.values(ACCESS_WORDS)) assert.match(text, /nothing was changed or sent/)
})

test('#1926 every reason a draft can be refused for has its own words, never "we could not confirm"', async () => {
  const service = read('../lib/outreach/service.ts')
  const checks = service.slice(service.indexOf('function draftChecks('), service.indexOf('// Read-only: why createDraft would refuse')) +
    service.slice(service.indexOf('function createDraftInner('), service.indexOf('interface Msg {'))
  // The send gate's rules at the drafting checkpoints answer the rest, each code as that checkpoint gives it.
  const gate = (['draft', 'draft.discover', 'draft.cited'] as const).flatMap(at => (CHECKPOINTS[at] as Checkpoint).entries.flatMap(e => 'rule' in e
    ? [...String(RULES.find(r => r.id === e.rule)!.check).matchAll(/[?:] '([a-z_]+)'/g)].map(m => e.as?.[m[1]] ?? m[1]) : []))
  const codes = [...new Set([...[...checks.matchAll(/new OutreachError\('([a-z_]+)'\)/g)].map(m => m[1]), ...gate])]
  for (const code of ['public_sector_non_buyer', 'lead_quarantined', 'lead_not_verified', 'already_drafted']) assert.ok(codes.includes(code), code)
  const route = read('../app/api/outreach/route.ts')
  for (const code of codes) {
    assert.match(route, new RegExp(`^  ${code}: \\[4\\d\\d|^  ${code}: \\[503`, 'm'), `the route names ${code}`)
    if (code === 'already_drafted' || code === 'offer_unreadable') continue // the first opens the saved draft; the second is a 503
    const { id, text } = await requestDraft(lead, false, answer({ error: 'x', code }, 422))
    assert.equal(id, null)
    assert.doesNotMatch(text, /couldn’t confirm/, code)
  }
  assert.equal((await requestDraft(lead, false, answer(viewOnly, 403))).text, ACCESS_WORDS.forbidden)
  // control: a code nobody wrote words for is still unknown
  assert.match((await requestDraft(lead, false, answer({ code: 'something_new' }, 422))).text, /couldn’t confirm/)
})
