// GetFoolish/dazl-qa#41 (launch walk, 2026-12-08): two of three news articles were shown as "the page prints no date" although each
// prints its publication day in plain sight, as a byline ("20 August 2026 by <author>") or as a date standing alone beside the
// author's name. The proof check accepted an article's day only from typed markup (Article.datePublished) or from the very sentence
// that names the company; a plain printed byline is neither, so both real leads were demoted.
//
// This reads the page's own printed publication line. Pure: no reads, no clock, no model. A line counts when, apart from its ONE date,
// it holds nothing but what a byline holds: a "Published" / "Posted" label, a weekday, a time, an author after "by", a reading time, and
// separators (a reader's text may carry markdown marks: * _ # >). Any other word ("Updated", "Closes", "Opens", a sentence) makes it
// not a byline. A page that prints two or more DIFFERENT such days is a listing (a news index, a comments thread): none of them is
// this article's, and none is returned.
// A date standing ALONE on its line (no label, no author) is weaker, and counts only when (review of this change):
//   - a line beside it is the author's ("Jane Doe", "By Jane Doe"), as a byline block prints it;
//   - the line above it is not a label for some other date ("Last updated", "Closing date", "Deadline", "Expires");
//   - it is not today's date: a site's masthead prints today on every page, whatever the article's age.
import { dateMentions } from '../scan/date-in-text.ts'

// What the stored proof calls this kind of day (CheckedLead.date_on_page_field). Not typed markup: the page prints it.
export const PUBLISHED_LINE_FIELD = 'printed publication line'

const SEP = String.raw`[\s|/·•,–—*_#>-]`
const NAME = String.raw`\p{Lu}[\p{L}.'’-]*(?:\s+\p{Lu}[\p{L}.'’-]*){0,3}`
const AUTHOR = new RegExp(String.raw`(?:^|${SEP})[Bb][Yy]:?\s+${NAME}(?:\s+on(?=\s|$))?(?=\s*(?:$|${SEP}))`, 'u')
const AUTHOR_LINE = new RegExp(String.raw`^(?:[Bb][Yy]:?\s+)?\p{Lu}[\p{L}.'’-]*(?:\s+\p{Lu}[\p{L}.'’-]*){1,3}$`, 'u')
const OTHER_DATE_LABEL = /\b(?:updated?|modified|revised|reviewed|edited|clos(?:es|ing)|deadline|expir(?:es|y)|valid|until|starts?|ends?|opens?|opening|event|due|repl(?:y|ies)|comments?|says)\b/i
const WEEKDAY = '(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\\.?'
const TIME = '\\d{1,2}[:.]\\d{2}(?:\\s*[ap]\\.?m\\.?)?(?:\\s+(?:gmt|bst|utc|est|edt|cst|cdt|pst|pdt|cet|cest|et|ct|mt|pt))?'
const LABEL = /^[\s*_#>]*(?:(?:first\s+)?(?:published|posted)(?:\s+(?:on|at))?|date)[\s*_]*:?/i
const REST = new RegExp(`^(?:${SEP}|${WEEKDAY}(?![\\p{L}\\p{N}])|at(?![\\p{L}\\p{N}])|${TIME}|\\d{1,3}\\s+min(?:ute)?s?\\s+read)*$`, 'iu')
const MAX_LINE = 120

// The one day the page prints as its publication line, or null (no such line, or lines that disagree). `today` (YYYY-MM-DD) is the day
// of reading: a bare date equal to it is a masthead, not a byline.
export function publishedLineDay(page: string, today: string | null = null): string | null {
  const days = new Set<string>()
  const lines = page.split('\n').map(l => l.trim()).filter(Boolean)
  lines.forEach((line, i) => {
    if (line.length > MAX_LINE) return
    const mentions = dateMentions(line)
    // one date, read one way: "08/10/2026" with nothing on the line to settle the order states no day
    const m = mentions[0], day = mentions.length === 1 ? m.day : null
    if (!day) return
    const around = `${line.slice(0, m.index)} ${line.slice(m.end)}`
    const noAuthor = around.replace(AUTHOR, ' '), rest = noAuthor.replace(LABEL, ' ').trim()
    if (!REST.test(rest)) return
    const marked = noAuthor !== around || LABEL.test(noAuthor)   // the line itself says whose date it is
    if (!marked) {
      const prev = lines[i - 1] ?? '', next = lines[i + 1] ?? ''
      const short = (l: string) => l.length <= 60
      if (day === today || (short(prev) && OTHER_DATE_LABEL.test(prev)) || !((short(prev) && AUTHOR_LINE.test(prev)) || (short(next) && AUTHOR_LINE.test(next)))) return
    }
    days.add(day)
  })
  return days.size === 1 ? [...days][0] : null
}
