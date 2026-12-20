// The buyer gateway (ops/hermes_buyer_gateway.py) has its own 429: every slot is taken, or the question waited too long for one. It is
// sent before any model call, so nothing ran and nothing can have been billed, and the same question may be asked again. The
// provider's own rate limit is also passed on as a 429, with another body: that one is never repeated here.
const BUSY = new Set(['gateway_refused', 'gateway_expired'])
export const GATEWAY_BUSY_RETRIES = 2

/** The gateway's own busy word, or null for anything else. Only its exact single-field answer counts. */
export async function gatewayBusy(response: Response): Promise<string | null> {
  if (response.status !== 429) return null
  const body = await response.clone().json().catch(() => null) as Record<string, unknown> | null
  return body && typeof body === 'object' && Object.keys(body).length === 1 && typeof body.error === 'string' && BUSY.has(body.error) ? body.error : null
}

/** 2 s, then 4 s, plus up to half as much again, so searches turned away together do not all return together. */
export const gatewayBusyPause = (retry: number): Promise<void> => {
  const base = (Number(process.env.HERMES_COMPLETION_BACKOFF_MS) || 400) * 5 * 2 ** retry
  return new Promise(resolve => setTimeout(resolve, base * (1 + Math.random() / 2)))
}
