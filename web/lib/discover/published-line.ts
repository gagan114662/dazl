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
import { dateMentions } from '../scan/date-in-text.ts'

// What the stored proof calls this kind of day (CheckedLead.date_on_page_field). Not typed markup: the page prints it.
export const PUBLISHED_LINE_FIELD = 'printed publication line'

const AUTHOR = /(?:^|[\s|/·•,–—-])[Bb][Yy]:?\s+\p{Lu}[\p{L}.'’-]*(?:\s+\p{Lu}[\p{L}.'’-]*){0,3}(?=\s*(?:$|[|/·•,–—-]))/u
const WEEKDAY = '(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\\.?'
const TIME = '\\d{1,2}[:.]\\d{2}(?:\\s*[ap]\\.?m\\.?)?(?:\\s+(?:gmt|bst|utc|est|edt|cst|cdt|pst|pdt|cet|cest))?'
const REST = new RegExp(`^[\\s*_#>]*(?:(?:first\\s+)?(?:published|posted)(?:\\s+(?:on|at))?\\s*:?)?(?:[\\s|/·•,–—*_#>-]|${WEEKDAY}(?![\\p{L}\\p{N}])|at(?![\\p{L}\\p{N}])|${TIME}|\\d{1,3}\\s+min(?:ute)?s?\\s+read)*$`, 'iu')
const MAX_LINE = 120

// The one day the page prints as its publication line, or null (no such line, or lines that disagree).
export function publishedLineDay(page: string): string | null {
  const days = new Set<string>()
  for (const raw of page.split('\n')) {
    const line = raw.trim()
    if (!line || line.length > MAX_LINE) continue
    const mentions = dateMentions(line)
    // one date, read one way: "08/10/2026" with nothing on the line to settle the order states no day
    const m = mentions[0], day = mentions.length === 1 ? m.day : null
    if (!day) continue
    const rest = `${line.slice(0, m.index)} ${line.slice(m.end)}`.replace(AUTHOR, ' ').trim()
    if (REST.test(rest)) days.add(day)
  }
  return days.size === 1 ? [...days][0] : null
}
