// A raw RFC 5322 message as the part tree the reply and delivery-notice readers already take (GPart, the shape the Gmail
// API returns: lib/outreach/reply-text.ts, lib/outreach/replies.ts noticeFields, lib/outreach/dsn.ts). Refs #2122: mail
// read over IMAP arrives as bytes, and it must be judged by the same code as mail read through Gmail.
// Pure: no network, nothing stored. Every body is the part's bytes after its transfer encoding is undone, base64url, as
// Gmail gives them; the charset stays in the part's Content-Type for the reader to apply.
//   - Header values are unfolded and otherwise left as sent, except Subject, whose encoded words are decoded (the
//     auto-reply check reads it).
//   - message/rfc822 and message/delivery-status keep their content as the body: the notice reader parses that text, and
//     the reply reader never treats a forwarded or returned message as the reply.
//   - Depth and part count are bounded; a message cut off mid-part (only its first bytes are fetched) keeps what arrived.
import type { GPart } from '../outreach/reply-text.ts'

const MAX_DEPTH = 12
const MAX_PARTS = 60

type Header = { name: string; value: string }

// Splits one entity into its header lines and its body, at the first empty line.
function split(raw: Buffer): { head: string; body: Buffer } {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== 0x0a) continue
    if (i === 0 || (i === 1 && raw[0] === 0x0d)) return { head: '', body: raw.subarray(i + 1) } // no headers at all
    if (raw[i + 1] === 0x0a) return { head: raw.subarray(0, i).toString('latin1'), body: raw.subarray(i + 2) }
    if (raw[i + 1] === 0x0d && raw[i + 2] === 0x0a) return { head: raw.subarray(0, i).toString('latin1'), body: raw.subarray(i + 3) }
  }
  return { head: raw.toString('latin1'), body: Buffer.alloc(0) }
}

// Header bytes are read as UTF-8 when they are valid UTF-8, otherwise byte for byte.
const headerText = (latin1: string): string => {
  const bytes = Buffer.from(latin1, 'latin1')
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return latin1 }
}

function decodeWords(value: string): string {
  return value.replace(/=\?([\w.:-]+)(?:\*[\w-]*)?\?([bBqQ])\?([^?\s]*)\?=(?:\s+(?==\?))?/g, (whole, charset: string, kind: string, text: string) => {
    try {
      const bytes = kind.toLowerCase() === 'b' ? Buffer.from(text, 'base64') : quotedPrintable(Buffer.from(text.replace(/_/g, ' '), 'latin1'))
      return new TextDecoder(charset.toLowerCase(), { fatal: false }).decode(bytes)
    } catch { return whole }
  })
}

export function parseHeaders(head: string): Header[] {
  const out: Header[] = []
  for (const line of head.split(/\r?\n(?![ \t])/)) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const name = line.slice(0, at).trim()
    if (!/^[\x21-\x39\x3b-\x7e]+$/.test(name)) continue
    const value = headerText(line.slice(at + 1).replace(/\r?\n[ \t]+/g, ' ').trim())
    out.push({ name, value: name.toLowerCase() === 'subject' ? decodeWords(value) : value })
  }
  return out
}

// The headers of a message whose body was not fetched (an IMAP header-only read).
export const headerBlock = (raw: Buffer): Header[] => parseHeaders(split(raw).head)

const first = (headers: Header[], name: string) => headers.find(h => h.name.toLowerCase() === name)?.value ?? ''
const param = (value: string, name: string): string | undefined => {
  const m = new RegExp(`;\\s*${name}\\*?=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^;\\s]+))`, 'i').exec(value)
  return m ? (m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2]) : undefined
}

function quotedPrintable(bytes: Buffer): Buffer {
  const out: number[] = []
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i]
    if (c !== 0x3d) { out.push(c); continue }
    if (bytes[i + 1] === 0x0d && bytes[i + 2] === 0x0a) { i += 2; continue } // soft line break
    if (bytes[i + 1] === 0x0a) { i += 1; continue }
    const hex = bytes.subarray(i + 1, i + 3).toString('latin1')
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) { out.push(parseInt(hex, 16)); i += 2 } else out.push(c)
  }
  return Buffer.from(out)
}

function decodeBody(body: Buffer, encoding: string): Buffer {
  const e = encoding.trim().toLowerCase()
  if (e === 'base64') return Buffer.from(body.toString('latin1').replace(/[^A-Za-z0-9+/]/g, ''), 'base64')
  if (e === 'quoted-printable') return quotedPrintable(body)
  return body
}

// The parts between a multipart's boundary lines. Text before the first boundary and after the closing one is not a
// part. A missing closing boundary (a message cut off) ends the last part at the end of the bytes.
function bodyParts(body: Buffer, boundary: string): Buffer[] {
  const text = body.toString('latin1')
  const marker = `--${boundary}`
  const parts: Buffer[] = []
  let start = -1
  let from = 0
  while (parts.length < MAX_PARTS) {
    let at = text.indexOf(marker, from)
    // a boundary only counts as a whole line: the marker, an optional closing "--", then only transport padding (RFC 2046)
    while (at >= 0 && ((at > 0 && text[at - 1] !== '\n') || !/^(?:--)?[ \t]*(?:\r?\n|$)/.test(text.slice(at + marker.length, at + marker.length + 80)))) at = text.indexOf(marker, at + marker.length)
    if (at < 0) break
    if (start >= 0) parts.push(body.subarray(start, text[at - 2] === '\r' ? at - 2 : Math.max(start, at - 1)))
    const after = text.slice(at + marker.length, at + marker.length + 2)
    if (after === '--') { start = -1; break }
    const eol = text.indexOf('\n', at)
    if (eol < 0) { start = -1; break }
    start = eol + 1
    from = start
  }
  if (start >= 0 && start <= body.length && parts.length < MAX_PARTS) parts.push(body.subarray(start))
  return parts
}

function entity(raw: Buffer, depth: number, top: boolean): GPart {
  const { head, body } = split(raw)
  const headers = parseHeaders(head)
  const type = first(headers, 'content-type')
  const mimeType = (type.split(';', 1)[0].trim() || 'text/plain').toLowerCase()
  const part: GPart = { mimeType, headers }
  const filename = param(first(headers, 'content-disposition'), 'filename') ?? param(type, 'name')
  if (filename && !top) part.filename = filename
  const boundary = mimeType.startsWith('multipart/') ? param(type, 'boundary') : undefined
  if (boundary) {
    part.parts = depth >= MAX_DEPTH ? [] : bodyParts(body, boundary).map(b => entity(b, depth + 1, false))
    return part
  }
  const bytes = decodeBody(body, first(headers, 'content-transfer-encoding'))
  part.body = { data: bytes.toString('base64url'), size: bytes.length }
  return part
}

export function mimeTree(raw: Buffer): GPart {
  return entity(raw, 0, true)
}
