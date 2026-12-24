// A small read-only IMAP client (Refs #2122): enough to read new mail from the INBOX of a mailbox connected with an app
// password or with Microsoft sign-in (Refs #2402), and nothing that can change it. The only commands it can send are
// LOGIN or AUTHENTICATE XOAUTH2, EXAMINE INBOX (the read-only open),
// UID SEARCH, UID FETCH with BODY.PEEK (never sets \Seen) and LOGOUT. There is no code path for SELECT, STORE, COPY,
// MOVE, EXPUNGE or APPEND.
//   - TLS from the first byte on port 993, certificate checked against the hostname the person entered. No STARTTLS and
//     no plaintext port. The socket is opened to an address that resolved public (lib/net/public-fetch.ts), as for SMTP.
//   - Three time limits: opening the connection, each wait for the server, and the whole session. A byte limit on
//     everything the server sends in one session.
//   - Failures carry one of four fixed reasons. A server's own words are never kept: they can echo the sign-in.
import { isIP } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { defaultLookup, resolvePublic, type Lookup } from '../net/public-fetch.ts'
import { SignInRefused, type MailboxAuth } from './mailbox-auth.ts'

export type ImapFailure = 'unreachable' | 'sign_in' | 'timeout' | 'protocol'
const MESSAGES: Record<ImapFailure, string> = {
  unreachable: 'The incoming mail server could not be reached',
  sign_in: 'The incoming mail server refused the sign-in',
  timeout: 'The incoming mail server took too long to answer',
  protocol: 'The incoming mail server gave an answer that could not be read',
}
// tooLarge: the answer held one item bigger than this client accepts (a literal or a line over its limit). The reader
// (imap-monitor.ts) records that one message as unreadable and moves past it instead of failing on it every pass.
export class ImapError extends Error {
  readonly failure: ImapFailure
  readonly tooLarge: boolean
  constructor(failure: ImapFailure, tooLarge = false) { super(MESSAGES[failure]); this.failure = failure; this.tooLarge = tooLarge }
}

export interface ImapEndpoint { host: string; port: number; servername: string }
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
export const IMAP_TLS_PORT = 993

export async function imapEndpoint(rawHost: string, port: number, lookup: Lookup = defaultLookup): Promise<ImapEndpoint> {
  if (port !== IMAP_TLS_PORT) throw new ImapError('unreachable')
  const hostname = rawHost.trim().toLowerCase()
  const labels = hostname.split('.')
  if (hostname.length > 253 || isIP(hostname) || labels.length < 2 || !labels.every(label => DNS_LABEL.test(label))) throw new ImapError('unreachable')
  let addresses: Awaited<ReturnType<typeof resolvePublic>>
  try { addresses = await resolvePublic(hostname, lookup) } catch { throw new ImapError('unreachable') }
  if (!addresses) throw new ImapError('unreachable')
  return { host: addresses[0].address, port, servername: hostname }
}

// What the socket is opened with: the approved address, and the entered hostname for the certificate check.
export const imapTlsOptions = (e: ImapEndpoint) => ({ host: e.host, port: e.port, servername: e.servername, rejectUnauthorized: true as const, minVersion: 'TLSv1.2' as const })

// The bytes in and out of one connection. Production opens a TLS socket; tests hand in an in-process server.
export interface ImapWire { write(data: string): void; onData(cb: (chunk: Buffer) => void): void; onEnd(cb: () => void): void; close(): void }
export type ImapDial = (endpoint: ImapEndpoint, timeoutMs: number) => Promise<ImapWire>

export const dialTls: ImapDial = (endpoint, timeoutMs) => new Promise((resolve, reject) => {
  const socket = tlsConnect(imapTlsOptions(endpoint))
  let settled = false
  const fail = (failure: ImapFailure) => { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); reject(new ImapError(failure)) }
  const timer = setTimeout(() => fail('timeout'), timeoutMs)
  socket.once('error', () => fail('unreachable')) // includes a certificate that does not verify
  socket.once('secureConnect', () => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    socket.on('error', () => {}) // a later error ends the stream; the reader sees the close
    resolve({
      write: data => { socket.write(data) },
      onData: cb => { socket.on('data', cb) },
      onEnd: cb => { socket.once('close', cb) },
      close: () => { socket.destroy() },
    })
  })
})

// maxLine: the longest response line accepted. maxLiteral: the largest literal accepted, checked against the size the
// server announces before any of it is read. maxBytes: everything the server may send in one session.
export interface ImapLimits { connectMs: number; idleMs: number; totalMs: number; maxBytes: number; maxLine: number; maxLiteral: number }
export const IMAP_LIMITS: ImapLimits = { connectMs: 8_000, idleMs: 12_000, totalMs: 45_000, maxBytes: 12 * 1024 * 1024, maxLine: 1024 * 1024, maxLiteral: 1024 * 1024 }

// One response: its text, with each literal's bytes kept apart from the text so nothing inside a message is ever read
// as part of the server's answer.
type Piece = string | Buffer
interface Response { pieces: Piece[]; head: string }
// Pieces accepted in one response, and responses accepted to one command. What this client asks for needs a handful of
// pieces and at most one response per message listed (1000); a server that goes far past that is not answering the question.
const MAX_PIECES = 256
const MAX_RESPONSES = 10_000

class Reader {
  // Received bytes not yet consumed are buf[start, end). The buffer grows by doubling, so many small reads are copied
  // a bounded number of times each.
  private buf: Buffer = Buffer.alloc(0)
  private start = 0
  private end = 0
  // The response being read: the pieces found so far, and where its next line begins and has been searched to (both
  // counted from start). A response that arrives in many reads is parsed once, not from its first byte on every read.
  private pieces: Piece[] = []
  private pos = 0
  private searched = 0
  private literal = -1 // the size of the literal that starts at pos, or -1 between literals
  total = 0
  private ended = false
  private waiter: (() => void) | null = null
  private readonly limits: ImapLimits
  private readonly deadline: number
  constructor(wire: ImapWire, limits: ImapLimits, deadline: number) {
    this.limits = limits
    this.deadline = deadline
    wire.onData(chunk => {
      this.total += chunk.length
      // past the limit nothing more is kept; next() refuses on its next look
      if (this.total <= this.limits.maxBytes) this.keep(chunk)
      this.waiter?.()
    })
    wire.onEnd(() => { this.ended = true; this.waiter?.() })
  }

  private more(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ended) return reject(new ImapError('unreachable'))
      const left = this.deadline - Date.now()
      if (left <= 0) return reject(new ImapError('timeout'))
      const timer = setTimeout(() => { this.waiter = null; reject(new ImapError('timeout')) }, Math.min(this.limits.idleMs, left))
      this.waiter = () => { clearTimeout(timer); this.waiter = null; resolve() }
    })
  }

  private keep(chunk: Buffer): void {
    const used = this.end - this.start
    if (this.end + chunk.length > this.buf.length) {
      const next = used + chunk.length > this.buf.length / 2 ? Buffer.allocUnsafe(Math.max(16_384, 2 * (used + chunk.length))) : this.buf
      this.buf.copy(next, 0, this.start, this.end)
      this.buf = next
      this.start = 0
      this.end = used
    }
    chunk.copy(this.buf, this.end)
    this.end += chunk.length
  }

  // The next complete response in the buffer, or null when more bytes are needed.
  private take(): Response | null {
    for (;;) {
      const have = this.buf.subarray(this.start, this.end)
      if (this.literal >= 0) {
        const after = this.pos + this.literal
        if (have.length < after) return null // the literal being waited for is not all here yet
        this.pieces.push(Buffer.from(have.subarray(this.pos, after)))
        this.pos = this.searched = after
        this.literal = -1
      }
      const eol = have.indexOf('\r\n', this.searched, 'latin1')
      // a line that has not ended inside the limit never will be waited for, and one that did end is not accepted past it
      if ((eol < 0 ? have.length : eol) - this.pos > this.limits.maxLine) throw new ImapError('protocol', true)
      if (eol < 0) { this.searched = Math.max(this.pos, have.length - 1); return null } // the last byte may be half of an ending
      const line = have.subarray(this.pos, eol).toString('latin1')
      const literal = /\{(\d{1,9})\}$/.exec(line)
      if (!literal) {
        const pieces = [...this.pieces, line]
        this.start += eol + 2
        this.pieces = []
        this.pos = this.searched = 0
        return { pieces, head: typeof pieces[0] === 'string' ? pieces[0] : '' }
      }
      const size = Number(literal[1])
      if (size > this.limits.maxLiteral || size > this.limits.maxBytes || this.pieces.length >= MAX_PIECES) throw new ImapError('protocol', true)
      this.pieces.push(line.slice(0, literal.index))
      this.pos = this.searched = eol + 2
      this.literal = size
    }
  }

  async next(): Promise<Response> {
    for (;;) {
      if (this.total > this.limits.maxBytes) throw new ImapError('protocol')
      if (Date.now() > this.deadline) throw new ImapError('timeout')
      const r = this.take()
      if (r) return r
      await this.more()
    }
  }
}

// The items of one FETCH response, by name. A value is an atom, a quoted string, a literal or a parenthesised list
// (kept as its text); a literal's bytes are returned as they are, never scanned.
function fetchItems(pieces: Piece[]): Map<string, string | Buffer> | null {
  const items = new Map<string, string | Buffer>()
  const first = pieces[0]
  if (typeof first !== 'string') return null
  const open = /^\* \d+ FETCH \(/.exec(first)
  if (!open) return null
  let p = 0
  let text = first
  let i = open[0].length
  const nextPiece = (): boolean => { p++; const piece = pieces[p]; if (typeof piece !== 'string') return false; text = piece; i = 0; return true }
  for (let guard = 0; guard < 64; guard++) {
    while (text[i] === ' ') i++
    if (i >= text.length || text[i] === ')') return items
    // name: up to a space, with any [section] and <origin> kept whole
    let name = ''
    while (i < text.length && text[i] !== ' ') {
      if (text[i] === '[') { const end = text.indexOf(']', i); if (end < 0) return null; name += text.slice(i, end + 1); i = end + 1 } else name += text[i++]
    }
    while (text[i] === ' ') i++
    if (i >= text.length) {
      // the value is the literal that follows this text
      const literal = pieces[p + 1]
      if (!Buffer.isBuffer(literal)) return null
      items.set(name.toUpperCase(), literal)
      p++
      if (!nextPiece()) return items
      continue
    }
    if (text[i] === '"') {
      let j = i + 1, value = ''
      while (j < text.length && text[j] !== '"') { if (text[j] === '\\') j++; value += text[j] ?? ''; j++ }
      if (j >= text.length) return null
      items.set(name.toUpperCase(), value)
      i = j + 1
    } else if (text[i] === '(') {
      let depth = 0, j = i
      for (; j < text.length; j++) { if (text[j] === '"') { j++; while (j < text.length && text[j] !== '"') { if (text[j] === '\\') j++; j++ } } else if (text[j] === '(') depth++; else if (text[j] === ')' && --depth === 0) break }
      if (j >= text.length) return null
      items.set(name.toUpperCase(), text.slice(i, j + 1))
      i = j + 1
    } else {
      let j = i
      while (j < text.length && text[j] !== ' ' && text[j] !== ')') j++
      items.set(name.toUpperCase(), text.slice(i, j))
      i = j
    }
  }
  return null
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// INTERNALDATE "17-Jul-1996 02:44:25 -0700" as unix seconds, or null when it is not in that form.
function internalDate(value: unknown): number | null {
  const m = typeof value === 'string' ? /^\s?(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d\d):(\d\d):(\d\d) ([+-])(\d\d)(\d\d)$/.exec(value) : null
  if (!m) return null
  const month = MONTHS.findIndex(x => x.toLowerCase() === m[2].toLowerCase())
  if (month < 0) return null
  const utc = Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) / 1000
  const offset = (Number(m[8]) * 60 + Number(m[9])) * 60 * (m[7] === '-' ? -1 : 1)
  const at = utc - offset
  return Number.isSafeInteger(at) && at > 0 ? at : null
}
const uid32 = (v: unknown): number | null => { const n = typeof v === 'string' && /^\d{1,10}$/.test(v) ? Number(v) : NaN; return n >= 1 && n <= 0xffffffff ? n : null }

// A quoted string for LOGIN. Anything a quoted string cannot carry is refused before a connection is opened.
function quoted(value: string): string {
  if (!value || value.length > 1024 || /[^\x20-\x7e]/.test(value)) throw new ImapError('sign_in')
  return `"${value.replace(/[\\"]/g, '\\$&')}"`
}

// truncated: the header lines filled the whole allowance, so there may be more of them than was read
export interface ImapHeader { uid: number; internalDate: number | null; size: number | null; headers: Buffer; truncated: boolean }
export interface ImapMessage { uid: number; internalDate: number | null; raw: Buffer }
export interface ImapSession {
  /** Opens INBOX read-only. uidNext is the server's, or one past the highest UID when the server does not say. */
  examineInbox(): Promise<{ uidValidity: number; uidNext: number }>
  /** UIDs above afterUid, or of messages that arrived on or after a day (UTC), ascending. */
  searchUids(criteria: { afterUid: number } | { since: number }): Promise<number[]>
  /** The correlation headers only (From, In-Reply-To, References), at most maxBytes of them each: no body is downloaded. */
  fetchHeaders(uids: number[], maxBytes: number): Promise<ImapHeader[]>
  /** The first maxBytes of each message, without marking it read. */
  fetchBodies(uids: number[], maxBytes: number): Promise<ImapMessage[]>
  /** Everything the server has sent in this session so far, in bytes. */
  bytesRead(): number
  logout(): Promise<void>
}
export const IMAP_HEADER_FIELDS = 'FROM IN-REPLY-TO REFERENCES'

export interface ImapDeps { lookup?: Lookup; dial?: ImapDial; limits?: Partial<ImapLimits> }
type ImapMailbox = { host: string; port: number; username: string } & MailboxAuth

// SASL XOAUTH2's one message (developers.google.com/gmail/imap/xoauth2-protocol, which Microsoft follows): the address and
// the access token, separated by ^A. Neither may hold a control character, so neither can end the message early.
function xoauth2(username: string, token: string): string {
  if (!/^[\x21-\x7e]{1,320}$/.test(username) || !/^[\x21-\x7e]{1,16384}$/.test(token)) throw new ImapError('sign_in')
  return Buffer.from(`user=${username}\x01auth=Bearer ${token}\x01\x01`, 'utf8').toString('base64')
}

// Signs in and returns the session. A refused sign-in, an unreachable host or a silent server throws ImapError and
// leaves no connection open. A mailbox signed in to with an access token gets it first: a provider that refuses the
// stored sign-in is a refused sign-in, one that cannot be asked is an unreachable server, and no connection is opened.
export async function openImap(mailbox: ImapMailbox, deps: ImapDeps = {}): Promise<ImapSession> {
  const limits: ImapLimits = { ...IMAP_LIMITS, ...deps.limits }
  let login: string
  if ('password' in mailbox) login = `LOGIN ${quoted(mailbox.username)} ${quoted(mailbox.password)}`
  else {
    let token: string
    try { token = await mailbox.accessToken() } catch (e) { throw new ImapError(e instanceof SignInRefused ? 'sign_in' : 'unreachable') }
    login = `AUTHENTICATE XOAUTH2 ${xoauth2(mailbox.username, token)}`
  }
  // The session's time limit starts here, and the name lookup has the connection's own limit: a resolver that never
  // answers cannot hold the caller.
  const deadline = Date.now() + limits.totalMs
  const endpoint = await new Promise<ImapEndpoint>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ImapError('timeout')), limits.connectMs)
    imapEndpoint(mailbox.host, mailbox.port, deps.lookup).then(resolve, reject).finally(() => clearTimeout(timer))
  })
  const wire = await (deps.dial ?? dialTls)(endpoint, limits.connectMs)
  let closed = false
  const close = () => { if (!closed) { closed = true; try { wire.close() } catch { /* already gone */ } } }
  const reader = new Reader(wire, limits, deadline)
  let tags = 0
  // Sends one command and collects the untagged responses up to its tagged completion. Any failure closes the connection.
  // sasl: the command is an AUTHENTICATE with its whole answer on the line, so the server's one continuation can only be
  // its error report (XOAUTH2 sends one before refusing); an empty line ends the exchange and the tagged NO follows.
  const run = async (command: string, sasl = false): Promise<{ ok: boolean; untagged: Response[] }> => {
    if (closed) throw new ImapError('unreachable')
    try {
      const tag = `A${++tags}`
      wire.write(`${tag} ${command}\r\n`)
      const untagged: Response[] = []
      let challenged = false
      for (;;) {
        const r = await reader.next()
        if (r.head.startsWith('* ')) { if (/^\* BYE\b/i.test(r.head) && !/^LOGOUT$/.test(command)) throw new ImapError('unreachable'); if (untagged.push(r) > MAX_RESPONSES) throw new ImapError('protocol'); continue }
        if (r.head.startsWith(`${tag} `)) return { ok: /^OK\b/i.test(r.head.slice(tag.length + 1)), untagged }
        if (sasl && !challenged && r.head.startsWith('+')) { challenged = true; wire.write('\r\n'); continue }
        throw new ImapError('protocol') // a continuation request or another tag: this client never sends a literal
      }
    } catch (e) {
      close()
      throw e instanceof ImapError ? e : new ImapError('protocol')
    }
  }
  const must = async (command: string): Promise<Response[]> => {
    const r = await run(command)
    if (!r.ok) { close(); throw new ImapError('protocol') }
    return r.untagged
  }
  const uidSet = (uids: number[]): string => {
    if (!uids.length || uids.length > 1000 || !uids.every(u => Number.isInteger(u) && u >= 1 && u <= 0xffffffff)) { close(); throw new ImapError('protocol') }
    return uids.join(',')
  }
  // tolerant: a refusal reads as "nothing found" (some servers refuse a search on an empty mailbox) instead of ending the session
  const search = async (criteria: string, tolerant = false): Promise<number[]> => {
    const found = new Set<number>()
    let answered = false
    const answer = tolerant ? (await run(`UID SEARCH ${criteria}`)).untagged : await must(`UID SEARCH ${criteria}`)
    for (const r of answer) {
      const m = /^\* SEARCH((?: \d+)*)\s*$/i.exec(r.head)
      // an answer in a form this client did not ask for is not "nothing found"
      if (!m && !tolerant && /^\* E?SEARCH\b/i.test(r.head)) { close(); throw new ImapError('protocol') }
      if (m) answered = true
      if (m) for (const v of m[1].trim().split(' ')) { const n = uid32(v); if (n) found.add(n) }
    }
    if (!answered && !tolerant) { close(); throw new ImapError('protocol') } // the search answer is required, even for no messages
    return [...found].sort((a, b) => a - b)
  }

  try {
    const greeting = await reader.next()
    // PREAUTH would mean a session nobody signed in to: only a plain greeting is accepted
    if (!/^\* OK\b/i.test(greeting.head)) throw new ImapError('unreachable')
  } catch (e) { close(); throw e instanceof ImapError ? e : new ImapError('protocol') }
  if (!(await run(login, !('password' in mailbox))).ok) { close(); throw new ImapError('sign_in') }

  return {
    async examineInbox() {
      let uidValidity: number | null = null, uidNext: number | null = null
      for (const r of await must('EXAMINE INBOX')) {
        const v = /^\* OK \[UIDVALIDITY (\d+)\]/i.exec(r.head)
        if (v) uidValidity = uid32(v[1])
        const n = /^\* OK \[UIDNEXT (\d+)\]/i.exec(r.head)
        if (n) uidNext = uid32(n[1])
      }
      if (!uidValidity) { close(); throw new ImapError('protocol') }
      if (!uidNext) { const top = await search('UID *', true); uidNext = top.length ? top[top.length - 1] + 1 : 1 }
      return { uidValidity, uidNext }
    },
    async searchUids(criteria) {
      if ('afterUid' in criteria) {
        if (!Number.isInteger(criteria.afterUid) || criteria.afterUid < 0) { close(); throw new ImapError('protocol') }
        if (criteria.afterUid >= 0xffffffff) return []
        // n:* always includes the mailbox's last message, even below n: keep only what is really above the cursor
        return (await search(`UID ${criteria.afterUid + 1}:*`)).filter(u => u > criteria.afterUid)
      }
      const d = new Date(criteria.since * 1000)
      if (Number.isNaN(d.getTime())) { close(); throw new ImapError('protocol') }
      return search(`SINCE ${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`)
    },
    bytesRead: () => reader.total,
    async fetchHeaders(uids, maxBytes) {
      if (!uids.length) return []
      if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > limits.maxLiteral) { close(); throw new ImapError('protocol') }
      const wanted = new Set(uids)
      const out: ImapHeader[] = []
      for (const r of await must(`UID FETCH ${uidSet(uids)} (UID INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (${IMAP_HEADER_FIELDS})]<0.${maxBytes}>)`)) {
        const items = fetchItems(r.pieces)
        if (!items && /^\* \d+ FETCH\b/i.test(r.head)) { close(); throw new ImapError('protocol') } // not understood is not the same as gone
        const uid = uid32(items?.get('UID'))
        if (!items || !uid || !wanted.has(uid)) continue
        const body = [...items].find(([name]) => name.startsWith('BODY['))?.[1]
        const size = items.get('RFC822.SIZE')
        const headers = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' && body !== 'NIL' ? body : '', 'latin1')
        out.push({ uid, internalDate: internalDate(items.get('INTERNALDATE')), size: typeof size === 'string' && /^\d{1,12}$/.test(size) ? Number(size) : null, headers, truncated: headers.length >= maxBytes })
      }
      return out.sort((a, b) => a.uid - b.uid)
    },
    async fetchBodies(uids, maxBytes) {
      if (!uids.length) return []
      if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > limits.maxLiteral) { close(); throw new ImapError('protocol') }
      const wanted = new Set(uids)
      const out: ImapMessage[] = []
      for (const r of await must(`UID FETCH ${uidSet(uids)} (UID INTERNALDATE BODY.PEEK[]<0.${maxBytes}>)`)) {
        const items = fetchItems(r.pieces)
        const uid = uid32(items?.get('UID'))
        if (!items || !uid || !wanted.has(uid)) continue
        const body = [...items].find(([name]) => name.startsWith('BODY['))?.[1]
        out.push({ uid, internalDate: internalDate(items.get('INTERNALDATE')), raw: Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' && body !== 'NIL' ? body : '', 'latin1') })
      }
      return out.sort((a, b) => a.uid - b.uid)
    },
    async logout() {
      if (closed) return
      try { await run('LOGOUT') } catch { /* the connection is closed either way */ }
      close()
    },
  }
}

// Whether the sign-in works and INBOX opens, without reading any message. Used before incoming-mail settings are saved.
export async function verifyImapMailbox(mailbox: ImapMailbox, deps: ImapDeps = {}): Promise<void> {
  let session: ImapSession | undefined
  try {
    session = await openImap(mailbox, deps)
    await session.examineInbox()
    return
  } catch {
    // the reason is not surfaced: it can describe the sign-in
  } finally {
    await session?.logout()
  }
  throw new Error('Could not verify the incoming mail server')
}
