import { INTRODUCTION_MAX, OFFER_LINE_MAX } from '../../../lib/offer-line.ts'
import { welcomeSearch, type WelcomeRead } from '../../../lib/welcome.ts'

// Bare “and find” can be part of the seller’s description, not an instruction to search.
const pivot = /(?:\s*[,;—]\s*(?:(?:(?:I|we)\s+)?(?:want|need|would like)\s+to\s+)?|\s+and\s+(?:(?:(?:I|we)\s+)?(?:want|need|would like)\s+to\s+|(?=please\s)))(?:please\s+)?(?:find|look for|reach)(?=\s|[.!?]?$)\s*/gi
const bareLookup = /^(?:find|look for)\b/i
// “Reach” also describes what an offer does, so without a request cue it stays on the suggestion path.
const addressedLookup = /^(?:(?:(?:i|we)\s+)?(?:want|need|would like)\s+to\s+|(?:please|help me|can you|could you)\s+)+(?:find|look for|reach)\b/i
const anotherRequest = /\s+and\s+(?:find|look for|reach)(?=\s|[.!?]?$)/i
const sellerWords = /^(?:(?:i|we)\s+(?:sell|offer|provide)|(?:i|we)\s+help)\b/i

export function typedFirstSearch(input: string): { read: WelcomeRead; query: string } | { error: string } | null {
  const sentence = welcomeSearch(input)
  if (bareLookup.test(sentence) || addressedLookup.test(sentence)) return { error: 'Tell dazl what you sell as well as who to find, or enter your website.' }
  const parts = [...sentence.matchAll(pivot)]
  if (!parts.length) return null
  const split = parts[0]
  const sells = sentence.slice(0, split.index).trim()
  const query = sentence.slice(split.index + split[0].length).trim()
  if (parts.length !== 1 || anotherRequest.test(query)) return { error: 'Put who you want to find after one “find” phrase so you can review one audience.' }
  const sellerDetail = sells.replace(sellerWords, '').trim()
  if (!/[\p{L}\p{N}]{2}/u.test(sellerDetail) || sellerDetail.length < 3) return { error: 'Add what you sell before saying who to find.' }
  if (!/[\p{L}\p{N}]{2}/u.test(query) || query.length < 3) return { error: 'Add who you want to find after “find”.' }
  if (sentence.length > INTRODUCTION_MAX || sells.length > OFFER_LINE_MAX) return { error: `Use at most ${INTRODUCTION_MAX} characters overall and ${OFFER_LINE_MAX} for what you sell.` }
  return { read: { sells, summary: '', who: [], industries: [], sizes: [], where: [], signals: [], exclude: [], source: '' }, query }
}
