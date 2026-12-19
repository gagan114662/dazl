// These phrases select searches and literal passages for the planner. They
// never grant a match, translate evidence or relax a sending requirement.
import { beforeSkip, SIGNAL_LABEL } from '../scan/brief-parts.ts'
import { audienceParts, positiveBrief } from '../scan/search-audience.ts'
import { matchedHiringRole, requestedHiringRoles, roleSurfacePatterns } from '../scan/hiring-role-match.ts'
import { stripNegatedHiring } from './direct-queries.ts'

function localizedPhrases(text: string) {
  const phrases: string[] = []
  for (const clause of text.split(/[.;,!?\n]/u)) {
    if (clause.length > 360) continue
    if (/\b(?:nicht|kein\p{L}*|ne|pas|aucun\p{L}*|no|ni|sin|excepto|sauf|ohne|außer|ausser|not)\b/iu.test(clause)) continue
    const object = /(?:^|\s)(?:die\s+)?(ein(?:e|en)?\s+.+?)\s+such(?:t|en)\s*$/iu.exec(clause)?.[1]
      ?? /\b(?:such(?:t|en)|recrut(?:e|ent|ons)|embauch(?:e|ent|ons)|contrata(?:n|mos)?)\s+(.+)$/iu.exec(clause)?.[1]
    if (!object) continue
    for (const term of object.split(/\s+(?:oder|und|ou|et|y|o)\s+/iu)) {
      const words = term.trim().replace(/^(?:ein(?:e|en)?|un|une|una|des)\s+/iu, '').split(/\s+/u)
      if (term.length > 100 || words.length < 2 || words.length > 6 || words.some(w => !/^[\p{L}][\p{L}\p{M}-]*$/u.test(w))) continue
      if (words.some(w => /^(?:in|mit|avec|con|en|dans|para|seit|depuis|nur|solo|seulement)$/iu.test(w))) continue
      phrases.push(words.join(' '))
    }
  }
  return phrases.slice(0, 6)
}

function phrasePattern(phrase: string) {
  const words = phrase.split(' ').map((word, i, terms) =>
    i > 0 && i < terms.length - 1 && /^(?:für|de|du)$/iu.test(word) ? '(?:[\\s-]+' + word + ')?' : (i ? '[\\s-]+' : '') + word)
  return new RegExp('(?<![\\p{L}\\p{N}])' + words.join('') + '(?![\\p{L}\\p{N}])', 'iu')
}

function hints(text: string) {
  const roles = requestedHiringRoles(text)
  const local = localizedPhrases(text).map(term => ({ term, pattern: phrasePattern(term) }))
  return {
    patterns: [...roles.flatMap(roleSurfacePatterns), ...local.map(role => role.pattern)],
    match: (q: string) => matchedHiringRole(q, roles)?.normalized ?? local.find(role => role.pattern.test(q))?.term,
  }
}

export function vacancyHints(query: string) {
  const signals = beforeSkip(query).split('. ' + SIGNAL_LABEL, 2)[1] ?? ''
  const wanted = hints(stripNegatedHiring(positiveBrief(query) + '. ' + signals))
  const omitted = audienceParts(query).omitted.flatMap(part => part.split(/[,;]/u))
  // A reviewed exclusion can be a title by itself. Read it only as a
  // negative search hint. It never becomes a requested role.
  const skipped = hints(omitted.flatMap(part => [part, 'hiring ' + part.trim()]).join('. '))
  const terms = (q: string) => stripNegatedHiring(q.replace(/(?:^|\s)-(?:"[^"]*"|\S+)/gu, ' '))
  return {
    patterns: wanted.patterns,
    match: (q: string) => wanted.match(terms(q)),
    excludedOnly: (q: string) => skipped.patterns.length > 0 && !!skipped.match(terms(q)) && !wanted.match(terms(q)),
  }
}
