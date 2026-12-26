// Home must distinguish a new account from a returning customer whose saved profile could not be read.
import assert from 'node:assert/strict'
import { checkHome } from './signed-home-check.mjs'

await checkHome([1280, 390], async ({ page, visit, state, writes, shot }) => {
  const form = page.getByTestId('app-search-start')
  const start = form.getByRole('button', { name: 'Start search' })
  for (const failure of [{ status:503, json:{error:'unavailable'} }, { json:{} }]) {
    state.read = () => failure
    await visit()
    assert.equal(new URL(page.url()).pathname, '/app', 'an unreadable profile is not a blank one')
    await form.getByRole('alert').waitFor()
    assert.ok(await start.isDisabled())
    await shot('profile-unread')
    let release
    const gate = new Promise(resolve => { release = resolve })
    const request = page.waitForRequest(r => new URL(r.url()).pathname === '/api/settings/profile' && r.method() === 'GET')
    state.read = async () => { await gate; return { json:state.profile } }
    try {
      await form.getByRole('button', { name:'Try again' }).click()
      await request
      assert.ok(await start.isDisabled(), 'retry has not received a profile yet')
    } finally { release() }
    await page.waitForFunction(() => !document.querySelector('#new-search button')?.disabled)
    assert.ok(await start.isEnabled())
    assert.equal(await form.getByRole('alert').count(), 0)
  }
  state.read = () => ({json:{ workspace_id: state.profile.workspace_id, sells: '', website: '' }})
  await visit()
  await page.waitForURL('**/app/welcome')
  assert.equal(await page.locator('#welcome-form').getByRole('textbox', { name: 'What you sell and who to find, or your website', exact: true }).count(), 1)
  await page.getByRole('button', { name: 'Skip for now' }).click()
  await page.waitForURL('**/app/settings#account')
  await page.getByTestId('sells-panel').waitFor()
  await visit()
  await page.getByTestId('needs-offer').waitFor()
  assert.ok(await start.isDisabled())
  await page.getByRole('link',{ name:'Set it up' }).click()
  await page.waitForURL('**/app/welcome')
  await page.getByTestId('welcome-next').waitFor()
  assert.deepEqual(writes, [], 'no inference, save, send or search without an explicit request')
  await shot('welcome-return')
})
