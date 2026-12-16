// Values the app itself writes into a scan's stored place when there is no real one: '-' and '(from request)' for a search built
// from someone's public request (lib/linkedin-tasks/engagers.ts), 'test only' for the outreach fixtures (lib/outreach/test-fixture.ts).
// None of them names a place, so a model brief must never be told to search there.
const STORED_PLACEHOLDERS = new Set(['-', 'test only', '(from request)', 'from request'])
export function storedPlace(value: string | null | undefined): string {
  const text = value?.trim() ?? ''
  return STORED_PLACEHOLDERS.has(text.toLowerCase()) ? '' : text
}

// The English name of a two-letter ISO 3166 region code, or null for anything that is not one.
export function regionName(code: string | null | undefined): string | null {
  if (!code || !/^[A-Z]{2}$/.test(code)) return null
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? null } catch { return null }
}
