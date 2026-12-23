// Seller readiness now lives in Settings. Preserve explicit save, read-back and refusal checks at each preview width.
import assert from 'node:assert/strict'
import { checkHome } from './signed-home-check.mjs'

await checkHome(process.env.WIDTH ? [Number(process.env.WIDTH)] : [1280, 390], async ({ page, visit, state, writes, shot }) => {
  const panel = page.getByTestId('sells-panel')
  const offer = panel.getByLabel('What you sell')
  const avoid = panel.getByLabel("Don't approach")
  const save = panel.getByRole('button', { name: 'Save', exact: true })
  state.profile.skip_kinds = 'Existing customers'
  state.read = () => ({ status: 503, json: { error: 'unavailable' } })
  await visit('/app/settings#account')
  await panel.waitFor()
  const retry = panel.getByRole('button', { name: 'Try again' })
  await retry.waitFor()
  assert.ok(await offer.isDisabled())
  assert.ok(await avoid.isDisabled())
  assert.equal(await save.count(), 0)
  state.read = () => ({ json: { sells: state.profile.sells } })
  const partial = page.waitForResponse(r => new URL(r.url()).pathname === '/api/settings/profile')
  await retry.click()
  await partial
  await retry.waitFor()
  assert.ok(await avoid.isDisabled(), 'a missing exclusion list cannot be cleared by accident')
  state.read = () => ({ json: state.profile })
  await retry.click()
  await save.waitFor()
  assert.equal(await offer.inputValue(), state.profile.sells)
  assert.equal(await avoid.inputValue(), state.profile.skip_kinds)
  assert.deepEqual(writes, [])
  const changed = 'Training for managers'
  await offer.fill(changed)
  await avoid.fill('  Existing   customers and partners ')
  const status = panel.getByRole('status')
  state.save = () => ({ status: 403, json: { error: 'forbidden' } })
  await save.click()
  await status.filter({ hasText: /permission/ }).waitFor()
  assert.equal(await offer.inputValue(), changed)
  await shot('forbidden')
  state.save = data => { state.profile.sells = data.sells; return { json: { ok:true } } }
  await save.click()
  await status.filter({ hasText: /Could not confirm/ }).waitFor()
  assert.equal(await offer.inputValue(), changed)
  state.save = data => { Object.assign(state.profile, data); return { json: { ok: true } } }
  await save.click()
  await status.filter({ hasText: /^Saved\.$/ }).waitFor()
  const saved = { sells: changed, skip_kinds: 'Existing customers and partners' }
  assert.deepEqual(writes, Array.from({length:3}, () => ({method:'POST',path:'/api/settings/profile', data:saved})))
  await page.reload({ waitUntil:'networkidle' })
  assert.equal(await offer.inputValue(), changed)
  assert.equal(await avoid.inputValue(), saved.skip_kinds)
  await shot('persisted')
  await visit()
  assert.ok(await page.getByRole('button',{name:'Start search'}).isEnabled())
  assert.equal(await page.getByTestId('setup-details').count(), 0)
  assert.equal(writes.length, 3, 'saving and reloading never starts a search or sends a message')
})
