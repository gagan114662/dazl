// #1242. Public HTML is truncated at a byte budget. A missing '>' or closing tag
// must never cause a new scan of the rest of the page at every '<'. This reader
// extracts text, not safe HTML for display. Decode entities in the caller.
type Options = { quotes?: boolean; keepUnclosed?: boolean }
type Tag = { start: number; end: number; opening: string; name: string; closing: boolean; hidden: boolean; bodyEnd?: number }
const hidden = new Set(['script', 'style', 'noscript', 'template', 'svg'])

function* tags(html: string, options: Options): Generator<Tag> {
  const noClose = new Set<string>()
  for (let i = 0; i < html.length;) {
    const start = html.indexOf('<', i)
    if (start < 0) break
    if (html.startsWith('<!--', start)) {
      const stop = html.indexOf('-->', start + 4)
      i = stop < 0 ? html.length : stop + 3
      yield { start, end: i, opening: '', name: '', closing: false, hidden: true }
      continue
    }
    // A quoted '>' is still part of the tag. Never expose attribute contents as evidence.
    let quote = ''
    for (i = start + 1; i < html.length; i++) {
      const c = html[i]
      if (quote) { if (c === quote) quote = '' }
      else if (c === '"' || c === "'") quote = c
      else if (c === '>') break
    }
    if (i === html.length) {
      yield { start, end: i, opening: '', name: '', closing: false, hidden: true }
      return
    }
    const opening = html.slice(start, ++i)
    const name = /^<\/?([a-z][\w:-]*)/i.exec(opening)?.[1]?.toLowerCase() ?? ''
    const closing = opening[1] === '/'
    if (!closing && opening[opening.length - 2] !== '/' && !noClose.has(name) &&
      (hidden.has(name) || (options.quotes && name === 'blockquote'))) {
      // Only the fixed names above reach the expression. Successful searches consume the
      // matched span. Each name with no closing tag is searched at most once on a page.
      const close = new RegExp(`</${name}\\s*>`, 'gi')
      close.lastIndex = i
      const found = close.exec(html)
      if (found || !options.keepUnclosed) {
        i = found ? close.lastIndex : html.length
        yield { start, end: i, opening, name, closing, hidden: true, bodyEnd: found?.index }
        continue
      }
      noClose.add(name)
    }
    yield { start, end: i, opening, name, closing, hidden: false }
  }
}

// Keep element boundaries (e.g. for navigation) without exposing comments or script contents.
export function visibleHtml(html: string, options: Options & { gap?: string } = {}): string {
  const out: string[] = []
  let cursor = 0
  for (const tag of tags(html, options)) if (tag.hidden) {
    out.push(html.slice(cursor, tag.start), options.gap ?? ' ')
    cursor = tag.end
  }
  return cursor ? out.join('') + html.slice(cursor) : html
}

// The team reader removes entire former-staff sections. Its section search must not
// see markup inside scripts, but its cut must also remove JSON-LD in that same span.
export function sectionMarkup(html: string): [string, string] {
  const source: string[] = [], scan: string[] = []
  let cursor = 0
  for (const tag of tags(html, {})) if (tag.hidden) {
    const before = html.slice(cursor, tag.start)
    const original = tag.bodyEnd === undefined ? ' ' : html.slice(tag.start, tag.end)
    source.push(before, original)
    scan.push(before, ' '.repeat(original.length))
    cursor = tag.end
  }
  const tail = html.slice(cursor)
  return [source.join('') + tail, scan.join('') + tail]
}

type Separator = string | ((tag: string, name: string, closing: boolean) => string)
export function stripHtml(html: string, separator: Separator = ' ', options: Options & { max?: number } = {}): string {
  const out: string[] = []
  let cursor = 0, length = 0
  for (const tag of tags(html, options)) {
    if (tag.start > cursor) {
      out.push(html.slice(cursor, tag.start))
      length += tag.start - cursor
      if (options.max !== undefined && length >= options.max) return out.join('')
    }
    out.push(typeof separator === 'string' ? separator : tag.hidden ? ' ' : separator(tag.opening, tag.name, tag.closing))
    cursor = tag.end
  }
  return cursor ? out.join('') + html.slice(cursor) : html
}

// RSS readers unwrap CDATA before interpreting any HTML inside it.
export function unwrapCdata(xml: string): string {
  const out: string[] = []
  let cursor = 0
  while (cursor < xml.length) {
    const start = xml.indexOf('<![CDATA[', cursor)
    if (start < 0) break
    const end = xml.indexOf(']]>', start + 9)
    if (end < 0) break
    out.push(xml.slice(cursor, start), xml.slice(start + 9, end))
    cursor = end + 3
  }
  return cursor ? out.join('') + xml.slice(cursor) : xml
}

// Metadata is distinct from visible text. Read only complete, explicitly typed JSON-LD blocks.
export function* jsonLdBodies(html: string): Generator<string> {
  for (const tag of tags(html, {})) {
    if (tag.name === 'script' && tag.bodyEnd !== undefined && /\stype\s*=\s*["']application\/ld\+json["']/i.test(tag.opening)) {
      yield html.slice(tag.start + tag.opening.length, tag.bodyEnd)
    }
  }
}
