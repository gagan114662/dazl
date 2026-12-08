// The ONE function between dazl's internal names and the words a customer reads (GetFoolish/dazl-qa#41, launch walk 2026-12-08: the
// results page said "This result is partial. search:claude_discover (the spending limit left no room for a second search)").
// A run records its steps under internal ids ("search:claude_discover", "search:tinyfish", "adapter:jobboards", "enrich:apollo"); those
// ids are the right thing in the database, the run report and the logs, and the wrong thing in a sentence shown to a person. Every text
// that names a step to a customer (a scan's outcome, the notice above its results, the play email, the first-run message, the provider
// issue line, the source table) passes through customerText(), so a new step or a renamed one can never show its id: an id this file does
// not know is said by what kind of step it is, never echoed.
// Pure and client-safe. test/customer-text-41.test.ts fails when an internal identifier reaches one of those texts.
import { knownSourceName } from './source-progress-copy.ts'

// What an internal identifier looks like in a customer text: a step id (kind:name), or a bare engine or provider name.
export const INTERNAL_IDENTIFIER = /\b(?:search|adapter|enrich|scan|verify|engine|people|review|dropped):[a-z0-9_]+|\bclaude_[a-z0-9_]+|\btinyfish\b/i

const STEP = /\b(search|adapter|enrich|scan|verify|engine|people|review|dropped):([a-z0-9_]+(?:-[a-z0-9_]+)*)/gi   // ends at a letter, digit or underscore: a full stop after it is the sentence's
const ENRICH: Record<string, string> = { apollo: 'Apollo', pdl: 'People Data Labs' }   // third parties the customer chose by name in Settings
// A step this file does not know, said by its kind. Never the id itself.
const KIND: Record<string, string> = { search: 'Web search', adapter: 'Another public source', enrich: 'Another contact provider', scan: 'A step of the search', verify: 'The evidence check', engine: 'The lead search', people: 'The people search' }

// One step id, as words.
export function customerSource(id: string): string {
  const m = /^([a-z]+):([a-z0-9_]+(?:-[a-z0-9_]+)*)$/i.exec(id.trim())
  if (!m) return customerText(id)
  const kind = m[1].toLowerCase(), name = m[2].toLowerCase()
  if (kind === 'review' || kind === 'dropped') return name.replace(/[_-]+/g, ' ')   // a reason key: its own words, without the prefix
  return knownSourceName(`${kind}:${name}`) ?? (kind === 'enrich' ? ENRICH[name] : undefined) ?? KIND[kind] ?? 'A step of the search'
}

// Any text on its way to a customer: every step id in it becomes words, and a bare engine or provider name that slipped into a note does too.
export function customerText(text: string): string {
  return text.replace(STEP, whole => customerSource(whole))
    .replace(/\bclaude_[a-z0-9_]+/gi, 'the lead search')
    .replace(/\btinyfish\b/gi, 'web search')
}
