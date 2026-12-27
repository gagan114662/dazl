const reasons = ['blocked', 'not_found', 'timeout', 'too_large', 'not_html', 'network', 'skipped_by_rule', 'other'] as const
export type PageReadFailure = typeof reasons[number]

export const pageReadFailure = (value: unknown): PageReadFailure | undefined =>
  reasons.find(reason => reason === value)

export const isTracedPageRead = (name: unknown) => name === 'page.read' || name === 'page.public_reader'

const CHALLENGE = /just a moment|attention required|access denied|verify you are (a )?human|are you a robot|captcha|cf-chl|enable javascript and cookies/i
export const isPageChallenge = (content: string) => CHALLENGE.test(content)

const TIMEOUT_CODES = new Set(['ETIMEOUT', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ERR_SOCKET_CONNECTION_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])
const transportCode = (error: unknown) => error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined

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
  const code = transportCode(error)
  // Fetch wraps transport errors in a TypeError; Node's HTTPS reader rejects them directly.
  const causeCode = transportCode(error.cause)
  if ((code && TIMEOUT_CODES.has(code)) || (causeCode && TIMEOUT_CODES.has(causeCode))) return 'timeout'
  if (code === 'ERR_INVALID_URL') return 'skipped_by_rule'
  return error instanceof TypeError || code !== undefined || error.message === 'aborted' ? 'network' : 'other'
}
