// Named source failures must never expose an internal error code in the UI.
export function searchFailureMessage(code: unknown): string | null {
  if (code === 'search_sources_unavailable') return 'All free search sources are temporarily unavailable. No leads were saved. Please try again later.'
  if (code === 'discovery_model_unavailable') return 'The research service is temporarily unavailable. No leads were saved. Please try again later.'
  return null
}
