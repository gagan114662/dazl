// Read-only web release acceptance. No sign-in, scan, provider call or billing action.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

export async function verifyParity(base, sha, request = fetch) {
  assert.equal(base, 'https://dazl.ai', 'expected the production origin')
  assert.match(sha || '', /^[0-9a-f]{40}$/, 'expected a full commit')
  const get = async url => {
    const response = await request(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000) })
    assert.equal(response.status, 200, 'unexpected HTTP status for ' + url)
    return response
  }
  for (const origin of ['https://staging.dazl.ai', base]) {
    const health = await (await get(origin + '/api/health')).json()
    assert.ok(health.ok === true && health.commit === sha, 'unhealthy or unexpected revision at ' + origin)
    const page = await (await get(origin + '/pricing')).text()
    const html = page.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<!--[\s\S]*?-->/g, '')
    const text = html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;|&apos;/gi, "'").replace(/\s+/g, ' ')
    assert.ok(/Free during beta\. No credit card required\./.test(text), 'missing free beta notice')
    assert.ok(/at least 30 days' notice by email/.test(text), 'missing notice period')
    assert.ok(/Payments are not available\./.test(text), 'missing payments disclosure')
    assert.ok(/<a\b[^>]*\bhref="\/app"[^>]*>\s*Get started\b/i.test(html), 'missing app link')
    assert.ok(!/checkout\.stripe\.com|buy\.stripe\.com|\/api\/billing\/checkout|Upgrade to Pro|US\$49|Stripe test mode/i.test(html), 'unexpected payment offer')
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifyParity(process.env.BASE_URL, process.env.SHA)
  console.log('Staging and production report the requested revision and free public pricing.')
}
