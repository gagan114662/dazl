// GetFoolish/dazl-qa#41 (launch walk, 2026-12-08): two of three news articles were shown as "the page prints no date" although each
// prints its publication day in plain sight, as a byline ("20 August 2026 by <author>") or as a date standing alone beside the
// author's name.
//
// This reads the day an article prints as its PUBLICATION line. Pure: no reads, no clock, no model. The day it returns is when the
// source was published. It is never the day of the event, and on its own it verifies nothing: the caller (lib/discover/check.ts
// withPublishedLine) records it as the source's publication day and the lead waits for a person's check.
//
// Review of the first version (PR #2190) showed it accepting dates from sidebars, comments, tables, footers and event blocks. The rules
// now, all of which must hold:
//   - WHERE: only in the article's header, the few lines that stand directly above the first paragraph of prose (the headline, the
//     section, the byline). Nothing below the first paragraph is read: teasers, comments, tables, event blocks and footers are there.
//   - WHAT: the line holds ONE date, read one way, and apart from it only what a byline holds: "Published" / "Posted", a weekday, a
//     time, an author after "by", a reading time, separators. Any other word ("Updated", "Closes", a sentence, a second number as in
//     "20-24 August") makes it not a publication line.
//   - A date standing ALONE on its line says nothing about whose it is. It counts only when the search index dates this same page
//     to the same day. A line beside it is no help: "By Jane Doe" is an author, and "By Popular Demand", "By Appointment Only", "By
//     The Numbers" and "By Getty Images" have the same shape (second review of PR #2190).
//   - Nothing but the author's name or a share / comment control may stand between the line and the first paragraph. A headline
//     below it means the line belongs to something above the article: a "latest" ticker, a cookie notice.
//   - The article must be about the lead's company: its headline (the lines above the publication line) or its first paragraph names
//     the company. On a listing the first teaser's date is the teaser's. And the "author" must not be the company itself (an
//     organiser's "12 November 2026 by <company>" is an event's line).
//   - Not within two lines of a label for some other date or source ("Updated", "Last modified", "Closing date", "As first reported
//     elsewhere"), and not on an article that says it is a reprint ("first appeared", "originally published", "archive").
//   - Not a day after the day of reading, and a lone date is not the day of reading itself (a masthead prints today on every page).
//   - ONE candidate: when the page prints publication-looking lines for two different days anywhere (its own byline and a teaser's, a
//     "Posted" and an "Originally published"), the page does not say which is this article's, and none is returned.
// When in doubt it returns nothing, and the lead stays "no date found".
import { dateMentions } from '../scan/date-in-text.ts'

const SEP = String.raw`[\s|/·•,–—*_#>-]`
const NAME = String.raw`\p{Lu}[\p{L}.'’-]*(?:\s+\p{Lu}[\p{L}.'’-]*){0,3}`
const AUTHOR = new RegExp(String.raw`(?:^|${SEP})[Bb][Yy]:?\s+${NAME}(?:\s+on(?=\s|$))?(?=\s*(?:$|${SEP}))`, 'u')
// an author's own line under the publication line
const BY_LINE = new RegExp(String.raw`^[\s*_#>]*[Bb][Yy]:?\s+${NAME}[\s*_]*$`, 'u')
// a line of two to four capitalised words: what a name looks like, and also a menu entry, a place or a section. Never proof of an
// author; it only makes a lone date beside it a candidate that can DISAGREE with the header's (a teaser, a comment).
const NAME_LIKE = new RegExp(String.raw`^(?:[Bb][Yy]:?\s+)?\p{Lu}[\p{L}.'’-]*(?:\s+\p{Lu}[\p{L}.'’-]*){1,3}$`, 'u')
const OTHER_DATE_LABEL = /\b(?:updated?|modified|revised|reviewed|edited|clos(?:es|ing)|deadline|expir(?:es|y)|valid|until|starts?|ends?|opens?|opening|event|due|repl(?:y|ies)|comments?|says|copyright|reported|appeared|reprint(?:ed)?|republished|archive|via|source|cookies?|privacy|consent)\b|©/i
const WEEKDAY = '(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\\.?'
const TIME = '\\d{1,2}[:.]\\d{2}(?:\\s*[ap]\\.?m\\.?)?(?:\\s+(?:gmt|bst|utc|est|edt|cst|cdt|pst|pdt|cet|cest|et|ct|mt|pt))?'
const LABEL = /^[\s*_#>]*(?:(?:first|originally)\s+)?(?:published|posted)(?:\s+(?:on|at))?[\s*_]*:?/i
const REST = new RegExp(`^(?:${SEP}|${WEEKDAY}(?![\\p{L}\\p{N}])|at(?![\\p{L}\\p{N}])|${TIME}|\\d{1,3}\\s+min(?:ute)?s?\\s+read)*$`, 'iu')
const MAX_LINE = 120
// what may stand between the publication line and the first paragraph, beside the author's name
const CONTROL = /^(?:share|tweet|post|print|email|save|listen|comments?|write a comment|leave a comment|\d+\s+(?:comments?|shares?|min(?:ute)?s?\s+read))\b.{0,20}$/i
const REPRINT = /\b(?:first appeared|originally (?:published|appeared|posted)|from (?:our|the) archives?|archive|republished|reprinted)\b/i
const HEADER_LINES = 8   // how far above the first paragraph a byline may stand
// The article's first paragraph: a sentence of running prose. Menus, headlines, section names and bylines are not.
// A long line with no sentence in it is a flattened menu.
const prose = (line: string): boolean => line.split(/\s+/).length >= 8 && (/[.!?]["”’)]?$/.test(line) || (line.length >= 200 && /\p{Ll}[.!?]["”’)]?\s+\p{Lu}/u.test(line)))

// The one day the page prints as its publication line, or null. `today` (YYYY-MM-DD) is the day of reading. `indexDay` is the day the
// search index gives this page, when it gives one. `about` says whether a piece of text names the lead's company; without it the
// company rules are not applied (the pure reader, in tests).
export function publishedLineDay(page: string, today: string | null = null, indexDay: string | null = null, about: ((text: string) => boolean) | null = null): string | null {
  const lines = page.split('\n').map(l => l.trim()).filter(Boolean)
  const first = lines.findIndex(prose)
  if (first < 0) return null   // no article body to stand above
  const top = Math.max(0, first - HEADER_LINES)
  if (lines.slice(top, first + 2).some(l => REPRINT.test(l))) return null
  const short = (l: string | undefined): l is string => !!l && l.length <= 60
  const labelled = (l: string | undefined) => short(l) && OTHER_DATE_LABEL.test(l) && !CONTROL.test(l)
  const anywhere = new Set<string>(), header = new Set<string>()
  lines.forEach((line, i) => {
    if (line.length > MAX_LINE) return
    const mentions = dateMentions(line)
    // one date, read one way: "08/10/2026" with nothing on the line to settle the order states no day
    const m = mentions[0], day = mentions.length === 1 ? m.day : null
    if (!day) return
    const around = `${line.slice(0, m.index)} ${line.slice(m.end)}`
    const author = AUTHOR.exec(around)?.[0] ?? null, noAuthor = around.replace(AUTHOR, ' ')
    if (!REST.test(noAuthor.replace(LABEL, ' ').trim())) return
    const marked = author !== null || LABEL.test(noAuthor)   // the line itself says whose date it is
    const prev = lines[i - 1], next = lines[i + 1]
    if (marked || [prev, next].some(l => short(l) && NAME_LIKE.test(l))) anywhere.add(day)
    if (i >= first || i < top) return
    if (today && day > today) return
    if ([lines[i - 2], prev, next, lines[i + 2]].some(labelled)) return
    if (!marked && (day === today || day !== indexDay)) return
    if (!lines.slice(i + 1, first).every(l => short(l) && (BY_LINE.test(l) || NAME_LIKE.test(l) || CONTROL.test(l)))) return
    if (about && ((author !== null && about(author)) || !(lines.slice(top, i).some(about) || about(lines[first])))) return
    header.add(day)
  })
  if (header.size !== 1) return null
  const [day] = [...header]
  anywhere.delete(day)
  return anywhere.size === 0 ? day : null
}
