// Refs #902: the follow-up Settings and Leads actions must recover from a failed request without replaying it.
// Local production build, temporary workspace, and browser-intercepted API requests. Run with Playwright on NODE_PATH.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { loadPlaywright, newContext, startServer } from '../smoke/harness.mjs'

const settings = '/app/settings'
const leads = '/app/leads'
const at = 1_798_000_000
const email = 'smoke@example.test'
const csv = '/api/scan/csv'
const commenters = '/api/scan/commenters'
const batchId = '460ecd67dd1cc5df9a739c59'
const pendingCsvRow = { domain: 'example.com', status: 'pending', job_id: null, leads: null, error: null, note: null }
const csvBatch = { batch_id: batchId, total: 1, note: null, created_at: at, counts: { pending: 1 }, rows: [pendingCsvRow] }
const resumedCsvBatch = { ...csvBatch, counts: { queued: 1 }, rows: [{ ...pendingCsvRow, status: 'queued', job_id: '041d103eb72c6e8ac65ad9f0', leads: 0 }], quota_stop: false }
const commentBatch = { batch_id: batchId, total: 1, note: null, job_id: null, context: 'Commented on my post about CRM switching costs', rows: [] }
const commentCsv = 'profile_url\nhttps://www.linkedin.com/in/import-test-profile-42'
const personal = { tenant: 'smoke-user', tables: {}, always_retained: [], deletion: null, can_delete: true, deletion_available: true, workspace_kind: 'personal' }
const team = { ...personal, tenant: 'team-workspace', workspace_kind: 'team', workspace_name: 'Editorial workspace' }
const current = { tenant_id: personal.tenant, name: 'Personal workspace', kind: 'personal', role: 'owner' }
const reddit = { platform: 'reddit', allowed: true, supported: true, consent: true, connected: true, enabled: true, last4: '1234', high_risk: true }
const autopilotState = { enabled: true, paused: false, pause_reason: null, consent_current: true, daily_cap: 20 }
const response = {
  '/api/auth/email': { email, verified: false, google: false },
  '/api/auth/reauth': { fresh: false, fresh_until: at, method: 'password' },
  '/api/settings/profile': { timezone: 'America/Toronto' },
  '/api/workspace': { current, you: { id: personal.tenant }, workspaces: [current, { ...current, tenant_id: team.tenant, name: team.workspace_name, kind: 'team' }] },
  '/api/workspace/members': { members: [{ member_id: personal.tenant, email, name: null, role: 'owner' }] },
  '/api/workspace/invitations': { invitations: [] },
  '/api/auth/sessions': { sessions: [{ public_id: 'current', created_at: at, last_seen_at: at, device: 'Chrome on Linux', current: true }, { public_id: 'other', created_at: at, last_seen_at: at, device: 'Safari on macOS', current: false }] },
  '/api/tenant/lifecycle': team,
  '/api/outreach/autopilot': {
    available: false,
    state: autopilotState,
    consent: { version: '2026-10-20', text: ['dazl will email leads for you from your own Gmail without asking you first, within the daily limits you set, after the first sends have been approved by you.'] },
    warmup: 10,
    max_daily: 50,
    audit: [],
  },
  '/api/settings/advanced': { available: true, version: 'v1', platforms: [reddit] },
  '/api/settings/calcom': { configured: false, can_configure: true, secret: null, webhook_url: 'https://example.test/api/webhooks/calcom', bookings: [], now: at },
  '/api/usage': { plan: 'pro' },
  '/api/monitors': { monitors: [] },
  [`${csv}/${batchId}`]: csvBatch,
  [commenters]: { batch: commentBatch },
  [`${commenters}/${batchId}`]: commentBatch,
}
const changedEmail = 'new-address@example.test'
const inviteEmail = 'teammate@example.test'
const confirmationUnavailable = 'Email delivery is not available. Try again later.'
const batchReceipt = { batch_id: batchId, accepted: 1, queued: 0, overflow: 0, invalid: [], max_domains: 50, quota_stop: true }
const commentReceipt = { batch_id: batchId, accepted: 1, overflow: 0, invalid: [], max_profiles: 100, mode: 'csv' }
const deleted = { ok: true, state: 'completed', workspace_kind: 'personal', retained: null, suppressions: 'retain' }
const deletionStepError = 'A deletion step failed before completing. Nothing half-applied: press again to resume it, and contact support if it keeps failing.'
const button = (where, name) => where.getByRole('button', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') })
const card = (page, heading) => page.locator('.card').filter({ has: page.getByRole('heading', { name: heading, exact: true }) }).last()
const drawer = (page, name) => page.locator('details').filter({ has: page.locator('summary').getByText(name, { exact: true }) }).last()
async function open(box) {
  await box.waitFor()
  if (!await box.evaluate(el => el.open)) await box.locator(':scope > summary').click()
}
async function openSources(page) {
  await open(page.getByTestId('play-settings'))
  await open(page.getByTestId('more-sources'))
}
async function checkEmailLayout(box, control, mobile) {
  const field = box.getByLabel('New email address')
  await field.waitFor()
  assert.equal(await field.getAttribute('placeholder'), 'New email address')
  assert.equal(await control.isEnabled(), false)
  const { row, input, button, rem, viewport } = await field.evaluate(el => {
    const row = el.parentElement
    const bounds = node => { const { left, right, top, bottom, width } = node.getBoundingClientRect(); return { left, right, top, bottom, width } }
    return { row: bounds(row), input: bounds(el), button: bounds(row.querySelector('button')), rem: parseFloat(getComputedStyle(document.documentElement).fontSize), viewport: innerWidth }
  })
  assert.ok(Math.abs(input.left - row.left) < 1)
  if (mobile) {
    assert.ok(row.left >= 0 && row.right <= viewport)
    assert.ok(input.bottom <= button.top)
    assert.ok(Math.abs(input.width - row.width) < 1)
    assert.ok(Math.abs(button.width - row.width) < 1)
  } else {
    assert.ok(Math.abs(input.top - button.top) < 1)
    assert.ok(input.right < button.left && Math.abs(button.right - row.right) < 1)
    assert.ok(input.width >= 12 * rem)
  }
}
const cases = [
  { id: 'confirmation-link', heading: 'Sign-in details', label: 'Send confirmation link', path: '/api/auth/email/send-verification', receipt: { ok: true, sent: true }, success: `We sent a link to ${email}. It works for up to 24 hours.` },
  { id: 'change-email', heading: 'Sign-in details', label: 'Change email', path: '/api/auth/email', receipt: { ok: true, message: `If ${changedEmail} can be used, we sent it a confirmation link. Your email changes when you open it.` }, success: /Your email changes when you open it/,
    prep: async box => { await box.getByLabel('New email address').fill(changedEmail) }, preserved: async box => assert.equal(await box.getByLabel('New email address').inputValue(), changedEmail) },
  { id: 'invite', heading: 'Team', section: 'account', label: 'Invite', path: '/api/workspace/invitations', receipt: { id: 'invite', expires_at: at + 604_800, link: 'https://example.test/app/join#t=invitation' }, success: /Send this one-time link to them/,
    prep: async box => { await box.getByRole('textbox', { name: 'Teammate email' }).fill(inviteEmail) }, preserved: async box => assert.equal(await box.getByRole('textbox', { name: 'Teammate email' }).inputValue(), inviteEmail) },
  { id: 'switch-workspace', heading: 'Team', section: 'account', path: '/api/workspace/switch', receipt: { ok: true, tenant_id: team.tenant },
    control: box => box.getByLabel('Workspace', { exact: true }), act: field => field.selectOption(team.tenant), preserved: async box => assert.equal(await box.getByLabel('Workspace', { exact: true }).inputValue(), personal.tenant),
    change: state => { state['/api/workspace'].current = state['/api/workspace'].workspaces[1] },
    reload: true, success: /In Editorial workspace you can/,
    confirmed: async control => { await control.waitFor({ state: 'visible' }); assert.equal(await control.inputValue(), team.tenant) } },
  { id: 'confirm-identity', view: `${settings}?reauth=1`, heading: 'Confirm it is you', label: 'Confirm', path: '/api/auth/reauth', receipt: { ok: true, fresh_until: at + 3600 }, success: 'Confirmed for the next hour. Try that again.',
    prep: async box => { await box.getByPlaceholder('Your password').fill('disposable test password') }, preserved: async box => assert.equal(await box.getByPlaceholder('Your password').inputValue(), 'disposable test password') },
  { id: 'delete-workspace', heading: 'Your data', section: 'account', label: 'Delete this workspace', path: '/api/tenant/lifecycle/delete', receipt: { ...deleted, workspace_kind: 'team' }, success: 'Your account and other workspaces are unchanged.',
    prep: async box => { await box.getByLabel('Confirm deletion').fill(team.workspace_name) }, preserved: async box => assert.equal(await box.getByLabel('Confirm deletion').inputValue(), team.workspace_name) },
  { id: 'sign-out', dialog: 'Account deleted', section: 'account', label: 'Sign out', path: '/api/auth/signout', receipt: { ok: true }, end: '/',
    seed: state => { state['/api/tenant/lifecycle'] = personal }, prep: async (_box, page) => {
      const data = card(page, 'Your data'); await data.getByLabel('Confirm deletion').fill('DELETE'); await button(data, 'Delete this account').click()
    } },
  { id: 'autopilot', heading: 'Autopilot (email)', section: 'email', label: 'Clear that setting', path: '/api/outreach/autopilot', receipt: { ok: true, state: { ...autopilotState, enabled: false } }, gone: true,
    change: state => { state['/api/outreach/autopilot'].state.enabled = false } },
  { id: 'connector', section: 'tools', label: 'Turn off', path: '/api/settings/advanced', receipt: { ok: true }, success: 'Session ending in 1234, off',
    box: page => page.locator('#connectors .border-t').filter({ has: page.getByText('Reddit', { exact: true }) }), change: state => { state['/api/settings/advanced'].platforms[0].enabled = false } },
  { id: 'other-session', heading: 'Signed-in devices', section: 'account', label: 'Sign out', path: '/api/auth/sessions', method: 'DELETE', receipt: { ok: true }, success: 'Signed out.', gone: true,
    change: state => { state['/api/auth/sessions'].sessions.pop() } },
  { id: 'sessions', heading: 'Signed-in devices', section: 'account', label: 'Sign out everywhere else', path: '/api/auth/sessions/revoke-all', receipt: { ok: true, revoked: 1 }, success: 'Signed out everywhere else.',
    change: state => { state['/api/auth/sessions'].sessions.pop() } },
  { id: 'calcom', heading: 'Cal.com bookings', section: 'tools', label: 'Set up the webhook', path: '/api/settings/calcom', receipt: { ok: true, secret: 'fixture-only' }, success: 'Secret ready - paste it into your Cal.com webhook.',
    change: state => { Object.assign(state['/api/settings/calcom'], { configured: true, secret: 'fixture-only' }) } },
  { id: 'import-csv', view: leads, summary: 'Bulk import company domains (Pro)', path: csv, receipt: batchReceipt, success: /1 domain imported/,
    control: box => box.locator('input[type="file"]'), act: field => field.setInputFiles({ name: 'domains.csv', mimeType: 'text/csv', buffer: Buffer.from('example.com\n') }),
    retry: box => button(box, 'Retry import').click(), preserved: async box => assert.equal(await box.locator('input[type="file"]').evaluate(el => el.files?.[0]?.name), 'domains.csv') },
  { id: 'resume-csv', view: leads, summary: 'Bulk import company domains (Pro)', label: 'Resume', path: `${csv}/${batchId}`, receipt: resumedCsvBatch, success: /1 domains: 1 queued/,
    prep: async box => { await cases.find(c => c.id === 'import-csv').act(box.locator('input[type="file"]')) }, preserved: box => box.getByText('1 domains: 1 waiting').waitFor() },
  { id: 'import-commenters', view: leads, summary: 'Import post commenters (Pro)', label: 'Import', path: commenters, receipt: commentReceipt, success: /1 person imported/,
    prep: async box => { await box.locator('input[maxlength]').fill(commentBatch.context); await box.locator('textarea').fill(commentCsv) },
    preserved: async box => { assert.equal(await box.locator('input[maxlength]').inputValue(), commentBatch.context); assert.equal(await box.locator('textarea').inputValue(), commentCsv) } },
  { id: 'delete-commenters', view: leads, summary: 'Import post commenters (Pro)', label: 'Delete batch', path: `${commenters}/${batchId}`, method: 'DELETE', receipt: { ok: true }, success: /Batch deleted/, gone: true,
    preserved: box => box.getByText(`1 imported: ${commentBatch.context}`).waitFor() },
]

const modes = ['offline', 'gateway', 'malformed']
const outcomes = {
  'confirmation-link': 'the confirmation link was sent', 'change-email': 'the email change was requested',
  invite: 'the invitation was created', 'switch-workspace': 'the workspace switched', 'confirm-identity': 'your sign-in was confirmed',
  'delete-workspace': 'deletion went through', 'sign-out': 'you were signed out', autopilot: 'the autopilot setting changed',
  connector: 'the connector changed', 'other-session': 'the device was signed out', sessions: 'the devices were signed out',
  calcom: 'the webhook secret changed', 'import-csv': 'the file was imported', 'resume-csv': 'the import resumed',
  'import-commenters': 'the commenters were imported', 'delete-commenters': 'the batch was deleted',
}
const reimport = 'This batch cannot be resumed. Re-import the file to run the remaining domains.'
const end = 'Check the current state before trying again.'
const error = {
  offline: what => `The connection was interrupted. Could not confirm whether ${what}. ${end}`,
  gateway: what => `Could not confirm whether ${what} (error 502). ${end}`,
  malformed: what => `Dazl returned an unexpected response. Could not confirm whether ${what}. ${end}`,
  mail: () => confirmationUnavailable,
}
const shots = process.env.SHOTS
if (shots) mkdirSync(shots, { recursive: true })
const { chromium } = loadPlaywright()
const server = await startServer()
let browser
let failed = 0
const widths = [390, 1280]
try {
  browser = await chromium.launch()
  for (const width of widths) {
    const ctx = await newContext(browser, server)
    let state, scenario, failure, writes, blockEmailRead, sent, holdWrite
    await ctx.route('**/api/**', async route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname, method = req.method()
      if (url.origin !== server.base) return route.abort()
      if (method === 'GET') {
        if (blockEmailRead && path === '/api/auth/email') return route.abort('connectionreset')
        return path in state ? route.fulfill({ json: state[path] }) : route.fulfill({ status: 404, json: { error: 'Not found' } })
      }
      if (scenario?.id === 'sign-out' && path === '/api/tenant/lifecycle/delete') return route.fulfill({ json: deleted })
      if (scenario?.id === 'resume-csv' && path === csv) return route.fulfill({ status: 202, json: batchReceipt })
      if (path !== scenario?.path || method !== (scenario.method ?? 'POST')) return route.fulfill({ status: 405, json: { error: 'Unexpected write' } })
      writes += 1
      sent?.push(req.postDataJSON())
      if (holdWrite) await holdWrite
      if (failure === 'pro-only') return route.fulfill({ status: 402, json: { error: 'pro_only' } })
      if (failure === 'offline') return route.abort('connectionreset')
      if (failure === 'gateway') return route.fulfill({ status: 502, contentType: 'text/html', body: '<title>502 Bad Gateway</title><h1>502 Bad Gateway</h1>' })
      if (failure === 'malformed') return route.fulfill({ json: ({
        invite: { id: 'invite' }, calcom: { ok: true }, 'delete-workspace': { ...deleted, workspace_kind: 'unknown' },
        'import-csv': { ...batchReceipt, overflow: 1, max_domains: null }, 'import-commenters': { ...commentReceipt, batch_id: null },
      })[scenario.id] ?? null })
      if (failure === 'resume-refused') return route.fulfill({ status: 409, json: { error: 'batch_budget_unknown', message: reimport } })
      if (failure === 'connector-gone') return route.fulfill({ json: { ok: false } })
      if (failure === 'forbidden') return route.fulfill({ status: 403, json: { error: 'forbidden', needs: 'operate' } })
      if (failure === 'batch-gone') return route.fulfill({ status: 404, json: { error: 'Not found' } })
      if (failure === 'deletion-stopped' || failure === 'deletion-partial') {
        const step = failure === 'deletion-stopped' ? 'requested' : 'erased'
        state['/api/tenant/lifecycle'].deletion = { state: step, requested_at: at, requested_by: `user:${personal.tenant}`, policy: { suppressions: 'retain' }, retained: null, completed_at: null }
        return failure === 'deletion-stopped'
          ? route.fulfill({ status: 409, json: { ok: false, error: deletionStepError, state: step } })
          : route.fulfill({ json: { ...scenario.receipt, state: step } })
      }
      if (failure === 'device-gone') { scenario.change(state); return route.fulfill({ status: 404, json: { error: 'not_found' } }) }
      if (failure === 'mail') return route.fulfill({ status: 503, json: { error: confirmationUnavailable } })
      scenario.change?.(state)
      return route.fulfill({ json: scenario.receipt })
    })
    const page = await ctx.newPage()
    await page.setViewportSize({ width, height: 900 })
    page.setDefaultTimeout(2500)
    const exceptions = []
    page.on('pageerror', e => exceptions.push(e.message))
    async function check(name, run, box) {
      try { await run(); console.log(`PASS ${width}px ${name}`) }
      catch (e) { failed++; console.error(`FAIL ${width}px ${name}: ${String(e.message).split('Call log:')[0].trim()}${exceptions.length ? `; uncaught: ${exceptions.join('; ')}` : ''}`) }
      finally {
        if (shots && box) {
          const target = box()
          if (await target.isVisible()) await target.screenshot({ path: join(shots, `${name}-${width}.png`) })
          else await page.screenshot({ path: join(shots, `${name}-${width}.png`) })
        }
      }
    }
    state = structuredClone(response)
    blockEmailRead = true
    await page.goto(server.base + settings)
    const account = card(page, 'Sign-in details')
    await check('account-read', async () => {
      await account.getByText('Could not load your sign-in details. Check your connection.').waitFor()
    }, () => account)
    blockEmailRead = false
    await check('account-read-retry', async () => {
      await button(account, 'Try again').click()
      await account.getByText(`${email} · not confirmed yet`).waitFor()
    })
    for (scenario of cases) {
      state = structuredClone(response); scenario.seed?.(state); failure = null; writes = 0; sent = []; exceptions.length = 0
      const view = new URL(scenario.view ?? settings, server.base)
      await page.goto(view.href)
      if (scenario.section) await open(page.getByTestId(`settings-more-${scenario.section}`))
      if (scenario.view === leads) await openSources(page)
      const box = scenario.box?.(page) ?? (scenario.dialog ? page.getByRole('dialog', { name: scenario.dialog }) : scenario.summary ? drawer(page, scenario.summary) : card(page, scenario.heading))
      if (scenario.summary) await open(box)
      const control = scenario.control?.(box) ?? button(box, scenario.label)
      // #674: the field and button need separate full-width rows on phones without changing the desktop row.
      if (scenario.id === 'change-email') await check('change-email-layout', () => checkEmailLayout(box, control, width === 390))
      await scenario.prep?.(box, page)
      const act = () => scenario.act ? scenario.act(control) : control.click()
      const activeModes = scenario.id === 'confirmation-link' ? [...modes, 'mail'] : modes
      for (const [index, mode] of activeModes.entries()) {
        failure = mode
        const before = writes
        await check(`${scenario.id}-${failure}`, async () => {
          if (scenario.id === 'change-email' && failure === 'offline') {
            let release
            holdWrite = new Promise(resolve => { release = resolve })
            try {
              await act()
              await control.and(box.locator('button:disabled')).waitFor()
            } finally { release(); holdWrite = null }
          } else if (index && scenario.retry) await scenario.retry(box)
          else await act()
          const message = box.getByText(error[failure](outcomes[scenario.id]), { exact: true })
          await message.waitFor()
          assert.equal(await control.isEnabled(), true)
          await scenario.preserved?.(box)
          assert.equal(new URL(page.url()).pathname, view.pathname)
          assert.equal(writes, before + 1)
          if (scenario.id === 'import-csv') assert.deepEqual(sent.at(-1), { csv: 'example.com\n' })
          assert.deepEqual(exceptions, [])
          await message.scrollIntoViewIfNeeded()
        }, failure === 'offline' ? () => box : null)
        // A broken baseline action can leave the button disabled or leave the page; don't try to click it again.
        if (!await control.isEnabled({ timeout: 500 }).catch(() => false)) break
      }
      if (!await control.isEnabled({ timeout: 500 }).catch(() => false)) continue
      const refusal = {
        connector: ['connector-gone', 'The connector did not change. Reload Settings to see whether it is still set up.'],
        'resume-csv': ['resume-refused', reimport],
        'import-csv': ['forbidden', 'Your role cannot do that.'],
      }[scenario.id]
      if (refusal) {
        failure = refusal[0]
        await check(`${scenario.id}-${failure}`, async () => {
          const before = writes
          if (scenario.retry) await scenario.retry(box)
          else await act()
          await box.getByText(refusal[1], { exact: true }).waitFor()
          await scenario.preserved?.(box)
          assert.equal(await control.isEnabled(), true)
          assert.equal(writes, before + 1)
        })
      }
      failure = null
      await check(`${scenario.id}-retry`, async () => {
        const before = writes
        if (scenario.reload) {
          await Promise.all([
            page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame() && frame.url() === view.href }),
            act(),
          ])
          await open(page.getByTestId(`settings-more-${scenario.section}`))
        } else if (scenario.retry) await scenario.retry(box)
        else await act()
        if (scenario.end) await page.waitForURL(u => u.pathname === scenario.end)
        if (scenario.success) await page.getByText(scenario.success, { exact: true }).waitFor()
        await scenario.confirmed?.(control)
        if (scenario.gone) await control.waitFor({ state: 'hidden' })
        assert.equal(writes, before + 1)
        assert.deepEqual(exceptions, [])
      })
      if (scenario.id === 'import-csv') {
        await check('import-csv-reselect-edited-file', async () => {
          const before = writes
          failure = 'offline'
          await act()
          await box.getByText(error.offline(outcomes[scenario.id]), { exact: true }).waitFor()
          const [chooser] = await Promise.all([page.waitForEvent('filechooser'), control.click()])
          assert.equal(await control.evaluate(el => el.files.length), 0)
          failure = null
          await chooser.setFiles({ name: 'domains.csv', mimeType: 'text/csv', buffer: Buffer.from('example.org\n') })
          await box.getByText(scenario.success).waitFor()
          assert.equal(writes, before + 2)
          assert.deepEqual(sent.at(-1), { csv: 'example.org\n' })
        })
      }
      if (scenario.id === 'delete-workspace') {
        for (const [mode, message] of [
          ['deletion-stopped', `${deletionStepError} (at "requested"; press again to resume)`],
          ['deletion-partial', 'Deletion is at "erased" - press again to resume it.'],
        ]) {
          state = structuredClone(response)
          failure = mode
          await page.goto(view.href)
          await open(page.getByTestId(`settings-more-${scenario.section}`))
          await scenario.prep(box, page)
          await check(mode, async () => {
            const before = writes
            await act()
            await box.getByText(message, { exact: true }).waitFor()
            await button(box, 'Resume deletion').and(box.locator('button:enabled')).waitFor()
            assert.equal(await page.getByRole('dialog', { name: 'Workspace deleted' }).isVisible(), false)
            assert.equal(writes, before + 1)
          })
        }
      }
      const missing = {
        'other-session': ['device-gone', 'That device is no longer signed in.'],
        'delete-commenters': ['batch-gone', 'That batch is no longer available in this workspace.'],
      }[scenario.id]
      if (missing) {
        state = structuredClone(response)
        failure = missing[0]
        await page.goto(view.href)
        if (scenario.section) await open(page.getByTestId(`settings-more-${scenario.section}`))
        if (scenario.view === leads) { await openSources(page); await open(box) }
        await check(failure, async () => {
          const before = writes
          await act()
          await box.getByText(missing[1], { exact: true }).waitFor()
          await control.waitFor({ state: 'hidden' })
          assert.equal(writes, before + 1)
        })
      }
    }
    // QA #2: an upgrade is only offered when the server says plans can be bought.
    for (const billing of [false, true]) {
      const note = billing ? 'Upgrade in Settings.' : 'Pro is not on sale during the beta.'
      const mode = billing ? 'billing-on' : 'billing-off'
      await check(`more-sources-${mode}`, async () => {
        state = structuredClone(response)
        state['/api/usage'] = { plan: 'free', billing_available: billing }
        await page.goto(server.base + leads)
        await openSources(page)
        const source = page.getByTestId('pro-sources-note')
        await source.waitFor()
        assert.equal(await source.textContent(), `Bulk domain import and post-commenter import are on the Pro plan. ${note}`)
        const links = source.getByRole('link')
        assert.equal(await links.count(), billing ? 1 : 0)
        if (billing) assert.equal(await links.getAttribute('href'), '/app/settings#plan')
      })
      for (const id of ['import-csv', 'resume-csv', 'import-commenters']) {
        await check(`${id}-pro-only-${mode}`, async () => {
          scenario = cases.find(c => c.id === id)
          state = structuredClone(response)
          state['/api/usage'] = { plan: 'pro', billing_available: billing }
          writes = 0; sent = []; failure = null; exceptions.length = 0
          await page.goto(server.base + leads)
          await openSources(page)
          const box = drawer(page, scenario.summary)
          await open(box)
          await scenario.prep?.(box, page)
          const control = scenario.control?.(box) ?? button(box, scenario.label)
          failure = 'pro-only'
          if (scenario.act) await scenario.act(control)
          else await control.click()
          const prefix = id === 'import-commenters' ? 'Commenter import' : 'Bulk import'
          await box.getByText(`${prefix} is a Pro feature. ${note}`, { exact: true }).waitFor()
          assert.equal(await control.isEnabled(), true)
          await scenario.preserved?.(box)
          assert.equal(writes, 1)
          assert.deepEqual(exceptions, [])
        })
      }
    }
    await ctx.close()
  }
} finally { await browser?.close(); server.stop() }
assert.equal(failed, 0, 'Settings and Leads action recovery checks failed')
