// Read-only web release acceptance. No sign-in, scan, provider call or billing action.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

export async function verifyParity(base, sha, request = fetch) {
  assert.equal(base, 'https://dazl.ai', 'expected the production origin')
  assert.match(sha || '', /^[0-9a-f]{40}$/, 'expected a full commit')
  const get = async url => {
    const response = await request(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000) })
    assert.equal(response.status, 200, 'unexpected HTTP status for ' + url)
    return response
  }
  const origins = ['https://staging.dazl.ai', base]
  const verifyHealth = async origin => {
    const health = await (await get(origin + '/api/health')).json()
    assert.ok(health.ok === true && health.commit === sha, 'unhealthy or unexpected revision at ' + origin)
  }
  for (const origin of origins) {
    await verifyHealth(origin)
    const page = await (await get(origin + '/pricing')).text()
    const checker = fileURLToPath(new URL('./beta_pricing.py', import.meta.url))
    const result = spawnSync('python3', [checker], { input: page, timeout: 5000 })
    assert.equal(result.status, 0, 'unexpected public pricing at ' + origin)
  }
  // A health check at the start cannot establish which revision finished serving during a rollout.
  await Promise.all(origins.map(verifyHealth))
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifyParity(process.env.BASE_URL, process.env.SHA)
  console.log('Staging and production report the requested revision and free public pricing.')
}
