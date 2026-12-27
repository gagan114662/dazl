import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
const load = (path, dependencies, globals = {}) => {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8')
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  vm.runInNewContext(output, { exports, require: name => {
    if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`)
    return dependencies[name]
  }, process: { env: {} }, console, Error, ...globals, setTimeout: () => { throw new Error('Unexpected automatic recheck') }, clearTimeout() {} })
  return exports
}
class CrmPushError extends Error { outcome = 'unknown' }
function route(provider, outcome = 'unknown', unknownMessage) {
  const calls = []
  const lead = { id: 'lead-1', scan_job_id: 'job-1', company: 'Example', name: 'Owner' }
  const record = name => (...args) => { calls.push({ name, args }); return true }
  const crm = {
    CrmPushError, getCrmConfig: () => ({ provider }), crmDestination: cfg => cfg.provider,
    claimPush: () => { calls.push({ name: 'claim' }); return { attemptId: 'attempt-1' } },
    readCrmAccount: async () => '96',
    finishClaim: record('finish'), auditPush: record('auditPush'), resolveClaim: record('resolve'),
    claimState: () => ({ state: 'unknown', externalId: null }), claimStates: () => ({}), standingText: () => '', reclaimPush: () => null,
    disconnectCrm() {}, saveCrmConfig() {},
    syncLead: async () => { calls.push({ name: 'push' }); if (outcome === 'unknown') throw new CrmPushError(unknownMessage ?? (provider === 'webhook' ? 'Webhook answered with a redirect; delivery is uncertain' : 'CRM delivery is uncertain')); return { message: 'Sent', externalId: null, result: provider === 'webhook' ? 'sent' : 'created' } },
  }
  const api = load('../app/api/crm/route.ts', {
    'next/server': { NextResponse: { json: (body, options = {}) => ({ body, status: options.status ?? 200 }) } },
    '@/lib/scan/service': { requireUser: async () => ({ tenantId: 'tenant-1' }), getScanDb: () => ({ prepare: () => ({ get: () => lead }) }) },
    '@/lib/crm/index': crm, '@/lib/net/public-fetch': {}, '@/lib/same-origin': { sameOriginJson: () => true },
    '@/lib/ops/errors': { captureError() {} }, '@/lib/ops/request-log': { requestIdOf: () => 'request-1' },
    '@/lib/rate-limit': { rateLimit: async () => ({ ok: true }) }, '@/lib/audit-route': { audit: async () => {} },
    '@/lib/workspace-access': { denied: () => null, stale: () => null },
  })
  return { calls, post: body => api.POST({ json: async () => ({ lead_id: 'lead-1', ...body }) }) }
}
function component(replies, props = {}) {
  // Exact component, controlled React hook lifecycle and HTTP boundary. No network, providers or timers.
  let state, cursor = 0
  const refs = []
  const requests = []
  const hooks = {
    useState: initial => { state ??= initial; return [state, value => { state = value }] },
    useRef: initial => { const index = cursor++; refs[index] ??= { current: initial }; return refs[index] },
    useEffect: effect => { effect() },
    useCallback: callback => callback,
  }
  const api = load('../app/app/leads/crm-push.tsx', {
    react: hooks, 'react/jsx-runtime': require('react/jsx-runtime'),
  }, {
    fetch: async (_url, init) => { requests.push(JSON.parse(init.body)); const reply = replies.shift(); assert.ok(reply, 'unexpected POST'); if (reply.lost) throw new TypeError('fetch failed'); return { ok: reply.status < 400, json: async () => reply.body } },
    FormData: class { constructor(form) { this.form = form } get(name) { return this.form[name] ?? null } },
  })
  // The loader takes fetch as a dependency-free global, with no fallback to a real network.
  const render = () => { cursor = 0; return api.CrmPush({ leadId: 'lead-1', ...props }) }
  return { render, requests, get state() { return state }, async click(label) {
    const find = node => {
      if (!node || typeof node !== 'object') return null
      if (node.type === 'button' && node.props.children === label) return node
      const children = node.props?.children
      return (Array.isArray(children) ? children.flat(Infinity) : [children]).map(find).find(Boolean)
    }
    const button = find(render()); assert.ok(button, label)
    await button.props.onClick(); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve))
  }, async confirm(accountId) {
    const form = render()
    assert.equal(form.type, 'form')
    form.props.onSubmit({ preventDefault() {}, currentTarget: { account_id: accountId } })
    await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve))
  } }
}
test('webhook UNKNOWN route result renders check-endpoint guidance, no native resolution or retry', async () => {
  const api = route('webhook')
  const reply = await api.post({ action: 'push' })
  assert.equal(reply.status, 502); assert.equal(reply.body.outcome, 'unknown'); assert.equal(reply.body.resolution, 'webhook_endpoint')
  assert.deepEqual(api.calls.map(x => x.name), ['push', 'auditPush'])
  const refused = await api.post({ action: 'resolve', created: false }); assert.equal(refused.status, 409)
  assert.equal(api.calls.filter(x => x.name === 'resolve').length, 0)
  const ui = component([reply]); await ui.click('Push to CRM')
  const html = renderToStaticMarkup(ui.render())
  assert.match(html, /delivery is uncertain/); assert.match(html, /original webhook endpoint/); assert.match(html, /final address/)
  assert.doesNotMatch(html, /<button|It is in my CRM|It is not there|Try again|Check again/)
  assert.equal(ui.state.kind, 'webhook_unknown'); assert.deepEqual(ui.requests, [{ action: 'push', lead_id: 'lead-1' }])
  await new Promise(resolve => setTimeout(resolve, 20)); ui.render(); assert.equal(ui.requests.length, 1)
  if (process.env.CRM_UNKNOWN_PREVIEW) { mkdirSync(process.env.CRM_UNKNOWN_PREVIEW, { recursive: true }); writeFileSync(`${process.env.CRM_UNKNOWN_PREVIEW}/webhook.html`, html) }
})
for (const provider of ['hubspot', 'pipedrive']) test(`${provider} UNKNOWN retains native claim and user resolution, without automatic retry`, async () => {
  const api = route(provider); const reply = await api.post({ action: 'push' })
  assert.equal(reply.body.outcome, 'unknown'); assert.equal(reply.body.resolution, undefined)
  assert.deepEqual(api.calls.map(x => x.name), ['claim', 'push', 'finish', 'auditPush'])
  const ui = component([reply, { status: 200, body: { ok: true } }]); await ui.click('Push to CRM')
  const html = renderToStaticMarkup(ui.render()); assert.match(html, /It is in my CRM/); assert.match(html, /It is not there/); assert.doesNotMatch(html, /Try again/)
  assert.equal(ui.requests.length, 1); await ui.click('It is in my CRM')
  assert.deepEqual(ui.requests.map(x => x.action), ['push', 'resolve']); assert.equal(ui.state.kind, 'done')
  const resolution = await api.post({ action: 'resolve', created: true }); assert.equal(resolution.status, 200)
  assert.equal(api.calls.filter(x => x.name === 'push').length, 1)
  if (process.env.CRM_UNKNOWN_PREVIEW) writeFileSync(`${process.env.CRM_UNKNOWN_PREVIEW}/${provider}.html`, html)
})
test('direct webhook success remains done with no native claim', async () => {
  const api = route('webhook', 'ok'); const reply = await api.post({ action: 'push' })
  assert.equal(reply.status, 200); assert.equal(reply.body.ok, true)
  const ui = component([reply]); await ui.click('Push to CRM'); assert.equal(ui.state.kind, 'done')
  assert.deepEqual(api.calls.map(x => x.name), ['push', 'auditPush'])
})

// This typed UNKNOWN is an upstream contract fixture, not a widening of transport-error classification.
test('non-redirect typed webhook UNKNOWN preserves its cause and never asserts a redirect', async () => {
  const cause = 'Webhook did not answer; delivery uncertain'
  const api = route('webhook', 'unknown', cause)
  const reply = await api.post({ action: 'push' })
  assert.equal(reply.status, 502)
  assert.equal(reply.body.outcome, 'unknown')
  assert.equal(reply.body.error, cause)
  assert.equal(reply.body.resolution, 'webhook_endpoint')
  const ui = component([reply]); await ui.click('Push to CRM')
  const html = renderToStaticMarkup(ui.render())
  assert.match(html, /Webhook did not answer; delivery uncertain/)
  assert.match(html, /If it redirected,/)
  assert.doesNotMatch(html, /answered with a redirect|was redirected|<button|It is in my CRM|It is not there|Try again|Check again/)
  assert.deepEqual(api.calls.map(x => x.name), ['push', 'auditPush'])
  assert.deepEqual(ui.requests, [{ action: 'push', lead_id: 'lead-1' }])
  await new Promise(resolve => setTimeout(resolve, 20)); ui.render(); assert.equal(ui.requests.length, 1)
})

// #365: a push whose answer never came back is unknown, not failed. The control never offers a second push for it.
test('#365 no answer from the server: "Result unknown, check your CRM", a read-only check, and never a second push', async () => {
  // the push and the status check both get no answer
  const ui = component([{ lost: true }, { lost: true }, { status: 200, body: { state: 'done', external_id: '1234', result: 'created', text: 'Created in HubSpot (record 1234)', tracked: true } }])
  await ui.click('Push to CRM')
  let html = renderToStaticMarkup(ui.render())
  assert.equal(ui.state.kind, 'lost'); assert.match(html, /Result unknown, check your CRM\./)
  assert.doesNotMatch(html, /Try again|Push to CRM|Push again|Could not reach the server/)
  assert.deepEqual(ui.requests.map(x => x.action), ['push', 'status'])
  // "Check again" only reads: the push did go through, and the card says what the CRM has
  await ui.click('Check again')
  html = renderToStaticMarkup(ui.render())
  assert.deepEqual(ui.requests.map(x => x.action), ['push', 'status', 'status'], 'one push in total')
  assert.equal(ui.state.kind, 'done'); assert.match(html, /Created in HubSpot \(record 1234\)/)
})

test('#365 no answer, and the server says the lead is still unknown or was never received', async () => {
  const unknown = component([{ lost: true }, { status: 200, body: { state: 'unknown', text: 'Result unknown, check your CRM. HubSpot did not answer; the contact may or may not have been created', tracked: true } }, { status: 200, body: { ok: true, result: 'already', already: true, message: 'Already in HubSpot (found contact 808)', external_id: '808' } }])
  await unknown.click('Push to CRM')
  let html = renderToStaticMarkup(unknown.render())
  assert.equal(unknown.state.kind, 'unknown'); assert.match(html, /Result unknown, check your CRM\. HubSpot did not answer/)
  assert.match(html, /Look it up, then push/); assert.match(html, /It is in my CRM/); assert.match(html, /It is not there/)
  // the retry is the server's lookup-first push; here it found the contact
  await unknown.click('Look it up, then push')
  html = renderToStaticMarkup(unknown.render())
  assert.equal(unknown.state.kind, 'done'); assert.match(html, /Already in HubSpot \(found contact 808\)/)
  // the request never reached the server: nothing is held, so pushing is offered again
  const never = component([{ lost: true }, { status: 200, body: { state: 'none', text: '', tracked: true } }])
  await never.click('Push to CRM')
  assert.equal(never.state.kind, 'idle'); assert.match(renderToStaticMarkup(never.render()), /did not create a record.*Push to CRM/)
  // a webhook keeps no record: the lead may have arrived, and no retry is offered
  const hook = component([{ lost: true }, { status: 200, body: { state: 'none', text: '', tracked: false } }])
  await hook.click('Push to CRM')
  assert.equal(hook.state.kind, 'webhook_unknown'); assert.doesNotMatch(renderToStaticMarkup(hook.render()), /<button/)
})

test('#365 the recorded result of the last push is on the card before anything is clicked', () => {
  const show = initial => renderToStaticMarkup(component([], { initial }).render())
  assert.match(show({ state: 'done', text: 'Updated in HubSpot (record 1234)' }), /Updated in HubSpot \(record 1234\).*Push again/)
  assert.match(show({ state: 'none', text: 'Not pushed: HubSpot 400: Property values were not valid: email' }), /role="status">Not pushed: HubSpot 400: Property values were not valid: email<.*Push to CRM/)
  const unknown = show({ state: 'unknown', text: 'Result unknown, check your CRM. HubSpot did not answer; the contact may or may not have been created' })
  assert.match(unknown, /Result unknown, check your CRM\. HubSpot did not answer/); assert.match(unknown, /It is in my CRM/)
  assert.doesNotMatch(unknown, /Result unknown, check your CRM\. Result unknown/)
  assert.match(show(undefined), /^<span data-testid="crm-push"><button[^>]*>Push to CRM<\/button><\/span>$/)
})

test('#365 a saved evidence warning shows in the lead card with accurate retry help', () => {
  const ui = component([], { initial: { state: 'done', text: 'Created in HubSpot (record 1234). The evidence note could not be confirmed. Push again to check it.' } })
  const html = renderToStaticMarkup(ui.render())
  assert.match(html, /evidence note could not be confirmed/)
  assert.match(html, /title="Refreshes dazl’s evidence.*leaves salesperson text and populated contact fields alone\."/)
  assert.match(html, />Push again<\/button>/)
  assert.deepEqual(ui.requests, [], 'loading the saved warning does not send anything')
})

test('#365 an older link asks for the original account before refreshing the saved record', async () => {
  const ui = component([
    { status: 409, body: { outcome: 'confirm_link', provider: 'pipedrive', external_id: '4321' } },
    { status: 409, body: { outcome: 'link_mismatch', error: 'The original account ID does not match the connected CRM. Nothing was changed.' } },
    { status: 200, body: { result: 'updated', message: 'Person updated in Pipedrive (person 4321)' } },
  ], { initial: { state: 'done', text: 'Created in Pipedrive (record 4321)' } })
  await ui.click('Push again')
  const form = renderToStaticMarkup(ui.render())
  assert.match(form, /record 4321.*Pipedrive account ID you used for the first push/)
  assert.match(form, /Original CRM account ID <input[^>]*required/)
  assert.deepEqual(ui.requests, [{ action: 'push', lead_id: 'lead-1' }], 'opening the confirmation does not submit it')
  if (process.env.CRM_UNKNOWN_PREVIEW) writeFileSync(`${process.env.CRM_UNKNOWN_PREVIEW}/legacy-link.html`, form)
  await ui.confirm('97')
  assert.match(renderToStaticMarkup(ui.render()), /does not match the connected CRM/)
  await ui.confirm('96')
  assert.deepEqual(ui.requests.map(r => r.confirm_link), [undefined, { provider: 'pipedrive', external_id: '4321', account_id: '97' }, { provider: 'pipedrive', external_id: '4321', account_id: '96' }])
  assert.match(renderToStaticMarkup(ui.render()), /Person updated in Pipedrive/)
})
