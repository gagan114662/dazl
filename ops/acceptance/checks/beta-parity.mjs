// Read-only web release acceptance. No sign-in, scan, provider call or billing action.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { verdict } from '../../health-smoke.mjs'

export async function verifyParity(base, sha, request = fetch) {
  // Before the switch a release is checked on staging alone; after it, on both sites.
  const staging = 'https://staging.dazl.ai'
  assert.ok(base === 'https://dazl.ai' || base === staging, 'expected the production or staging origin')
  assert.match(sha || '', /^[0-9a-f]{40}$/, 'expected a full commit')
  const getPage = (url, redirect = 'error') => request(url, {
    cache: 'no-store', credentials: 'omit', redirect, signal: AbortSignal.timeout(15000),
  })
  const get = async url => {
    const response = await getPage(url)
    const { origin, pathname } = new URL(url)
    assert.equal(response.status, 200, 'unexpected HTTP status for ' + origin + pathname)
    return response
  }
  const origins = base === staging ? [staging] : [staging, base]
  const verifyHealth = async origin => {
    const response = await get(origin + '/api/health')
    const refused = verdict(response.status, await response.json(), { commit: sha })
    assert.ok(!refused, 'unhealthy or unexpected revision at ' + origin + ': ' + refused)
  }
  for (const origin of origins) {
    await verifyHealth(origin)
    const page = await (await get(origin + '/pricing')).text()
    const checker = fileURLToPath(new URL('./beta_pricing.py', import.meta.url))
    // Production must show optional Pro. Staging must stay free-only.
    // Choose the expected offer from the origin, never the returned HTML.
    const args = origin === staging ? [checker] : [checker, '--production']
    const result = spawnSync('python3', args, { input: page, timeout: 5000 })
    // Safe for a shared CI log: the checker prints a fixed reason or a traceback, never the page HTML.
    const reason = result.error?.message ?? String(result.stderr).trim()
    assert.equal(result.status, 0, 'unexpected public pricing at ' + origin + ': ' + reason)

    const appUrl = origin + '/app'
    const entry = await getPage(appUrl, 'manual')
    const location = entry.headers.get('location')
    await entry.body?.cancel()
    assert.equal(entry.status, 307, 'unexpected sign-in redirect at ' + origin)
    const target = location && URL.canParse(location, appUrl) ? new URL(location, appUrl) : null
    assert.ok(target?.origin === origin && target.pathname === '/sign-in', 'unexpected sign-in destination at ' + origin)
    const signIn = await get(target.href)
    await signIn.body?.cancel()
  }
  // A health check at the start cannot establish which revision finished serving during a rollout.
  await Promise.all(origins.map(verifyHealth))
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifyParity(process.env.BASE_URL, process.env.SHA)
  console.log(process.env.BASE_URL === 'https://dazl.ai'
    ? 'Both sites serve the requested revision and redirect signed-out users to sign in. Staging offers free beta access. Production also offers optional Pro at US$49 per month.'
    : 'Staging serves the requested revision, redirects signed-out users to sign in and offers free beta access.')
}
