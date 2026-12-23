// #1242. Public HTML is truncated at a byte budget. A missing '>' or closing tag
// must never cause a new scan of the rest of the page at every '<'. This reader
// extracts text, not safe HTML for display. Decode entities in the caller.
type Options = { quotes?: boolean; keepUnclosed?: boolean }
type Tag = { start: number; end: number; opening: string; name: string; closing: boolean; hidden: boolean; bodyEnd?: number }
const rawText = new Set(['script', 'style', 'noscript'])

// Where the tag that opens at `start` ends (its '>'), or the page's length when it never does. A quoted '>' is still part of the tag:
// never expose attribute contents as evidence. As in a browser, a quote opens a value only right after an attribute's '='. A stray
// one (style="..."">) is part of a name; read as an opening quote it swallowed the page up to the next quote, and every one after it.
export function tagEnd(html: string, start: number): number {
  let state: 'tag' | 'gap' | 'name' | 'named' | 'before' | 'bare' = 'tag', quote = ''
  for (let i = start + 1; i < html.length; i++) {
    const c = html[i]
    if (quote) { if (c === quote) { quote = ''; state = 'gap' } continue }
    if (c === '>') return i
    const space = c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f'
    if (state === 'before') { if (c === '"' || c === "'") quote = c; else if (!space) state = 'bare' }
    else if (state === 'bare') { if (space) state = 'gap' }
    else if (state === 'tag') { if (space || (c === '/' && i > start + 1)) state = 'gap' }
    else if (state === 'gap') { if (!space && c !== '/') state = 'name' }
    else if (c === '=') state = 'before'
    else if (c === '/') state = 'gap'
    else if (space) state = 'named'
    else state = 'name'
  }
  return html.length
}

function* tokens(html: string, options: Options): Generator<Tag> {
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
    i = tagEnd(html, start)
    if (i === html.length) {
      yield { start, end: i, opening: '', name: '', closing: false, hidden: true }
      return
    }
    const opening = html.slice(start, ++i)
    const name = /^<\/?([a-z][\w:-]*)/i.exec(opening)?.[1]?.toLowerCase() ?? ''
    const closing = opening[1] === '/'
    if (!closing && opening[opening.length - 2] !== '/' && !noClose.has(name) &&
      rawText.has(name)) {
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

// Nested containers are not raw text. Consume each tag once, and never let a
// closing tag inside a comment, attribute or script expose the remaining body.
function* tags(html: string, options: Options): Generator<Tag> {
  const stack: string[] = []
  let outer: Tag | undefined
  for (const tag of tokens(html, options)) {
    const nested = tag.name === 'template' || tag.name === 'svg' || (options.quotes && tag.name === 'blockquote')
    if (nested && !tag.closing && !(tag.name === 'svg' && tag.opening.endsWith('/>'))) {
      outer ??= tag
      stack.push(tag.name)
    } else if (outer) {
      if (tag.closing && stack.at(-1) === tag.name) stack.pop()
      if (!stack.length) {
        yield { ...outer, end: tag.end, bodyEnd: tag.start, hidden: true }
        outer = undefined
      }
    } else yield tag
  }
  if (outer) yield { ...outer, end: html.length, hidden: true }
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

// Metadata is distinct from visible text. Read only complete, explicitly typed JSON-LD blocks. Some sites write the "+" of the media
// type as an HTML entity (application/ld&#x2B;json); a browser reads it as the same type, so it counts.
const JSON_LD_TYPE = /\stype\s*=\s*["']application\/ld(?:\+|&#x2b;|&#43;|&plus;)json["']/i
export function* jsonLdBodies(html: string): Generator<string> {
  for (const tag of tags(html, {})) {
    if (tag.name === 'script' && tag.bodyEnd !== undefined && JSON_LD_TYPE.test(tag.opening)) {
      yield html.slice(tag.start + tag.opening.length, tag.bodyEnd)
    }
  }
}

// #2145: only what a visitor can see. Drops comments, script/style/noscript/template/svg blocks and any element that is hidden (hidden attribute,
// aria-hidden="true", display:none / visibility:hidden inline, hidden/d-none classes) with everything inside it. One linear pass over the tags.
const VOID_TAG = /^(?:area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/
export function visibleMarkup(html: string): string {
  const src = visibleHtml(html.slice(0, 2_000_000))
  const out: string[] = []; const stack: Array<{ tag: string; hide: boolean }> = []
  let hiddenDepth = 0, last = 0
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/g
  for (let m: RegExpExecArray | null; (m = tagRe.exec(src)); ) {
    const end = tagEnd(src, m.index)
    if (end === src.length) break
    const whole = src.slice(m.index, end + 1)
    if (!hiddenDepth) out.push(src.slice(last, m.index))
    last = tagRe.lastIndex = end + 1
    const tag = m[2].toLowerCase()
    if (m[1]) {
      const i = stack.map(e => e.tag).lastIndexOf(tag)
      if (i >= 0) { for (const e of stack.splice(i)) if (e.hide) hiddenDepth-- }
      if (!hiddenDepth) out.push(whole)
      continue
    }
    const attrs = whole.slice(m[0].length, -1)
    const bare = attrs.replace(/(["'])[^"']*\1/g, ' ')
    const val = (n: string) => new RegExp(`\\b${n}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs)
    const ariaM = val('aria-hidden'), styleM = val('style'), classM = val('class')
    const style = styleM ? (styleM[1] ?? styleM[2] ?? styleM[3] ?? '') : ''
    const cls = classM ? (classM[1] ?? classM[2] ?? classM[3] ?? '') : ''
    const hide = /(?:^|\s)hidden(?:\s|=|\/|$)/i.test(bare) || (!!ariaM && (ariaM[1] ?? ariaM[2] ?? ariaM[3] ?? '').trim().toLowerCase() === 'true') ||
      /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style) || /(?:^|\s)(?:hidden|d-none|invisible|sr-only|visually-hidden)(?:\s|$)/i.test(cls)
    const selfClose = VOID_TAG.test(tag) || /\/\s*$/.test(attrs)
    if (!selfClose) { stack.push({ tag, hide }); if (hide) hiddenDepth++ }
    else if (hide) { /* a hidden void element carries no text */ continue }
    if (!hiddenDepth) out.push(whole)
  }
  if (!hiddenDepth) out.push(src.slice(last))
  return out.join('')
}

// The outermost elements with one of the given names, each with its inner markup. An element inside another one is part of that
// one, never a container of its own. Comments, scripts and templates are never read for one.
export function htmlContainers(html: string, names: ReadonlySet<string>): { name: string; body: string }[] {
  const out: { name: string; body: string }[] = []
  let open: { name: string; content: number; depth: number } | null = null
  for (const tag of tags(html, {})) {
    if (tag.hidden || !names.has(tag.name)) continue
    if (!tag.closing) {
      if (!open) open = { name: tag.name, content: tag.end, depth: 1 }
      else if (tag.name === open.name) open.depth++
    } else if (open && tag.name === open.name && --open.depth === 0) {
      out.push({ name: open.name, body: html.slice(open.content, tag.start) })
      open = null
    }
  }
  return out
}
