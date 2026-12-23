import { HttpError, UnexpectedResponse } from './request-state'

export function actionFailure(outcome: string, error: unknown): string {
  const end = 'Check the current state before trying again.'
  if (error instanceof HttpError) {
    if (error.status === 403 && error.message === 'forbidden') return 'Your role cannot do that.'
    if (error.message !== `Request failed (error ${error.status}).`) return error.message
    return `Could not confirm whether ${outcome} (error ${error.status}). ${end}`
  }
  // The write may have reached the server even when the browser never got a receipt.
  const reason = error instanceof UnexpectedResponse ? 'Dazl returned an unexpected response.' : 'The connection was interrupted.'
  return `${reason} Could not confirm whether ${outcome}. ${end}`
}
