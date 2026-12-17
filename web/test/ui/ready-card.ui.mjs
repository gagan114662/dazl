// The old checklist was retired. A seller without a website is ready to search once the saved offer has loaded.
import assert from 'node:assert/strict'
import { checkHome } from './signed-home-check.mjs'

await checkHome([1280, 390], async ({ page, visit, state, writes, shot }) => {
  let release
  const slow = new Promise(resolve => { release = resolve })
  state.profile.buyer = { summary:'Owners of independent practices in Leeds' }
  state.read = async () => { await slow; return { json: state.profile } }
  const reading = page.waitForRequest(r => new URL(r.url()).pathname === '/api/settings/profile')
  const loading = visit()
  const form = page.getByTestId('app-search-start')
  const start = form.getByRole('button', { name: 'Start search' })
  const field = form.getByLabel('Who do you want to reach?')
  try {
    await reading
    await field.fill('Independent practices')
    assert.ok(await start.isDisabled(), 'no submission until the saved business loads')
  } finally { release() }
  await loading
  assert.equal(await form.locator('textarea,input').count(), 1)
  assert.equal(await field.inputValue(), 'Independent practices')
  assert.equal(await page.locator('[data-testid=journey],[data-testid=ready-card],[data-testid=setup-details],[data-testid=home-results]').count(), 0)
  assert.ok(await start.isEnabled())
  assert.equal(await field.getAttribute('placeholder'),'Try “Owners of independent practices in Leeds”')
  assert.equal(await form.locator('.search-offer').getAttribute('href'),'/app/settings#account')
  assert.deepEqual(writes, [])
  await shot('saved-without-site')
  state.scan = () => ({ status: 503, json: { error: 'unavailable' } })
  const refused = page.waitForResponse(r => new URL(r.url()).pathname === '/api/scan' && r.status() === 503)
  await start.click()
  await refused
  assert.deepEqual(writes, [{ method:'POST', path: '/api/scan', data: { offer: state.profile.sells, query: 'Independent practices' } }])
  assert.equal(await field.inputValue(), 'Independent practices', 'a refusal keeps the search editable')
  const problem = form.locator('..').getByTestId('search-refused')
  await problem.waitFor()
  assert.ok((await problem.innerText()).trim())
  await shot('refused')
  assert.ok(await field.isEditable())
  await field.fill('Independent clinics')
  assert.ok(await start.isEnabled())
  const retry = page.waitForResponse(r => new URL(r.url()).pathname === '/api/scan' && r.status() === 503)
  await start.click()
  await retry
  assert.equal(writes.length, 2)
  assert.deepEqual(writes[1], { method:'POST', path:'/api/scan', data:{offer:state.profile.sells,query:'Independent clinics'} })
  state.scan = () => ({status:200, json:{}})
  await field.press('Control+Enter')
  const check = form.getByRole('link',{name:'Check Leads'})
  await check.waitFor()
  assert.equal(await check.getAttribute('href'),'/app/leads')
  await field.press('Control+Enter')
  assert.equal(await start.count(),0)
  assert.equal(writes.length,3,'unconfirmed starts cannot submit again by shortcut')
  assert.equal(await field.inputValue(),'Independent clinics')
})
