import { INTRODUCTION_MAX, OFFER_LINE_MAX } from '../../../lib/offer-line.ts'
import { welcomeSearch, type WelcomeRead } from '../../../lib/welcome.ts'

// Bare “and find” can be part of the seller’s description, not an instruction to search.
const pivot = /(?:\s*[,;—]\s*(?:(?:(?:I|we)\s+)?(?:want|need|would like)\s+to\s+)?|\s+and\s+(?:(?:(?:I|we)\s+)?(?:want|need|would like)\s+to\s+|(?=please\s)))(?:please\s+)?(?:find|look for|reach)(?=\s|[.!?]?$)\s*/gi
const bareLookup = /^(?:find|look for)\b/i
// “Reach” also describes what an offer does, so without a request cue it stays on the suggestion path.
const addressedLookup = /^(?:(?:(?:i|we)\s+)?(?:want|need|would like)\s+to\s+|(?:please|help me|can you|could you)\s+)+(?:find|look for|reach)\b/i
// A means the speaker owns can make a bare lookup verb the benefit of an offer. An unowned modifier can just describe the buyer.
const ownedMeans = /\s+(?:with|using|through|via)\s+(?:my|our)\s+[\p{L}\p{N}]/iu
const sourceOpening = /^(?:reach|search for|use|using|with|from)\b/i
const sourceRole = /\bas\s+(?:[\p{L}\p{N}'’-]+\s+)*(?:sources?|evidence)\b/iu
const sourceLimit = /\b(?:(?:only|solely|exclusively)\s+(?:using|from)|(?:using|from)\s+(?:only|solely|exclusively))\s+(?:my|our)\b/i
const anotherRequest = /\s+and\s+(?:find|look for|reach)(?=\s|[.!?]?$)/i
const sellerWords = /^(?:(?:i|we)\s+(?:sell|offer|provide)|(?:i|we)\s+help)\b/i

export function typedFirstSearch(input: string): { read: WelcomeRead; query: string } | { error: string } | null {
  const sentence = welcomeSearch(input)
  const parts = [...sentence.matchAll(pivot)]
  const split = parts[0]
  const sells = split ? sentence.slice(0, split.index).trim() : sentence
  const startsWithLookup = bareLookup.test(sentence)
  // A source named on the introduction side can constrain the lookup without saying what the seller offers.
  const sourceOnly = (startsWithLookup || sourceOpening.test(sells)) && (sourceRole.test(sells) || sourceLimit.test(sells))
  // Ambiguous language can offer suggestions, but cannot supply the seller side of a typed search.
  if (startsWithLookup && !split && !sourceOnly && ownedMeans.test(sells)) return null
  if (startsWithLookup || addressedLookup.test(sentence) || sourceOnly) return { error: 'Tell dazl what you sell as well as who to find, or enter your website.' }
  if (!split) return null
  const query = sentence.slice(split.index + split[0].length).trim()
  if (parts.length !== 1 || anotherRequest.test(query)) return { error: 'Put who you want to find after one “find” phrase so you can review one audience.' }
  const sellerDetail = sells.replace(sellerWords, '').trim()
  if (!/[\p{L}\p{N}]{2}/u.test(sellerDetail) || sellerDetail.length < 3) return { error: 'Add what you sell before saying who to find.' }
  if (!/[\p{L}\p{N}]{2}/u.test(query) || query.length < 3) return { error: 'Add who you want to find after “find”.' }
  if (sentence.length > INTRODUCTION_MAX || sells.length > OFFER_LINE_MAX) return { error: `Use at most ${INTRODUCTION_MAX} characters overall and ${OFFER_LINE_MAX} for what you sell.` }
  return { read: { sells, summary: '', who: [], industries: [], sizes: [], where: [], signals: [], exclude: [], source: '' }, query }
}
