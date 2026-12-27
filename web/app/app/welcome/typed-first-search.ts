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
const separatedSource = /[,;—]\s*(?:from|using|use|via|through|based on|according to)\b/i
const anotherRequest = /\s+and\s+(?:find|look for|reach)(?=\s|[.!?]?$)/i
const sellerStatement = /^(?:i|we|(?:my|our)\s+(?:business|company|team))\s+(sell|offer|provide|make|build|run|help)s?\b/i
const offerPrompt = 'Tell dazl what you sell as well as who to find, or enter your website.'
const givesSource = (text: string) => sourceRole.test(text) || sourceLimit.test(text) || separatedSource.test(text)
const offeredObject = (text: string) => text.split(/\s+(?:as|by|for|from|in|of|on|through|to|using|via|with)\s+|[,;—]/i, 1)[0].trim().replace(/[.!?]+$/, '')
const businessObject = /\b(?:agency|business|clinic|company|consultancy|firm|lab|nonprofit|organization|organisation|practice|shop|store|studio)\b$/i
const refersToLookup = (text: string) => /^(?:this|that|the)\s/i.test(text) && /\b(?:search(?:es)?|lookups?|scans?|query|queries|research|sourcing|prospecting)$/i.test(offeredObject(text))
const lookupPurpose = /\b(?:for|during|in|to\s+(?:run|conduct|perform|execute))\s+/gi

function suppliesLookup(text: string): boolean {
  return refersToLookup(text) || [...text.matchAll(lookupPurpose)].some(part => refersToLookup(text.slice(part.index + part[0].length)))
}

export function typedFirstSearch(input: string): { read: WelcomeRead; query: string } | { error: string } | null {
  const sentence = welcomeSearch(input)
  const parts = [...sentence.matchAll(pivot)]
  const split = parts[0]
  if (addressedLookup.test(sentence)) return { error: offerPrompt }
  const sells = split ? sentence.slice(0, split.index).trim() : sentence
  const statement = sellerStatement.exec(sells)
  const sellerDetail = statement ? sells.slice(statement[0].length).trim() : ''
  if (suppliesLookup(sellerDetail)) return { error: offerPrompt }
  if (!split) {
    const source = givesSource(sentence)
    if (bareLookup.test(sentence)) return !source && ownedMeans.test(sentence) ? null : { error: offerPrompt }
    return source && sourceOpening.test(sentence) ? { error: offerPrompt } : null
  }
  // Running a business is an offer cue; running an operation or data source is not.
  if (!statement || (statement[1].toLowerCase() === 'run' && !businessObject.test(offeredObject(sellerDetail)))) return { error: offerPrompt }
  if (givesSource(sells)) return { error: 'Put search-source instructions after who you want to find.' }
  const query = sentence.slice(split.index + split[0].length).trim()
  if (parts.length !== 1 || anotherRequest.test(query)) return { error: 'Put who you want to find after one “find” phrase so you can review one audience.' }
  if (!/[\p{L}\p{N}]{2}/u.test(sellerDetail) || sellerDetail.length < 3) return { error: 'Add what you sell before saying who to find.' }
  if (!/[\p{L}\p{N}]{2}/u.test(query) || query.length < 3) return { error: 'Add who you want to find after “find”.' }
  if (sentence.length > INTRODUCTION_MAX || sells.length > OFFER_LINE_MAX) return { error: `Use at most ${INTRODUCTION_MAX} characters overall and ${OFFER_LINE_MAX} for what you sell.` }
  return { read: { sells, summary: '', who: [], industries: [], sizes: [], where: [], signals: [], exclude: [], source: '' }, query }
}
