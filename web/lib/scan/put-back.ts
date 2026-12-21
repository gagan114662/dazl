// A scheduled search the model provider refused at its very start runs again when the provider has room, instead of waiting a day or a
// week for its next turn. Only when nothing ran: every question it sent, in every attempt, was refused for the provider's rate limit
// with proof (lib/llm/gateway-busy.ts provenProviderLimit). A search with any step already run is never put back: it would pay for
// those steps twice. Nothing here starts a search; it only moves the play's own next run earlier, and every rule of the scheduler
// (paused, quota, the free plan's one search a day) still decides whether that run starts.

// In a row, for one play: after that it waits for its own next run, until a run of it ends some other way.
export const MAX_PUT_BACKS = 3
const UNKNOWN_WAIT_S = 3600 // the provider gave no time

export function onlyProvenRefusals(n: number, limit: { calls: number }): boolean {
  if (n === 0 || n !== limit.calls) return false
  return true
}

export function nextRetryTime(recent: readonly { error: string | null }[], retryAt: number | null, now: number): number | null {
  if (recent.length > MAX_PUT_BACKS && recent.every(r => r.error === 'provider_rate_limited')) return null
  return Math.max(retryAt ?? now + UNKNOWN_WAIT_S, now)
}
