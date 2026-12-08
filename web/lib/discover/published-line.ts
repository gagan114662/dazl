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
//   - A date standing ALONE on its line says nothing about whose it is. It counts only with a second sign: the line beside it is
//     an explicit "By <author>" line, or the search index dates this same page to the same day. A line of capitalised words beside it
//     ("North West", "Sign In", "Jane Doe") is not an author.
//   - Not a line under or over a label for some other date ("Updated", "Last modified", "Closing date").
//   - Not a day after the day of reading, and a lone date is not the day of reading itself (a masthead prints today on every page).
//   - ONE candidate: when the page prints publication-looking lines for two different days anywhere (its own byline and a teaser's, a
//     "Posted" and an "Originally published"), the page does not say which is this article's, and none is returned.
import { dateMentions } from '../scan/date-in-text.ts'

const SEP = String.raw`[\s|/·•,–—*_#>-]`
const NAME = String.raw`\p{Lu}[\p{L}.'’-]*(?:\s+\p{Lu}[\p{L}.'’-]*){0,3}`
const AUTHOR = new RegExp(String.raw`(?:^|${SEP})[Bb][Yy]:?\s+${NAME}(?:\s+on(?=\s|$))?(?=\s*(?:$|${SEP}))`, 'u')
// an author's own line: it must say "By"
const BY_LINE = new RegExp(String.raw`^[\s*_#>]*[Bb][Yy]:?\s+${NAME}[\s*_]*$`, 'u')
// a line of two to four capitalised words: what a name looks like, and also a menu entry, a place or a section. Never proof of an
// author; it only makes a lone date beside it a candidate that can DISAGREE with the header's (a teaser, a comment).
const NAME_LIKE = new RegExp(String.raw`^(?:[Bb][Yy]:?\s+)?\p{Lu}[\p{L}.'’-]*(?:\s+\p{Lu}[\p{L}.'’-]*){1,3}$`, 'u')
const OTHER_DATE_LABEL = /\b(?:updated?|modified|revised|reviewed|edited|clos(?:es|ing)|deadline|expir(?:es|y)|valid|until|starts?|ends?|opens?|opening|event|due|repl(?:y|ies)|comments?|says|copyright)\b|©/i
const WEEKDAY = '(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\\.?'
const TIME = '\\d{1,2}[:.]\\d{2}(?:\\s*[ap]\\.?m\\.?)?(?:\\s+(?:gmt|bst|utc|est|edt|cst|cdt|pst|pdt|cet|cest|et|ct|mt|pt))?'
const LABEL = /^[\s*_#>]*(?:(?:first|originally)\s+)?(?:published|posted)(?:\s+(?:on|at))?[\s*_]*:?/i
const REST = new RegExp(`^(?:${SEP}|${WEEKDAY}(?![\\p{L}\\p{N}])|at(?![\\p{L}\\p{N}])|${TIME}|\\d{1,3}\\s+min(?:ute)?s?\\s+read)*$`, 'iu')
const MAX_LINE = 120
const HEADER_LINES = 8   // how far above the first paragraph a byline may stand
// The article's first paragraph: a sentence of running prose. Menus, headlines, section names and bylines are not.
// A long line with no sentence in it is a flattened menu.
const prose = (line: string): boolean => line.split(/\s+/).length >= 8 && (/[.!?]["”’)]?$/.test(line) || (line.length >= 200 && /\p{Ll}[.!?]["”’)]?\s+\p{Lu}/u.test(line)))

// The one day the page prints as its publication line, or null. `today` (YYYY-MM-DD) is the day of reading. `indexDay` is the day the
// search index gives this page, when it gives one: a second, independent sign for a date that stands alone on its line.
export function publishedLineDay(page: string, today: string | null = null, indexDay: string | null = null): string | null {
  const lines = page.split('\n').map(l => l.trim()).filter(Boolean)
  const first = lines.findIndex(prose)
  if (first < 0) return null   // no article body to stand above
  const short = (l: string | undefined): l is string => !!l && l.length <= 60
  const labelled = (l: string | undefined) => short(l) && OTHER_DATE_LABEL.test(l)
  const anywhere = new Set<string>(), header = new Set<string>()
  lines.forEach((line, i) => {
    if (line.length > MAX_LINE) return
    const mentions = dateMentions(line)
    // one date, read one way: "08/10/2026" with nothing on the line to settle the order states no day
    const m = mentions[0], day = mentions.length === 1 ? m.day : null
    if (!day) return
    const around = `${line.slice(0, m.index)} ${line.slice(m.end)}`
    const noAuthor = around.replace(AUTHOR, ' ')
    if (!REST.test(noAuthor.replace(LABEL, ' ').trim())) return
    const marked = noAuthor !== around || LABEL.test(noAuthor)   // the line itself says whose date it is
    const prev = lines[i - 1], next = lines[i + 1]
    if (marked || [prev, next].some(l => short(l) && NAME_LIKE.test(l))) anywhere.add(day)
    if (i >= first || i < first - HEADER_LINES) return
    if (today && day > today) return
    if (labelled(prev) || labelled(next) || labelled(lines[i - 2])) return
    if (!marked && (day === today || !([prev, next].some(l => short(l) && BY_LINE.test(l)) || day === indexDay))) return
    header.add(day)
  })
  if (header.size !== 1) return null
  const [day] = [...header]
  anywhere.delete(day)
  return anywhere.size === 0 ? day : null
}
