// What a failed request may say on screen. A route answers either a sentence written for people ("Add your name first.") or
// a code for the page to translate (no_api_key, reauth_required, 503). A page that has no words for a code used to print the
// code itself. This returns the route's text only when it reads as a sentence, and the page's own plain fallback otherwise.
// Pure and browser-safe.
const CODE = /^[a-z0-9]+(?:[_.:-][a-z0-9]+)*$/i
export function plainError(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  // one bare token (a code, a status number, an id) is never a sentence; neither is anything carrying JSON or a stack line
  if (!text || !/\s/.test(text) || CODE.test(text) || /[{}\[\]]|\bat\s+\S+\s+\(/.test(text)) return fallback
  return text.length > 300 ? fallback : text
}
