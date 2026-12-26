import { pageHttpFailure, pageTransportFailure, type PageReadFailure } from '../evals/page-read-failure.ts'
import { parse, type DefaultTreeAdapterMap } from 'parse5'
import { htmlHeadings, jsonLdBodies, stripHtml, visibleHtml, visibleMarkup } from '../page-markup.ts'
import { sectionEvidence, type HeadingSection } from '../section-evidence.ts'
import { publicPeople } from '../contacts/public-schema.ts'
import { isPeopleNavigationPath, peoplePageKind } from '../search/people-pages.ts'
import { reserveScanSpend, unitCostUsd } from './spend-cap.ts'
import { scanLookupAll, scanLookupCb } from '../net/scan-dns.ts' // #1463: c-ares, never a libuv pool thread
import https from 'node:https'
import { revealEmails } from '../people/email-reveal.ts'
import { isPersonName } from '../people/job-title-name.ts'
import { isIP } from 'node:net'
import { brregRecordRef, renderBrregRecord } from '../sources/brreg-record.ts'
import { atsPageText, atsPostingRef, atsRecord, atsRecordUrl, isAtsRecordUrl, type BoardIdentity } from '../sources/ats-posting.ts'
import { withAtsReadSlot } from './ats-read-slots.ts' // #1127: at most ATS_RECORD_CONCURRENCY board record reads at a time per scan

// published: the page's OWN publication metadata (never modified/updated), YYYY-MM-DD. postedAt (#533): set only when the
// page is a public ATS board's own API record for exactly this posting URL (lib/sources/ats-posting.ts): the board's
// first-published day for it, the posting's own structured publish date (#460).
// board: set only for a posting read through its board's API record (#1126); the identity the verifier matches instead of the title
// finalUrl: where the redirects ended, set only when a redirect was followed.
// lined: the same text with a line break where the page starts a new heading, paragraph, list item or table cell. Read for the search only.
// heading_sections: the stretches of a contact page that sit under an outside or staff heading (lib/section-evidence.ts).
export interface Page { text: string; lined?: string; title: string; retrievedAt: number; finalUrl?: string; published?: string | null; structured?: string[]; postedAt?: string | null; board?: BoardIdentity; navigation_links?: string[]; navigation_hints?: NavigationHint[]; structured_contacts?: import('../contacts/public-schema.ts').PublicPerson[]; shared_mailboxes?: string[]; heading_sections?: HeadingSection[] }

// True only for addresses on the public internet. Everything private, loopback,
// link-local, cloud-metadata, CGNAT, multicast or reserved is refused.
export function isPublicIp(ip: string): boolean {
  const v = isIP(ip)
  if (v === 4) {
    const [a, b, c] = ip.split('.').map(Number)
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false
    if (a === 169 && b === 254) return false
    if (a === 172 && b >= 16 && b <= 31) return false
    if (a === 192 && b === 168) return false
    if (a === 100 && b >= 64 && b <= 127) return false
    if (a === 192 && b === 0 && c === 0) return false
    if (a === 198 && (b === 18 || b === 19)) return false
    return true
  }
  if (v === 6) {
    const x = ip.toLowerCase()
    const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isPublicIp(mapped[1])
    if (x === '::' || x === '::1') return false
    if (/^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith('ff')) return false
    return true
  }
  return false
}

// Checked at connect time on the address actually used, so DNS rebinding cannot swap in a private IP.
export function guardedLookup(hostname: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) {
  scanLookupCb(hostname, (err, addrs) => {
    if (err) return cb(err)
    if (addrs.length === 0 || addrs.some(a => !isPublicIp(a.address))) return cb(new Error('blocked_address'))
    if (options?.all) return cb(null, addrs)
    cb(null, addrs[0].address, addrs[0].family)
  })
}

const MAX_BYTES = 1_500_000
// #533: an Ashby board record lists every posting with its text (Ashby has no single-posting endpoint), so a large
// company's board is bigger than a page; it is read up to this bound. A body cut at the bound does not parse and is a
// failed read, never a page.
const ATS_RECORD_MAX_BYTES = 12_000_000
const MAX_REDIRECTS = 3
const TIMEOUT_MS = Number(process.env.SCAN_PAGE_TIMEOUT_MS || 10_000)
// The PAID render request (reserved 'render' on the scan's spend cap) is given up on after this; exported for the
// stale-running lease floor (lib/scan/store.ts MIN_STALE_RUNNING_S takes the max over the paid call paths).
export const RENDER_TIMEOUT_MS = 35_000

// timeoutMs/lookup are injectable for tests only. The socket 'timeout' below is INACTIVITY-based, so a
// slow-drip server that sends a byte every few seconds never trips it: the absolute timer is what bounds
// the whole request (headers + body) and always settles the promise.
type RawPageRead = { status: number; location?: string; type: string; body: string; bodyFailure?: 'not_html' | 'too_large' }
export function once(url: URL, timeoutMs = TIMEOUT_MS, lookup: typeof guardedLookup = guardedLookup, signal?: AbortSignal): Promise<RawPageRead> {
  if (signal?.aborted) return Promise.reject(new Error('aborted'))   // cancelled before it started: no connection is made
  return new Promise((resolveRaw, rejectRaw) => {
    const onAbort = () => { req.destroy(new Error('aborted')); reject(new Error('aborted')) }   // a cancelled / timed-out caller destroys the socket: nothing keeps running behind it
    const resolve = (v: RawPageRead) => { clearTimeout(hard); signal?.removeEventListener('abort', onAbort); resolveRaw(v) }
    const reject = (e: unknown) => { clearTimeout(hard); signal?.removeEventListener('abort', onAbort); rejectRaw(e) }
    const req = https.request(
      url,
      { method: 'GET', lookup: lookup as never, timeout: timeoutMs, headers: { 'user-agent': 'dazl-evidence-check/1.0', accept: jsonRecordUrl(url.toString()) ? 'application/json' : 'text/html,text/plain;q=0.9', 'accept-encoding': 'identity' } },
      res => {
        const status = res.statusCode ?? 0
        const type = String(res.headers['content-type'] ?? '')
        if (status >= 300 && status < 400) {
          res.resume()
          return resolve({ status, location: String(res.headers.location ?? ''), type, body: '' })
        }
        // The only non-HTML documents a page read accepts: the Norway register's own API record for an entity (#763) and a
        // public ATS board's API record for a posting (#533), each rendered below. No other JSON is read.
        const registryRecord = jsonRecordUrl(url.toString()) && /^application\/json\b/i.test(type)
        if (!registryRecord && !/^text\/(html|plain)|application\/xhtml/i.test(type)) {
          res.destroy()
          return resolve({ status, type, body: '', bodyFailure: 'not_html' })
        }
        const chunks: Buffer[] = []
        let n = 0
        const cap = isAtsRecordUrl(url.toString()) ? ATS_RECORD_MAX_BYTES : MAX_BYTES
        res.on('data', (c: Buffer) => {
          n += c.length
          if (n > cap) { res.destroy(); resolve({ status, type, body: Buffer.concat(chunks).toString('utf8'), bodyFailure: 'too_large' }) } else chunks.push(c)
        })
        res.on('end', () => resolve({ status, type, body: Buffer.concat(chunks).toString('utf8') }))
        res.on('error', reject)
        res.on('close', () => reject(new Error('aborted'))) // no-op once already settled
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    const hard = setTimeout(() => { req.destroy(new Error('timeout')); reject(new Error('timeout')) }, timeoutMs)
    req.on('error', reject)
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    req.end()
  })
}

// #533: several postings of one company cite the same Ashby board record (the whole board): one successful read serves
// them all for a short while, so a scan never downloads the same board once per posting. Only a 2xx answer is kept (a
// refusal, an error or a thrown read is dropped, so the next posting asks again). Public data, keyed by the exact API
// URL; bounded to BOARD_MEMO_BYTES of bodies in total and BOARD_MEMO_MS each. A read in flight is counted once it ends,
// so concurrent reads of different boards can pass the bound briefly (each read is itself capped at ATS_RECORD_MAX_BYTES).
// The shared read is not tied to any one caller's abort signal: a caller whose signal fires stops waiting at once (its
// read fails), and the read goes on for the other callers, ending within the request timeout once it has started. A read
// still queued for a slot (#1127, lib/scan/ats-read-slots.ts) when its LAST caller has given up is never started.
const BOARD_MEMO_MS = 120_000, BOARD_MEMO_BYTES = 24_000_000
type BoardEntry = { at: number; read: ReturnType<typeof once>; bytes: number; waiting: number; idle: () => void }
const boardMemo = new Map<string, BoardEntry>()
const memoBytes = () => [...boardMemo.values()].reduce((a, m) => a + m.bytes, 0)
// One caller's wait on the shared read: a caller with no signal waits for it to settle; one with a signal leaves on abort.
function awaitBoard(entry: BoardEntry, signal?: AbortSignal): ReturnType<typeof once> {
  if (signal?.aborted) return Promise.reject(new Error('aborted'))
  entry.waiting++
  if (!signal) return entry.read
  return new Promise((resolve, reject) => {
    const onAbort = () => { if (--entry.waiting === 0) entry.idle(); reject(new Error('aborted')) }
    signal.addEventListener('abort', onAbort, { once: true })
    entry.read.then(v => { signal.removeEventListener('abort', onAbort); resolve(v) }, e => { signal.removeEventListener('abort', onAbort); reject(e) })
  })
}
function boardRead(url: URL, signal?: AbortSignal): ReturnType<typeof once> {
  const k = url.toString(), now = Date.now()
  for (const [key, m] of boardMemo) if (now - m.at > BOARD_MEMO_MS) boardMemo.delete(key)
  const hit = boardMemo.get(k)
  if (hit) return awaitBoard(hit, signal)
  if (signal?.aborted) return Promise.reject(new Error('aborted'))
  // shared, so not tied to one caller's abort signal; queued for a slot of this scan (#1127) and left unstarted once no caller
  // waits any more (idle); the request timeout starts when the read does
  const queued = new AbortController(), state = { started: false }
  const read = withAtsReadSlot(() => { state.started = true; return once(url, TIMEOUT_MS, guardedLookup) }, queued.signal)
  const entry: BoardEntry = { at: now, read, bytes: 0, waiting: 0, idle: () => { if (state.started) return; if (boardMemo.get(k) === entry) boardMemo.delete(k); queued.abort() } }
  boardMemo.set(k, entry)
  read.then(r => {
    if (r.status < 200 || r.status >= 300) { boardMemo.delete(k); return }
    entry.bytes = r.body.length
    // oldest first until the bodies kept fit the bound (this one included: a single board over the bound is not kept)
    for (const key of boardMemo.keys()) { if (memoBytes() <= BOARD_MEMO_BYTES) break; boardMemo.delete(key) }
  }, () => { if (boardMemo.get(k) === entry) boardMemo.delete(k) })
  return awaitBoard(entry, signal)
}
export const resetBoardMemo = () => boardMemo.clear()

const jsonRecordUrl = (u: string): boolean => !!brregRecordRef(u) || isAtsRecordUrl(u)

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
// exported (#767): the careers adapter quotes Greenhouse content from exactly this rendering, so its quote is on the verifier's page
export function decode(s: string): string {
  return s
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (_, e: string) => {
      if (e[0] === '#') {
        const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
        return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : ' '
      }
      return ENT[e.toLowerCase()] ?? ' '
    })
}

// The page's own publication date from its markup: schema.org datePublished / datePosted (JSON-LD or microdata), article:published_time,
// <time datetime> marked published/pubdate. Modified/updated stamps are update times, not event days, and are never read.
export function publishedDate(html: string): string | null {
  const head = html.slice(0, 400_000)
  const cands: string[] = []
  for (const m of head.matchAll(/"(?:datePublished|datePosted)"\s*:\s*"([^"]{8,40})"/gi)) cands.push(m[1])
  for (const m of head.matchAll(/<meta\b[^>]*?(?:property|name|itemprop)\s*=\s*["'](?:article:published_time|og:published_time|datePublished|datePosted|pubdate|publish[-_]date|date)["'][^>]*?content\s*=\s*["']([^"']{8,40})["']/gi)) cands.push(m[1])
  for (const m of head.matchAll(/<meta\b[^>]*?content\s*=\s*["']([^"']{8,40})["'][^>]*?(?:property|name|itemprop)\s*=\s*["'](?:article:published_time|og:published_time|datePublished|datePosted|pubdate|publish[-_]date)["']/gi)) cands.push(m[1])
  for (const m of head.matchAll(/<time\b[^>]*?(?:pubdate|itemprop\s*=\s*["']datePublished["']|class\s*=\s*["'][^"']*publish[^"']*["'])[^>]*?datetime\s*=\s*["']([^"']{8,40})["']/gi)) cands.push(m[1])
  for (const m of head.matchAll(/<time\b[^>]*?datetime\s*=\s*["']([^"']{8,40})["'][^>]*?(?:pubdate|itemprop\s*=\s*["']datePublished["']|class\s*=\s*["'][^"']*publish[^"']*["'])/gi)) cands.push(m[1])
  // Exactly ONE distinct publication day across all of the page's markup. Two or more (a news list, several articles, an unrelated JSON-LD
  // entity beside the page's own) mean none of them can be tied to this quote, so none is reported.
  const days = new Set<string>()
  for (const c of cands) {
    const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(c.trim()); if (!d) continue
    const y = +d[1], mo = +d[2], da = +d[3]
    const t = new Date(Date.UTC(y, mo - 1, da)); if (y >= 2000 && y <= 2100 && t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === da) days.add(t.toISOString().slice(0, 10))
  }
  return days.size === 1 ? [...days][0] : null
}

// The raw schema.org JSON-LD blocks of a page (capped), kept so a dated entity the page itself declares (an Event's startDate, a JobPosting's datePosted) can be read later by scan/structured-date.ts.
export function ldJsonBlocks(html: string): string[] {
  const out: string[] = []
  for (const body of jsonLdBodies(html.slice(0, 600_000))) { if (body.length <= 40_000) out.push(body); if (out.length >= 8) break }
  return out
}
// Some boards print the vacancy title but put its detail link only in a
// schema.org ItemList. Keep these separate from automatic navigation. Neither
// the list nor a URL is a posting, a contact or a source of dates.
export interface JobLink { title: string; url: string }
export function buyerJobLinks(blocks: readonly string[], base: string): JobLink[] {
  const origin = URL.parse(base)
  if (!origin || origin.protocol !== 'https:' || origin.port || origin.username || origin.password) return []
  const links = new Map<string, JobLink>()
  for (const block of blocks.slice(0, 8)) {
    if (block.length > 40_000 || !block.includes('ItemList')) continue
    let list
    try { list = JSON.parse(block) } catch { continue }
    if (list?.['@type'] !== 'ItemList' || !Array.isArray(list.itemListElement)) continue
    for (const item of list.itemListElement.slice(0, 24)) {
      if (item?.['@type'] !== 'ListItem' || typeof item.name !== 'string' || typeof item.url !== 'string') continue
      const title = item.name.trim()
      if (!title || title.length > 150 || item.url.length > 400) continue
      const url = URL.parse(item.url)
      // Only absolute, literal paths on the same origin. No credentials,
      // query strings, redirects encoded in the path, or URL repair.
      if (!url || item.url !== origin.origin + url.pathname || url.href === origin.href ||
          !/^\/jobs?\/[a-z0-9][a-z0-9_-]{2,250}\/?$/i.test(url.pathname)) continue
      links.set(url.href, { title, url: url.href })
      if (links.size === 3) return [...links.values()]
    }
  }
  return [...links.values()]
}
// On a single listing a directory may print both the original board record
// and a form for that same job. Only the literal detail URL is a research
// hint. It does not establish the employer, the role or the posting date.
function linkedPosting(html:string, origin:URL):string|null {
 if(origin.protocol!=='https:'||origin.port||origin.username||origin.password||
   !/^\/jobs?\/[a-z0-9][a-z0-9_-]{2,250}\/?$/i.test(origin.pathname))return null
 let id:string|undefined, detail:string|undefined, form=false
 for(const a of html.matchAll(/<a\b([^>]*)>/gi)){
  const href=/\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(' '+a[1])
  const value=href?.[1]??href?.[2]
  if(!value||value.length>400||!value.startsWith('https://'))continue
  const ref=atsPostingRef(value)
  if(!ref)continue
  const u=new URL(value)
  if(value!==u.origin+u.pathname||u.pathname.includes('//')||u.pathname.endsWith('/'))continue
  const record=atsRecordUrl(ref)
  if(id&&id!==record)return null
  id=record
  if(/\/(?:apply|application)$/.test(u.pathname))form=true
  else detail=value
 }
 return form&&detail?detail:null
}

// A browser resolves relative links against the first <base href> in the
// document, read against the page's own address. One inside a comment, script
// or template is not part of the document. A base that does not parse, or is
// not https, falls back to the page's address, so it never turns links into
// targets the reader refuses.
function documentBase(clean:string,page:URL):URL{
 for(const b of clean.matchAll(/<base(?=[\s/>])([^>]*)>/gi)){
  const href=/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(' '+b[1])
  if(!href)continue
  const declared=URL.parse(decode(href[1]??href[2]??href[3]),page)
  return declared?.protocol==='https:'?declared:page
 }
 return page
}

export type NavigationHint = { url: string; kind: number }

type MarkupNode = DefaultTreeAdapterMap['node']
function visibleNavigationLabels(html:string):Map<number,string>{
 const labels=new Map<number,string[]>(),root=parse(html,{sourceCodeLocationInfo:true}) as MarkupNode
 const stack:{node:MarkupNode;anchor?:number}[]=[{node:root}]
 let visited=0
 while(stack.length&&++visited<=50_000){
  const {node,anchor}=stack.pop()!
  let current=anchor
  if('tagName' in node){
   const attr=(name:string)=>node.attrs.find(a=>a.name===name)?.value
   const style=attr('style')??'',classes=attr('class')??''
   const responsive=/(?:^|\s)(?:(?:sm|md|lg|xl|2xl):(?:block|inline|inline-block|flex|inline-flex|grid|inline-grid|table)|d-(?:sm|md|lg|xl|xxl)-(?:block|inline|inline-block|flex|inline-flex|grid|table))(?:\s|$)/i.test(classes)
   if(attr('hidden')!==undefined||attr('aria-hidden')?.trim().toLowerCase()==='true'||
      /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)||
      /(?:^|\s)(?:invisible|sr-only|visually-hidden)(?:\s|$)/i.test(classes)||
      !responsive&&/(?:^|\s)(?:hidden|d-none)(?:\s|$)/i.test(classes))continue
   if(node.tagName==='a'&&node.sourceCodeLocation){current=node.sourceCodeLocation.startOffset;labels.set(current,[])}
  }else if(node.nodeName==='#text'&&'value' in node&&current!==undefined)labels.get(current)?.push(node.value)
  if('childNodes' in node)for(let i=node.childNodes.length-1;i>=0;i--)stack.push({node:node.childNodes[i],anchor:current})
 }
 return new Map([...labels].map(([index,parts])=>[index,parts.join(' ')]))
}

// Labels guide page selection only; they do not establish employment or a recipient.
export function buyerNavigation(html:string,base:string):{navigation_links:string[];navigation_hints:NavigationHint[]}{
 const origin=new URL(base),out=new Set<string>(),hints=new Map<string,number>()
 const clean=visibleHtml(html),labels=visibleNavigationLabels(clean)
 const posting=linkedPosting(clean,origin)
 if(posting)out.add(posting)
 const from=documentBase(clean,origin)
 for(const a of clean.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)){
  const href=/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(' '+a[1])
  if(!href)continue
  try{
   const u=new URL(decode(href[1]??href[2]??href[3]),from)
   if(u.protocol!=='https:'||u.username||u.password||u.port&&u.port!=='443'||u.hostname.replace(/^www\./,'')!==origin.hostname.replace(/^www\./,''))continue
   const label=(labels.get(a.index??-1)??'').replace(/[^\p{L}\p{N}]+/gu,'-').replace(/^-|-$/g,'')
   const hint=isPeopleNavigationPath('/'+label)?peoplePageKind('/'+label):-1
   if(hint>=0&&(hints.has(u.href)||hints.size<24))hints.set(u.href,Math.min(hints.get(u.href)??hint,hint))
   if(!/staff|team|people|leadership|contact|about|news|press|blog|career|jobs|vacanc|events|project|portfolio|case.stud/i.test(u.pathname+' '+a[2])&&!isPeopleNavigationPath(u.pathname))continue
   if(out.size<24)out.add(u.href)
  }catch{ /* a malformed navigation target is not a request */ }
 }
 return {navigation_links:[...out],navigation_hints:[...hints].map(([url,kind])=>({url,kind}))}
}
export function buyerNavigationLinks(html:string,base:string):string[]{
 return buyerNavigation(html,base).navigation_links
}

// Tags that start a new statement on the page. <br> and <span> are not here: a sentence often runs on across them.
const BLOCK_TAG = /<\/?(?:h[1-6]|p|div|section|article|header|footer|nav|main|aside|ul|ol|li|dl|dt|dd|table|tr|td|th|blockquote|figcaption|form|button|option|hr)\b[^<>]*>/gi
export function htmlToText(html: string, includeEmailLinks = false): { text: string; lined?: string; title: string; published: string | null; structured: string[]; shared_mailboxes?: string[]; heading_sections?: HeadingSection[] } {
  const body = visibleHtml(html)
  const title = decode(body.match(/<title[^<>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '')
  // Keep each published address at its source. Appending a deduplicated list to the
  // page invents a relationship between unrelated mailboxes and the last staff card.
  const content = includeEmailLinks ? revealEmails(body).replace(/&commat;/gi, '@').replace(/&period;/gi, '.')
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (whole, attributes: string, label: string) => {
      const attrs = ' ' + attributes
      if ([...attrs.matchAll(/\shref\s*=/gi)].length !== 1) return whole
      const target = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs)
      const raw = target?.[1] ?? target?.[2] ?? target?.[3] ?? ''
      if (!/^mailto:/i.test(raw)) return whole
      try {
        const recipients = decodeURIComponent(decode(raw.slice(7)).split('?')[0]).split(/[,;]/).map(s => s.trim())
        if (!recipients.every(s => /^[a-z0-9._%+-]{1,64}@[a-z0-9.-]+\.[a-z]{2,}$/i.test(s))) return whole
        // A group link is a list, not a single directly attributed recipient.
        if (recipients.length > 1) return ` ${label} [${recipients.join(', ')}] `
        const address = recipients[0]
        if (decode(stripHtml(label)).trim().toLowerCase() === address.toLowerCase()) return whole
        return ` ${label} ${address} `
      } catch { return whole }
    }) : body
  const text = decode(stripHtml(content)).replace(/\s+/g, ' ').trim()
  const lined = includeEmailLinks ? decode(stripHtml(content.replace(/\s+/g, ' ').replace(BLOCK_TAG, tag => `\u2029${tag}`))).split('\u2029').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n') : null
  const heading_sections = includeEmailLinks ? sectionEvidence(content, htmlHeadings(content), part => decode(stripHtml(part)).replace(/\s+/g, ' ').trim()) : []
  return { text, ...(lined ? { lined } : {}), ...(heading_sections.length ? { heading_sections } : {}), title: title.replace(/\s+/g, ' ').trim().slice(0, 300), published: publishedDate(html), structured: ldJsonBlocks(html),
    ...(includeEmailLinks ? { shared_mailboxes: sharedStaffMailboxes(html) } : {}) }
}

// Owner ruling (#2251): an address a company's page prints in the sections of two or more named people and in the page's own footer
// is the company's shared mailbox, not one person's email. A person's section is the widest element around a heading that names
// them and holds no other person-name heading of the same or a higher rank (an article, a div or list-item card, or a section inside
// another; a lower-rank subheading under the name stays inside), short of the body and of any element holding the page footer; a
// title may follow the name after a comma. The page footer is a <footer> outside every
// article, aside, nav and section, as HTML defines the body's footer, and headings inside a footer name no staff. One person
// written twice, with or without a middle initial or an honorific, counts once. Only what a visitor sees counts, and a mail link to
// several recipients at once attributes none of them. The verifier refuses such an address as a person's email (lib/discover/enrich.ts
// verifyContact); the website read keeps it as the company's contact (lib/connectors/sitecrawl.ts).
const MAILBOX = /[a-z0-9._%+-]{1,64}@(?:[a-z0-9-]+\.)+[a-z]{2,}/gi
const ONE_MAILBOX = new RegExp(`^${MAILBOX.source}$`, 'i')
const SECTIONING = new Set(['article', 'aside', 'nav', 'section', 'footer'])
type MarkupElement = DefaultTreeAdapterMap['element']
export function sharedStaffMailboxes(html: string): string[] {
  if (!/<footer\b/i.test(html)) return []
  const markup = visibleMarkup(revealEmails(html))
  const plain = (fragment: string) => decode(stripHtml(fragment)).replace(/\s+/g, ' ').trim()
  const outer = (el: MarkupElement) => el.sourceCodeLocation ? markup.slice(el.sourceCodeLocation.startOffset, el.sourceCodeLocation.endOffset) : ''
  const mailboxes = (fragment: string) => {
    const out = new Set((plain(fragment).match(MAILBOX) ?? []).map(a => a.toLowerCase()))
    for (const link of fragment.matchAll(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)) {
      const href = decode(link[1] ?? link[2] ?? link[3] ?? '').trim()
      if (!/^mailto:/i.test(href)) continue
      let recipients: string[]
      try { recipients = decodeURIComponent(href.slice(7).split('?')[0]).split(/[,;]/).map(r => r.trim()).filter(Boolean) } catch { continue }
      if (recipients.length === 1 && ONE_MAILBOX.test(recipients[0])) out.add(recipients[0].toLowerCase())
    }
    return out
  }
  const person = (heading: string) => {
    const name = plain(heading).split(',')[0].trim()
    if (!isPersonName(name)) return null
    const words = name.replace(/^(?:dr|mr|mrs|ms|mx|prof)\.?\s+/i, '').toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
      .split(/[^\p{L}]+/u).filter(w => w.length > 1)
    return words.length >= 2 ? `${words[0]} ${words.at(-1)}` : words.join(' ')
  }
  const parent = new Map<MarkupElement, MarkupElement | null>(), footers: MarkupElement[] = [], named: { heading: MarkupElement; who: string; rank: number }[] = []
  const stack: { node: MarkupNode; up: MarkupElement | null; sectioned: boolean; inFooter: boolean }[] =
    [{ node: parse(markup, { sourceCodeLocationInfo: true }) as MarkupNode, up: null, sectioned: false, inFooter: false }]
  for (let visited = 0; stack.length && ++visited <= 50_000; ) {
    const { node, up, sectioned, inFooter } = stack.pop()!
    let here = up, inSection = sectioned, footer = inFooter
    if ('tagName' in node) {
      parent.set(node, up); here = node
      if (node.tagName === 'footer') { if (!sectioned) footers.push(node); footer = true }
      else if (!inFooter && /^h[1-6]$/.test(node.tagName)) { const who = person(outer(node)); if (who) named.push({ heading: node, who, rank: Number(node.tagName[1]) }) }
      if (SECTIONING.has(node.tagName)) inSection = true
    }
    if ('childNodes' in node) for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push({ node: node.childNodes[i], up: here, sectioned: inSection, inFooter: footer })
  }
  if (!footers.length || named.length < 2) return []
  const ancestors = function* (el: MarkupElement) { for (let p = parent.get(el); p; p = parent.get(p)) yield p }
  const ranksIn = new Map<MarkupElement, number[]>(), holdsFooter = new Set<MarkupElement>()
  for (const { heading, rank } of named) for (const p of ancestors(heading)) ranksIn.set(p, [...ranksIn.get(p) ?? [], rank])
  for (const footer of footers) for (const p of ancestors(footer)) holdsFooter.add(p)
  const footerMail = new Set(footers.flatMap(footer => [...mailboxes(outer(footer))]))
  const people = new Map<string, Set<string>>()
  for (const { heading, who, rank } of named) {
    let section = heading
    for (const p of ancestors(heading)) {
      if (p.tagName === 'body' || p.tagName === 'html' || (ranksIn.get(p) ?? []).filter(r => r <= rank).length !== 1 || holdsFooter.has(p)) break
      section = p
    }
    for (const address of mailboxes(outer(section))) if (footerMail.has(address)) people.set(address, (people.get(address) ?? new Set()).add(who))
  }
  return [...people].filter(([, who]) => who.size >= 2).map(([address]) => address)
}

export type FetchFail = { fail: 'blocked' | 'js_required' | 'not_found' | 'error' | 'refused' }
export const isFail = (r: Page | FetchFail | null): r is FetchFail => !!r && 'fail' in r

const CHALLENGE = /just a moment|attention required|access denied|verify you are (a )?human|are you a robot|captcha|cf-chl|enable javascript and cookies/i
const NEEDS_JS = /enable javascript|requires javascript|javascript is (required|disabled)|you need to enable javascript/i
const EMPTY_SHELL = /<div[^>]+id=["'](root|__next|app|__nuxt)["'][^>]*>\s*<\/div>/i

// Why a page gave us (almost) nothing: a bot wall, or a JavaScript-only shell.
export function classifyThin(html: string, text: string): 'blocked' | 'js_required' | null {
  if (text.length >= 400) return null
  if (CHALLENGE.test(html)) return 'blocked'
  if (NEEDS_JS.test(html) || EMPTY_SHELL.test(html) || (/<script/i.test(html) && text.length < 120)) return 'js_required'
  return null
}

// Optional rendering service (Browserless-compatible POST {SCAN_RENDER_URL}/content), used only
// for pages that came back blocked or JavaScript-only. The browser runs OUTSIDE this process.
// The operator must run it in a network that cannot reach internal addresses: this process
// can check the URL's DNS before handing it over, but cannot control the browser's own lookups.
export async function renderViaService(rawUrl: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const base = process.env.SCAN_RENDER_URL
  if (!base) return null
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const addrs = isIP(host) ? [host] : (await scanLookupAll(host)).map(x => x.address)
    if (addrs.length === 0 || addrs.some(a => !isPublicIp(a))) return null
    const token = process.env.SCAN_RENDER_TOKEN
    // Inside a scan: one render reserved on the scan's spend cap first (lib/scan/spend-cap.ts); a refusal is caught
    // below and renders nothing.
    const hold = await reserveScanSpend('render', () => unitCostUsd('render', 1))
    let res: Response
    try {
      res = await fetchImpl(`${base.replace(/\/$/, '')}/content${token ? `?token=${encodeURIComponent(token)}` : ''}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: u.toString(), gotoOptions: { waitUntil: 'networkidle2', timeout: 20_000 } }),
        signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
      })
    } catch (e) { hold?.uncertain(); throw e } // timeout / dropped connection after send: may have been billed, the row stays 'reserved' and the attempt stops paying (#363)
    if (hold) { if (res.ok || [400, 401, 403, 404, 413, 429].includes(res.status)) { await hold.settle(res.ok ? hold.usd : null); if (!res.ok) hold.rejected(res.status) } else hold.uncertain() }
    if (!res.ok) return null
    const html = await res.text()
    return html.length > 0 && html.length <= MAX_BYTES ? html : null
  } catch {
    return null
  }
}

// Fetches a public https page and says why when it cannot. Private addresses are never contacted.
type HopPolicy = {
  allow: (url: URL) => boolean
  blocked: (url: URL) => void
  includeEmailLinks?: boolean
  includeNavigationLinks?: boolean
  preferLiteralAts?: boolean
  onFailure?: (reason: PageReadFailure) => void
}

export async function fetchPageDetailed(rawUrl: string, render: (url: string) => Promise<string | null> = renderViaService, signal?: AbortSignal, hopPolicy?: HopPolicy): Promise<Page | FetchFail> {
  const posting = atsPostingRef(rawUrl)
  // This includes EU Lever postings at https://jobs.eu.lever.co, whose records use the EU API.
  if (posting && hopPolicy?.preferLiteralAts) {
    const literal = await fetchPageRead(rawUrl, render, signal, hopPolicy, null)
    if ('text' in literal || signal?.aborted) return literal
    const recordUrl = atsRecordUrl(posting)
    return fetchPageRead(rawUrl, render, signal, {
      ...hopPolicy,
      allow: next => next.href === recordUrl,
    }, posting)
  }
  // Ordinary ATS evidence uses the board's own API record.
  return fetchPageRead(rawUrl, render, signal, hopPolicy, posting)
}

async function fetchPageRead(
  rawUrl: string, render: (url: string) => Promise<string | null>, signal: AbortSignal | undefined,
  hopPolicy: HopPolicy | undefined, posting: ReturnType<typeof atsPostingRef>,
): Promise<Page | FetchFail> {
  const failed = (fail: FetchFail['fail'], reason: PageReadFailure = 'other'): FetchFail => {
    hopPolicy?.onFailure?.(reason)
    return { fail }
  }
  try {
    let url = new URL(posting ? atsRecordUrl(posting) : rawUrl)
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return failed('refused', 'skipped_by_rule')
      if (hopPolicy && !hopPolicy.allow(url)) return failed('refused', 'skipped_by_rule')
      const host = url.hostname.replace(/^\[|\]$/g, '')
      if (isIP(host) && !isPublicIp(host)) return failed('refused', 'skipped_by_rule')
      if (signal?.aborted) return failed('error', pageTransportFailure(signal.reason, signal))
      // #1127: every request leg to a board API host takes a slot of this scan (a translated posting, a direct API URL, a redirect onto the API host)
      const r = posting?.kind === 'ashby' && i === 0 ? await boardRead(url, signal) : isAtsRecordUrl(url.toString()) ? await withAtsReadSlot(() => once(url, TIMEOUT_MS, guardedLookup, signal), signal) : await once(url, TIMEOUT_MS, guardedLookup, signal)
      if (r.status >= 300 && r.status < 400) {
        if (!r.location) return failed('error')
        url = new URL(r.location, url)
        if (posting && !isAtsRecordUrl(url.toString())) return failed('error', 'skipped_by_rule') // a posting's record is never followed off the board API hosts
        continue
      }
      let thin: 'blocked' | 'js_required' | null = null
      const html = r.body
      if (r.status === 401 || r.status === 403 || r.status === 429) thin = 'blocked'
      else if (r.status === 404 || r.status === 410) return failed('not_found', 'not_found')
      else if (r.status < 200 || r.status >= 300) return failed('error', pageHttpFailure(r.status))
      else if (!html) return failed('error', r.bodyFailure ?? 'other')
      else if (posting) {
        // Only the record of exactly this posting, with its first-published day; a board that no longer lists it is a closed posting (not found). Any other answer
        // (HTML, a redirect to a foreign host) is a failed read, never a page.
        if (!/^application\/json\b/i.test(r.type) || !isAtsRecordUrl(url.toString())) return failed('error', 'not_html')
        let body: unknown = null
        try { body = JSON.parse(html) } catch { return failed('error', r.bodyFailure ?? 'other') }
        const rec = atsRecord(body, posting)
        if (rec === 'missing') return failed('not_found', 'not_found')
        if (!rec) return failed('error')
        const page = atsPageText(rec, rec.html ? htmlToText(decode(rec.description)).text : rec.description)
        return { text: page.text, title: page.title, board: page.board, retrievedAt: Math.floor(Date.now() / 1000), published: rec.posted, postedAt: rec.posted, structured: [] } // posted null: an undated page
      } else if (/^application\/json\b/i.test(r.type)) {
        // Only reachable for a registry record URL (once() empties every other non-HTML body). The record must be the entity the URL names and carry its registration date.
        const ref = brregRecordRef(rawUrl) ? brregRecordRef(url.toString()) : null; let rec: ReturnType<typeof renderBrregRecord> = null // a foreign URL that redirects to a record does not borrow the record's date
        try { rec = ref ? renderBrregRecord(JSON.parse(html), ref.id) : null } catch { rec = null }
        return rec ? { text: rec.text, title: rec.title, retrievedAt: Math.floor(Date.now() / 1000), published: null, structured: [] } : failed('error', r.bodyFailure ?? 'other')
      } else {
        const t = htmlToText(html, hopPolicy?.includeEmailLinks)
        thin = classifyThin(html, t.text)
        if (!thin) return t.text ? { ...t, ...(hopPolicy?.includeEmailLinks?{structured_contacts:publicPeople(t.structured)}:{}), ...(hopPolicy?.includeNavigationLinks?buyerNavigation(html,url.href):{}), ...(i ? { finalUrl: url.href } : {}), retrievedAt: Math.floor(Date.now() / 1000) } : failed('error', r.bodyFailure ?? 'other')
      }
      if (thin === 'blocked') hopPolicy?.blocked(url)
      // a board API that refused the record is a refusal: never sent to the rendering service
      if (posting) return failed(thin ?? 'error', thin === 'blocked' ? 'blocked' : r.bodyFailure ?? 'other')
      // blocked or JavaScript-only: try the rendering service if one is configured
      const rendered = await render(url.toString())
      if (rendered) {
        const t = htmlToText(rendered, hopPolicy?.includeEmailLinks)
        if (t.text.length >= 200 && !classifyThin(rendered, t.text)) return { ...t, ...(hopPolicy?.includeEmailLinks?{structured_contacts:publicPeople(t.structured)}:{}), ...(hopPolicy?.includeNavigationLinks?buyerNavigation(rendered,url.href):{}), ...(i ? { finalUrl: url.href } : {}), retrievedAt: Math.floor(Date.now() / 1000) }
      }
      return failed(thin, thin === 'blocked' ? 'blocked' : r.bodyFailure ?? 'other')
    }
    return failed('error')
  } catch (error) {
    return failed('error', pageTransportFailure(error, signal))
  }
}

// Compatibility wrapper: the page, or null on any failure.
export async function safeFetchPage(rawUrl: string): Promise<Page | null> {
  const r = await fetchPageDetailed(rawUrl)
  return isFail(r) ? null : r
}
