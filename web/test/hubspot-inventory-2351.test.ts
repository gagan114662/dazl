import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readHubSpotInventory } from '../lib/crm/hubspot-inventory.ts'

test('#2351 counts each readable collection and distinguishes no access from an empty collection', async () => {
  const paths = new Set<string>()
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const after = url.searchParams.get('after')
    paths.add(url.pathname + (after ? '?' + after : ''))
    assert.equal(url.origin, 'https://api.hubapi.com')
    assert.equal(url.searchParams.get('archived'), 'false')
    assert.equal(init?.method, 'GET')
    assert.equal(init?.body, undefined)
    assert.equal(init?.redirect, 'error')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture')
    if (url.pathname.endsWith('/contacts')) {
      return after === 'next' ? Response.json({ results: [{ id: '2' }] })
        : Response.json({ results: [{ id: '1' }], paging: { next: { after: 'next', link: 'https://unrelated.invalid/' } } })
    }
    if (url.pathname.endsWith('/companies')) return Response.json({ results: [] })
    if (url.pathname.endsWith('/deals')) return Response.json({ message: 'provider details' }, { status: 403 })
    assert.equal(url.pathname, '/crm/v3/owners')
    return Response.json({ results: [{ id: '3', email: 'fixture@example.invalid' }] })
  }
  assert.deepEqual(await readHubSpotInventory('fixture', fakeFetch), {
    contacts: { state: 'counted', count: 2 },
    companies: { state: 'counted', count: 0 },
    deals: { state: 'no_access' },
    owners: { state: 'counted', count: 1 },
  })
  assert.equal(paths.size, 5)
})

test('#2351 never returns a partial count after a refusal, repeat cursor, malformed page or network failure', async () => {
  const fakeFetch: typeof fetch = async input => {
    const url = new URL(String(input))
    switch (url.pathname.split('/').at(-1)) {
      case 'contacts': return url.searchParams.has('after') ? new Response(null, { status: 429 })
        : Response.json({ results: [{ id: '1' }], paging: { next: { after: 'next' } } })
      case 'companies': return Response.json({ results: [{ id: '2' }], paging: { next: { after: 'same' } } })
      case 'deals': return Response.json({ results: {} })
      default: throw new TypeError('provider disconnected')
    }
  }
  assert.deepEqual(Object.values(await readHubSpotInventory('fixture', fakeFetch)).map(r => r.state), Array(4).fill('unavailable'))
})

test('#2351 stops paging and returns an unavailable count if the read is aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  let calls = 0
  const fakeFetch: typeof fetch = async () => { calls++; return Response.json({ results: [] }) }
  assert.deepEqual(Object.values(await readHubSpotInventory('fixture', fakeFetch, controller.signal)).map(r => r.state), Array(4).fill('unavailable'))
  assert.equal(calls, 0)
})

test('#2351 bounds large collections without reporting a partial count', async () => {
  let calls = 0
  const fakeFetch: typeof fetch = async input => {
    if (!String(input).includes('/contacts?')) return Response.json({ results: [] })
    return Response.json({ results: [{ id: String(++calls) }], paging: { next: { after: String(calls) } } })
  }
  const result = await readHubSpotInventory('fixture', fakeFetch)
  assert.deepEqual(result.contacts, { state: 'too_large' })
  assert.equal(calls, 25)
})
