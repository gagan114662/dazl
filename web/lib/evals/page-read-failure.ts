const reasons = ['blocked', 'not_found', 'timeout', 'too_large', 'not_html', 'network', 'skipped_by_rule', 'other'] as const
export type PageReadFailure = typeof reasons[number]

export const pageReadFailure = (value: unknown): PageReadFailure | undefined =>
  reasons.find(reason => reason === value)

export const isTracedPageRead = (name: unknown) => name === 'page.read' || name === 'page.public_reader'

export function pageHttpFailure(status: number): PageReadFailure {
  if (status === 401 || status === 403 || status === 429) return 'blocked'
  if (status === 404 || status === 410) return 'not_found'
  if (status === 408 || status === 504) return 'timeout'
  if (status === 413) return 'too_large'
  if (status === 415) return 'not_html'
  return 'other'
}

export function pageTransportFailure(error: unknown, signal?: AbortSignal): PageReadFailure {
  if (signal?.reason?.name === 'TimeoutError') return 'timeout'
  if (signal?.aborted) return 'skipped_by_rule'
  if (!(error instanceof Error)) return 'other'
  if (error.name === 'TimeoutError' || error.message === 'timeout') return 'timeout'
  if (error.message === 'blocked_address') return 'skipped_by_rule'
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ERR_INVALID_URL') return 'skipped_by_rule'
  return error instanceof TypeError || typeof code === 'string' || error.message === 'aborted' ? 'network' : 'other'
}
