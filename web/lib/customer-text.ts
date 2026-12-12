// The ONE function between dazl's internal names and the words a customer reads (GetFoolish/dazl-qa#41, launch walk 2026-12-08: the
// results page said "This result is partial. search:claude_discover (the spending limit left no room for a second search)").
// A run records its steps under internal ids ("search:claude_discover", "adapter:jobboards", "ats:lever", "signals:sec-edgar",
// "enrich:apollo"); those ids are the right thing in the database, the run report and the logs, and the wrong thing in a sentence shown
// to a person. Every text that names a step to a customer (a scan's outcome, the notice above its results, the play email, the
// first-run message and its live source rows, the provider issue line, the source table, a progress row and its note) passes through
// here.
// Two entrances (second review of PR #2190):
//   customerSource(id)   for a FIELD that carries a step id (a source list's entry, a progress row, a connector). Whatever is in the
//                        field, of any prefix and any shape, comes out as words from this file's own vocabulary: the name it has for
//                        the step, else what kind of step it is, else "A step of the search". Nothing from the id is echoed, so a
//                        provider or vendor name in it cannot reach a customer.
//   customerText(text)   for a sentence. It replaces only what has the grammar of an id: an all-lowercase kind:name token (with any
//                        further :parts) whose kind is one dazl records, or whose name is snake_case; and snake_case names. A
//                        company's name ("Re:Vision Ltd"), "note:this", a time and an address are left exactly as written.
// Pure and client-safe. test/customer-text-41.test.ts fails when an internal identifier, including one invented by the test, reaches
// one of those texts.

const NAMES: Record<string, string> = {
  'search:tinyfish': 'Web search', 'search:claude_discover': 'Finding leads and checking their proof', 'search:news': 'News articles', 'fallback:news': 'News articles', 'search:anthropic': 'Web research with your AI key', 'search:openai': 'Web research with your AI key',
  'adapter:jobboards': 'Job postings', 'adapter:github': 'GitHub', 'adapter:youtube': 'YouTube', 'adapter:v2ex': 'V2EX', 'adapter:rss': 'Feeds', 'adapter:pages': 'Web pages', 'adapter:brreg': 'Norway business register', 'adapter:careers': 'Company careers pages', 'adapter:companies-house': 'UK Companies House',
  'adapter:reddit': 'Reddit', 'adapter:x': 'X posts', 'adapter:linkedin': 'LinkedIn', 'adapter:facebook': 'Facebook',
}

const KINDS: Record<string, string> = { search: 'Web search', adapter: 'Another public source', enrich: 'Another contact provider', scan: 'A step of the search', verify: 'The evidence check', engine: 'The lead search', people: 'The people search', fallback: 'Another source', ats: 'A job board', signals: 'A public record source' }
const ENRICH: Record<string, string> = { apollo: 'Apollo', pdl: 'People Data Labs' }   // third parties the customer chose by name in Settings
const UNKNOWN = 'A step of the search'
const REASON_KINDS = new Set(['review', 'dropped'])   // a reason key: said in its own words, without the prefix
const own = <T,>(o: Record<string, T>, k: string): T | undefined => Object.hasOwn(o, k) ? o[k] : undefined

// Names of the engines and providers dazl runs on that a customer never chose, wherever they stand in words. (Apollo and People Data
// Labs are chosen by name in Settings, and an AI key's vendor is the customer's own.) Never inside an address.
const NOT_IN_ADDRESS = String.raw`(?<![\p{L}\p{N}_@./:=?&#%-])`
const PROVIDERS: [string, string][] = [[String.raw`claude[ _-]?discover[a-z0-9_]*|claude_[a-z0-9_]+`, 'the lead search'], [String.raw`tinyfish[a-z0-9]*`, 'web search'], [String.raw`sec[ _-]?edgar`, 'a public record source']]
const PROVIDER = PROVIDERS.map(([p]) => `${NOT_IN_ADDRESS}(?:${p})(?![\\p{L}\\p{N}])`).join('|')
const noProviders = (t: string): string => PROVIDERS.reduce((out, [p, words]) => out.replace(new RegExp(`${NOT_IN_ADDRESS}(?:${p})(?![\\p{L}\\p{N}@/])`, 'giu'), words), t)

// A step id in a sentence: kind:name, lowercase throughout, with any further :parts, and "-", "/" or "." joining more of the name.
// It ends at a letter, digit or underscore, so a full stop after it is the sentence's. Not part of an address.
const ID = String.raw`${NOT_IN_ADDRESS}([a-z][a-z0-9_]*)((?::[a-z0-9_]+(?:[-/.][a-z0-9_]+)*)+)(?![\p{L}\p{N}_]|[:/@])`
// A snake_case name (an engine, an error code): never a customer's word. Not part of an address or a file name.
const SNAKE = String.raw`${NOT_IN_ADDRESS}[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?![\p{L}\p{N}_@/-]|:\S|\.[a-z0-9])`
// What an internal identifier looks like in a customer text (for tests and checks; broader than what customerText rewrites).
export const INTERNAL_IDENTIFIER = new RegExp(`${ID}|${SNAKE}|${PROVIDER}`, 'u')

// A field that carries a step id, as words. Any prefix, any shape: the result is always this file's own vocabulary.
export function customerSource(id: string): string {
  const m = /^([a-z][a-z0-9_-]*):([^\s]{1,200})$/.exec(id.trim().toLowerCase())
  if (!m) return UNKNOWN
  const kind = m[1], rest = m[2], name = /^[a-z0-9_]+(?:-[a-z0-9_]+)*/.exec(rest)?.[0] ?? ''
  if (REASON_KINDS.has(kind)) return /^[a-z0-9_-]+$/.test(rest) ? noProviders(rest.replace(/[_-]+/g, ' ').trim()) || UNKNOWN : UNKNOWN
  return own(NAMES, `${kind}:${name}`) ?? (kind === 'enrich' ? own(ENRICH, name) : undefined) ?? own(KINDS, kind) ?? UNKNOWN
}
// An entry of a recorded source list: the id, sometimes with a note after it ("search:tinyfish (2 of 3 search attempts failed)").
export function customerSourceEntry(entry: string): string {
  const m = /^(\S+)(\s+\([\s\S]*\))?$/.exec(entry.trim())
  return m ? `${customerSource(m[1])}${m[2] ? customerText(m[2]) : ''}` : customerText(entry)
}

// A sentence on its way to a customer: what has the grammar of a step id becomes words, and an engine, provider or snake_case name
// that slipped into a note does too. Ordinary words, names, times and addresses are left as written.
export function customerText(text: string): string {
  const ids = text.replace(new RegExp(ID, 'gu'), (whole, kind: string, rest: string) =>
    Object.hasOwn(KINDS, kind) || REASON_KINDS.has(kind) || /_|:.*:|\d/.test(rest) || kind.includes('_') ? customerSource(whole) : whole)
  return noProviders(ids).replace(new RegExp(SNAKE, 'gu'), name => name.replace(/_+/g, ' '))
}
