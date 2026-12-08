// The ONE function between dazl's internal names and the words a customer reads (GetFoolish/dazl-qa#41, launch walk 2026-12-08: the
// results page said "This result is partial. search:claude_discover (the spending limit left no room for a second search)").
// A run records its steps under internal ids ("search:claude_discover", "adapter:jobboards", "ats:lever", "signals:sec-edgar",
// "enrich:apollo"); those ids are the right thing in the database, the run report and the logs, and the wrong thing in a sentence shown
// to a person. Every text that names a step to a customer (a scan's outcome, the notice above its results, the play email, the
// first-run message and its live source rows, the provider issue line, the source table, a progress row and its note) passes through
// here.
// It works by PATTERN, not from a list of the ids that exist today (review of PR #2190: "ats:" and "signals:" ids passed a fixed
// list): ANY word:word id is replaced, whatever its kind, and so is any snake_case name. An id this file has a name for gets that name;
// any other is said by what kind of step it is, and a kind it has never seen is "A step of the search". The id is never echoed.
// Pure and client-safe. test/customer-text-41.test.ts fails when an internal identifier, including one invented by the test, reaches
// one of those texts.

const NAMES: Record<string, string> = {
  'search:tinyfish': 'Web search', 'search:claude_discover': 'Finding leads and checking their proof', 'search:news': 'News articles', 'fallback:news': 'News articles', 'search:anthropic': 'Web research with your AI key', 'search:openai': 'Web research with your AI key',
  'adapter:jobboards': 'Job postings', 'adapter:github': 'GitHub', 'adapter:youtube': 'YouTube', 'adapter:v2ex': 'V2EX', 'adapter:rss': 'Feeds', 'adapter:pages': 'Web pages', 'adapter:brreg': 'Norway business register', 'adapter:careers': 'Company careers pages', 'adapter:companies-house': 'UK Companies House',
  'adapter:reddit': 'Reddit', 'adapter:x': 'X posts', 'adapter:linkedin': 'LinkedIn', 'adapter:facebook': 'Facebook',
}

// Any step id: kind:name, both starting with a letter. Not an address ("https://", "mailto:x"), not a time ("10:30"), and it ends at
// a letter, digit or underscore, so a full stop after it is the sentence's.
const ID = String.raw`(?<![\p{L}\p{N}_:/.@=?&#%-])(?!(?:https?|mailto|tel):)([a-z][a-z0-9_]*):([a-z][a-z0-9_]*(?:-[a-z0-9_]+)*)(?![\p{L}\p{N}_]|[:/@]|\.[a-z0-9])`
const STEP = new RegExp(ID, 'giu')
// A snake_case name (an engine, an error code): never a customer's word. Not part of an address or a file name.
const SNAKE = String.raw`(?<![\p{L}\p{N}_@./:=?&#%-])[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?![\p{L}\p{N}_@/:-]|\.[a-z0-9])`
// Names of the engines and providers dazl runs on that a customer never chose. (Apollo and People Data Labs are chosen by name in
// Settings, and an AI key's vendor is the customer's own, so those stay.)
const PROVIDERS: [string, string][] = [[String.raw`\bclaude[_-][a-z0-9_]+`, 'the lead search'], [String.raw`\btinyfish\b`, 'web search'], [String.raw`\bsec[ _-]edgar\b`, 'a public record source']]
const PROVIDER = PROVIDERS.map(([p]) => p).join('|')
// What an internal identifier looks like in a customer text.
export const INTERNAL_IDENTIFIER = new RegExp(`${ID}|${SNAKE}|${PROVIDER}`, 'iu')

const ENRICH: Record<string, string> = { apollo: 'Apollo', pdl: 'People Data Labs' }   // third parties the customer chose by name in Settings
// A step this file has no name for, said by its kind. Never the id itself.
const KIND: Record<string, string> = { search: 'Web search', adapter: 'Another public source', enrich: 'Another contact provider', scan: 'A step of the search', verify: 'The evidence check', engine: 'The lead search', people: 'The people search', fallback: 'Another source', ats: 'A job board', signals: 'A public record source' }
const UNKNOWN = 'A step of the search'

// One step id, as words.
export function customerSource(id: string): string {
  const m = /^([a-z][a-z0-9_]*):([a-z][a-z0-9_]*(?:-[a-z0-9_]+)*)$/i.exec(id.trim())
  if (!m) return customerText(id)
  const kind = m[1].toLowerCase(), name = m[2].toLowerCase()
  if (kind === 'review' || kind === 'dropped') return name.replace(/[_-]+/g, ' ')   // a reason key: its own words, without the prefix
  return (Object.hasOwn(NAMES, `${kind}:${name}`) ? NAMES[`${kind}:${name}`] : undefined) ?? (kind === 'enrich' && Object.hasOwn(ENRICH, name) ? ENRICH[name] : undefined) ?? (Object.hasOwn(KIND, kind) ? KIND[kind] : UNKNOWN)
}

// Any text on its way to a customer: every step id in it becomes words, and an engine, provider or snake_case name that slipped into
// a note does too.
export function customerText(text: string): string {
  return PROVIDERS.reduce((t, [p, words]) => t.replace(new RegExp(p, 'giu'), words), text.replace(STEP, whole => customerSource(whole)))
    .replace(new RegExp(SNAKE, 'giu'), name => name.replace(/_+/g, ' '))
}
