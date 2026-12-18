// Private CLI only. Never install this guard in the customer app.
export function chatgptRoute(env: Record<string, string | undefined>) {
  const endpoint = (raw?: string) => {
    const u = new URL(raw || '')
    if (u.username || u.password || u.hash || u.search ||
        !(u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))) throw new Error('unsafe endpoint')
    return u
  }
  try {
    const gateway = endpoint(env.HERMES_GATEWAY_URL)
    const search = endpoint(env.HERMES_SEARCH_URL)
    const token = env.DAZL_HERMES_GATEWAY_TOKEN?.trim()
    if (!token || search.origin === gateway.origin) return null
    if (gateway.pathname === '/') gateway.pathname = '/api/hermes/analyze'
    return { gateway, search, token }
  } catch { return null }
}
type Route = NonNullable<ReturnType<typeof chatgptRoute>>

export async function chatgptReady(route: Route, send: typeof fetch): Promise<boolean> {
  try {
    const health = await send(new URL('/health', route.gateway), { headers: { Authorization: 'Bearer ' + route.token },
      redirect: 'error', signal: AbortSignal.timeout(5000) })
    if (!health.ok) return false
    const info = await health.json()
    if (info.codex_test !== true || info.tool_calls !== false || info.retries !== 0 ||
        info.completion_contract !== 'single-anthropic-v1' || info.structured_outputs !== true ||
        info.model !== 'claude-sonnet-4-6' || info.max_tokens !== 4096 || info.schema_max_bytes !== 4096 || info.competitive_scope !== 'end-buyer-v1') return false
    // transport_launcher serves only POST /search. An empty batch is rejected
    // before source dispatch. A generic 404 or a proxy's 200 is not proof.
    const search = await send(route.search.href.replace(/\/$/, '') + '/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ queries: [] }),
      redirect: 'error', signal: AbortSignal.timeout(5000),
    })
    if (search.status !== 400) {
      await search.body?.cancel()
      return false
    }
    return (await search.json())?.error === 'invalid_queries'
  } catch { return false }
}

// The gateway also accepts unmarked requests for another provider. Reject them before dispatch,
// including when the per-workspace test route was not selected. Never follow a model redirect.
export function subscriptionOnly(route: Route, send: typeof fetch, mismatch: () => void): typeof fetch {
  let stopped = false
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (/(^|\.)anthropic\.com\.?$/i.test(url.hostname)) throw new Error('direct_model_disabled')
    if (url.origin !== route.gateway.origin) return send(input, init)
    if (stopped) throw new Error('unexpected_model')
    const req = new Request(input, init)
    if (req.method === 'GET' && url.pathname === '/health') return send(req, { redirect: 'error' })
    if (url.href !== route.gateway.href || req.method !== 'POST' ||
        (await req.clone().json()).transport !== 'codex') throw new Error('subscription_required')
    const response = await send(req, { redirect: 'error' })
    if (response.ok && (await response.clone().json().catch(() => null))?.model !== 'chatgpt-codex') {
      stopped = true
      mismatch()
      throw new Error('unexpected_model')
    }
    return response
  }
}
