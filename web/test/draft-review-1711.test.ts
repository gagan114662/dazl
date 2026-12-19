import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { hasDraftPlaceholder, requestDraft } from '../lib/outreach/draft-feedback.ts'
import { copyOutWords } from '../lib/outreach/copy-out-text.ts'

const lead = 'a'.repeat(24)
const id = 'b'.repeat(24)
const body = (v: unknown, status = 200) => Response.json(v, { status })
test('draft review on the real owner-scoped PATCH route with a disposable SQLite store', () => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs', '--test', './test/helpers/draft-review-1711-runtime.mts'],
  { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 90000 })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('unresolved template fields are flagged and ordinary punctuation remains valid', () => {
  for (const value of ['{company}', '{first_name}', '{{ First Name }}', '{{company_name}}']) {
    assert.ok(hasDraftPlaceholder(value, 'Text'))
    assert.ok(hasDraftPlaceholder('Subject', value))
  }
  assert.ok(!hasDraftPlaceholder('A proposal', 'We work on {a, b, c} and JSON files.'))
})

test('draft creation requires a receipt and never relays a proxy response or an untrusted URL', async () => {
  for (const response of [new Response('bad-proxy'), body({ ok: true }), body({ id: 'bad-proxy' }), body({ error: 'bad-proxy', code: 'constructor' }, 400)]) {
    const result = await requestDraft(lead, false, async () => response)
    assert.equal(result.id, null)
    assert.doesNotMatch(result.text, /bad-proxy|Draft created/)
  }
  const refused = await requestDraft(lead, false, async () => body({ error: 'bad-proxy', code: 'seller_context_required', fix_href: '//unexpected.example' }, 422))
  assert.equal(refused.business, true)
  assert.match(refused.text, /company name in Business/)
  assert.doesNotMatch(JSON.stringify(refused), /bad-proxy|unexpected/)
  const offline = await requestDraft(lead, false, async () => { throw new Error('private-contact') })
  assert.equal(offline.id, null)
  assert.doesNotMatch(offline.text, /private-contact/)
})

test('an existing draft opens only for the requested lead, never a skipped or unrelated message', async () => {
  const seen: string[] = []
  const answer = await requestDraft(lead, false, async (_url, opts) => {
    seen.push(opts?.method ?? 'GET')
    return opts?.method === 'POST' ? body({ code: 'already_drafted' }, 409) : body({
      messages: [{ id: lead, lead_id: id, status: 'draft' }, { id: lead, lead_id: lead, status: 'skipped' }, { id, lead_id: lead, status: 'draft' }],
    })
  })
  assert.equal(answer.id, id)
  assert.deepEqual(seen, ['POST','GET'])
})

test('#1364 a test workspace restriction never labels a corporate address personal', async () => {
  const code = 'test_tenant_recipient'
  const answer = await requestDraft(lead, false, async () => body({ code }, 422))
  for (const text of [answer.text, copyOutWords(code)]) {
    assert.match(text, /approved test inbox/)
    assert.doesNotMatch(text, /personal|@/)
  }
})

test('Ready opens its exact lead, the invalid search page stays explicit, and reloading a deep-linked draft does not reopen the editor', () => {
  const read = (path: string) => readFileSync(new URL('../app/app/' + path, import.meta.url), 'utf8')
  assert.match(read('leads/checked/checked-client.tsx'), /&lead=\$\{encodeURIComponent\(c\.lead_id\)\}/)
  const leads = read('leads/leads-client.tsx')
  assert.match(leads, /setShowSeen\(true\)/)
  assert.match(leads, /Search not found/)
  assert.match(leads, /href="\/app\/business">Open Business/)
  const editor = read('outreach/outreach-client.tsx')
  assert.match(editor, /opened\.current !== requested/)
  assert.match(editor, /opened\.current = requested/)
  assert.match(editor, /onClick=\{\(\) => act\(m.id, 'undo_approval', m.approval_revision\)/)
})

test('#1711 both editor entry points pin the displayed revision and status and lock typing during save', () => {
  const ui = readFileSync(new URL('../app/app/outreach/outreach-client.tsx', import.meta.url), 'utf8')
  assert.match(ui, /draftEdit\(draft\)/)
  assert.match(ui, /draftEdit\(m\)/)
  assert.match(ui, /words_rev: m\.draft_revision/)
  assert.match(ui, /reviewed_status: m\.status/)
  assert.match(ui, /needsReview \? msgs\.find.*draft_revision/)
  assert.match(ui, /words_rev: reviewed/)
  assert.match(ui, /'approved' \? m\.send_hold/)
  assert.match(ui, /lead_quarantined: 'You rejected this lead/)
  assert.match(ui, /unavailable = placeholder \|\| !!hold/)
  assert.match(ui, /<input [^>]*disabled=\{!!busy\[m\.id\]\}/)
  assert.match(ui, /<textarea [^>]*disabled=\{!!busy\[m\.id\]\}/)
})
