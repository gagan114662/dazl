// Home must distinguish a new account from a returning customer whose saved profile could not be read.
import assert from 'node:assert/strict'
import { checkHome } from './signed-home-check.mjs'

await checkHome([1280, 390], async ({ page, visit, state, writes, shot }) => {
  const form = page.getByTestId('app-search-start')
  const start = form.getByRole('button', { name: 'Send' })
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
  // #2552: a new account talks to dazl on Home, which offers the website setup as a link and never sends it there.
  state.read = () => ({json:{ sells: '', website: '' }})
  await visit()
  assert.equal(new URL(page.url()).pathname, '/app')
  await page.getByTestId('talk-log').getByText('Tell me what you sell and who you want to reach.', { exact: false }).waitFor()
  assert.ok(await start.isEnabled(), 'a new seller can say what it sells here')
  await page.getByRole('link', { name: 'Start from your website instead' }).click()
  await page.waitForURL('**/app/welcome')
  assert.equal(await page.locator('#welcome-form').getByRole('textbox', { name: 'Website or short introduction' }).count(), 1)
  await page.getByRole('button', { name: 'Skip for now' }).click()
  await page.waitForURL('**/app/settings#account')
  await page.getByTestId('sells-panel').waitFor()
  await visit()
  assert.equal(new URL(page.url()).pathname, '/app', 'skipping the setup does not lead back to it')
  await page.getByRole('link', { name: 'Start from your website instead' }).click()
  await page.waitForURL('**/app/welcome')
  await page.getByTestId('welcome-next').waitFor()
  assert.deepEqual(writes, [], 'no inference, save, send or search without an explicit request')
  await shot('welcome-return')
})
