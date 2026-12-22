// A display boundary, never a buyer-qualification or storage change.
import { sourceQuoteDisplay } from './source-quote-display.ts'
export function plainResearchText(value: string | null | undefined, recipient?: string | null): string | null {
  const text = value?.trim()
  if (!text || /[{}\[\]]/.test(text) || /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/.test(text)) return null
  return sourceQuoteDisplay(text, recipient)
}
