// Where a sentence may NAME a place: the capitalised words after a place preposition, and the list they start
// ("in Pune", "near Cape Town", "in Leeds, York and Hull", "from St. Louis"). Grammar only: whether such words ARE a place is the
// resolver's answer (lib/geo/resolve-place.ts, lib/geo/place-registry.ts), never this file's. No place is named here.
// Pure (no node:, no network).
const WORD = String.raw`\p{Lu}[\p{L}'’-]*\.?`
const NAME = String.raw`${WORD}(?:\s+${WORD}){0,3}`
const SEPARATOR = String.raw`\s*(?:,\s*(?:and\s+|or\s+)?|/|&|\band\b|\bor\b)\s*`
const LIST = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:in|near|around|across|from|at|within|outside|inside)\s+(?:the\s+)?(${NAME}(?:${SEPARATOR}${NAME})*)`, 'gu')
const MEMBER = new RegExp(String.raw`(${NAME})(${SEPARATOR})?`, 'gu')
const WHOLE = new RegExp(String.raw`^\s*${NAME}(?:${SEPARATOR}${NAME})*\s*$`, 'u')
// A full stop ends the sentence unless it closes a short abbreviation inside a name ("St. Louis", "Mt. Pleasant").
const sentences = (text: string): string[] => text.split(/(?<=[.!?])(?<!(?<![\p{L}])\p{Lu}\p{L}{0,2}\.)\s+(?=\p{Lu})|\n+/u)

// qualified: a comma and another name follow it ("Paris, Texas": the name is not on its own). field: the whole text is nothing but names (a place field).
export interface PlacePhrase { text: string; qualified: boolean; field: boolean }
export function placePhrasesIn(text: string): PlacePhrase[] {
  const out: PlacePhrase[] = []
  // `rest`: what the sentence writes right after the list. A bar, slash, dash or bracket there is a qualifier this grammar does not read
  // ("<Name> | <XX>", "<Name> (<Region>)"), so the last name is not on its own.
  const add = (list: string, field: boolean, rest: string) => {
    const members = [...list.matchAll(MEMBER)]
    members.forEach((m, i) => {
      const name = m[1].replace(/\.$/, '').replace(/\s+/g, ' ').trim()
      const qualified = /^\s*,/.test(m[2] ?? '') || (i === members.length - 1 && /^\s*(?:,\s*)?[|/(\u2013\u2014-]/.test(rest))
      if (name.length >= 3 && !out.some(p => p.text === name)) out.push({ text: name, qualified, field })
    })
  }
  if (WHOLE.test(text)) add(text.trim(), true, '')   // the text is nothing but names: a place field ("Dubai", "Leeds, England")
  else for (const s of sentences(text)) for (const m of s.matchAll(LIST)) add(m[1], false, s.slice(m.index + m[0].length))
  return out
}
// A phrase and its shorter beginnings, longest first ("New Delhi Hiring" -> "New Delhi Hiring", "New Delhi", "New"): the capitalised run
// may carry a word too many, so readers try the whole run first and stop at the first one that is a place.
export const beginningsOf = (phrase: string): string[] => { const w = phrase.split(' '); return w.map((_, i) => w.slice(0, w.length - i).join(' ')).filter(x => x.length >= 3) }
// The capitalised words a sentence OPENS with ("Tallinn dental practices hiring ...", "Austin B2B SaaS companies"): a request often names
// its place there, as an adjective. Only a candidate for the resolver to answer; readers of place phrases above never use it.
const OPENING = new RegExp(String.raw`^\s*(${NAME})(?=\s+[\p{L}\p{N}])`, 'u')
export function openingNamesIn(text: string): string[] {
  const out: string[] = []
  for (const s of sentences(text)) { const m = OPENING.exec(s); if (m) { const name = m[1].replace(/\.$/, '').replace(/\s+/g, ' ').trim(); if (name.length >= 3 && !out.includes(name)) out.push(name) } }
  return out
}
