import { createHash } from 'node:crypto'
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import type { CrmConfig, CrmLead } from './index.ts'

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32)
const escapeText = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const idOf = (value: unknown) => typeof value === 'string' && /^\d{1,20}$/.test(value) ? value
  : typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : null
const PAGE_SIZE = 100
// Fail closed if association history cannot be read within the push claim's lifetime.
const MAX_PAGES = 4
const TIMEOUT_MS = 8_000
const HUBSPOT_NOTE_TO_CONTACT = 202

type Note = { id: string; body: string }

type NoteNode = DefaultTreeAdapterTypes.ChildNode
const text = (node: NoteNode): string => 'value' in node ? node.value : 'childNodes' in node ? node.childNodes.map(text).join('') : ''
const versionOf = (signal: string, source: string) => digest(JSON.stringify([signal, source]))

// Validate the old payload before replacing it. The original source offsets keep text outside the managed
// paragraphs byte-for-byte, and a salesperson's edit inside those paragraphs makes the note read-only.
function managedBlock(body: string, marker: string) {
  const nodes = parseFragment(body, { sourceCodeLocationInfo: true }).childNodes
  const index = nodes.findIndex(node => text(node).includes(marker))
  if (index < 0) return null
  const [label, signal, source] = nodes.slice(index).filter(node => node.nodeName !== '#text' || text(node).trim()).slice(0, 3)
  const plainParagraph = (node: NoteNode) => 'tagName' in node && node.tagName === 'p' && node.childNodes.every(child => child.nodeName === '#text')
  if (!label || !signal || !source || ![label, signal, source].every(plainParagraph)) return { edited: true as const }
  const sourceText = text(source), version = text(label)
  const start = label.sourceCodeLocation?.startOffset, end = source.sourceCodeLocation?.endOffset
  if (start == null || end == null || !sourceText.startsWith('Source: ') || version !== `${marker}${versionOf(text(signal), sourceText.slice(8))})`) return { edited: true as const }
  return { version, start, end }
}

export const EVIDENCE_WARNING = 'The evidence note could not be confirmed. Push again to check it.'

export async function syncEvidence(cfg: CrmConfig, lead: CrmLead, contactId: string, f: typeof fetch, options: { fresh?: boolean; pending?: boolean; setPending: (pending: boolean) => void }): Promise<boolean> {
  const normalize = (value: string) => value.trim().replace(/\r\n?/g, '\n')
  const source = normalize(lead.source_url), signal = normalize(lead.signal)
  if (!lead.id || cfg.provider === 'webhook') return false
  if (!source && !signal) {
    if (options.pending) throw new Error('Dazl cannot reconcile the earlier note without the lead’s evidence')
    return false
  }
  const marker = `Dazl evidence (${digest(lead.id)}:`
  const version = `${marker}${versionOf(signal, source)})`
  const block = `<p>${version}</p><p>${escapeText(signal)}</p><p>Source: ${escapeText(source)}</p>`
  const hubspot = cfg.provider === 'hubspot'
  const origin = hubspot ? 'https://api.hubapi.com' : 'https://api.pipedrive.com'
  const path = hubspot ? '/crm/v3/objects/notes' : '/v1/notes'
  const request = async (endpoint: string, method = 'GET', payload?: unknown) => {
    const creating = method === 'POST' && endpoint === path
    const url = new URL(endpoint, origin)
    if (!hubspot) url.searchParams.set('api_token', cfg.key ?? '')
    const response = await f(url, {
      method,
      headers: { ...(hubspot ? { authorization: `Bearer ${cfg.key}` } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch(() => null)
    if (!response?.ok) {
      if (creating && response && [400, 401, 403, 404, 422, 429].includes(response.status)) options.setPending(false)
      throw new Error(response ? `CRM notes answered HTTP ${response.status}` : 'CRM notes did not answer')
    }
    const result = object(await response.json().catch(() => null))
    if (creating && !hubspot && result?.success === false && result.data == null) {
      options.setPending(false)
      throw new Error('Pipedrive refused the evidence note')
    }
    if (!result || (!hubspot && result.success !== true)) throw new Error('CRM notes returned an unreadable response')
    return result
  }
  const readNote = (value: unknown): Note => {
    const note = object(value), id = idOf(note?.id)
    const content = hubspot ? object(note?.properties)?.hs_note_body : note?.content
    if (!id || (content != null && typeof content !== 'string') || (!hubspot && idOf(note?.person_id) !== contactId)) {
      throw new Error('CRM notes did not confirm an associated note')
    }
    return { id, body: typeof content === 'string' ? content : '' }
  }
  const list = async () => {
    const notes: Note[] = []
    let cursor = ''
    for (let page = 0; page < MAX_PAGES; page++) {
      if (hubspot) {
        const params = new URLSearchParams({ limit: String(PAGE_SIZE) })
        if (cursor) params.set('after', cursor)
        const links = await request(`/crm/v4/objects/contacts/${contactId}/associations/notes?${params}`)
        if (!Array.isArray(links.results)) throw new Error('CRM notes did not return contact associations')
        const ids = links.results.map(link => idOf(object(link)?.toObjectId))
        if (ids.some(id => !id)) throw new Error('CRM notes returned an unreadable association')
        if (ids.length) {
          const batch = await request(`${path}/batch/read`, 'POST', { properties: ['hs_note_body'], inputs: ids.map(id => ({ id })) })
          if (batch.status !== 'COMPLETE' || !Array.isArray(batch.results)) throw new Error('CRM notes could not read every association')
          const items = batch.results.map(readNote)
          const returned = new Set(items.map(item => item.id))
          if (items.length !== ids.length || !ids.every(id => id && returned.has(id))) throw new Error('CRM notes could not read every association')
          notes.push(...items)
        }
        if (links.paging === undefined) return notes
        const after = object(object(links.paging)?.next)?.after
        if (typeof after !== 'string' || !after || after === cursor) throw new Error('CRM notes returned unreadable pagination')
        cursor = after
      } else {
        const result = await request(`${path}?person_id=${contactId}&start=${cursor || '0'}&limit=${PAGE_SIZE}`)
        const pagination = object(object(result.additional_data)?.pagination)
        if (result.data === null && pagination?.more_items_in_collection !== true) return notes
        if (!Array.isArray(result.data)) throw new Error('CRM notes did not return a note list')
        notes.push(...result.data.map(readNote))
        if (pagination?.more_items_in_collection === false) return notes
        const next = pagination?.next_start
        if (pagination?.more_items_in_collection !== true || typeof next !== 'number' || !Number.isSafeInteger(next) || next <= Number(cursor)) {
          throw new Error('CRM notes returned unreadable pagination')
        }
        cursor = String(next)
      }
    }
    throw new Error('CRM note history was too large to verify')
  }

  const notes = options.fresh && !options.pending ? [] : await list()
  const owned = notes.flatMap(note => {
    const managed = managedBlock(note.body, marker)
    return managed ? [{ note, managed }] : []
  })
  if (owned.length > 1) throw new Error('More than one dazl evidence note was found')
  const existing = owned[0]
  if (!existing && options.pending) throw new Error('The earlier note may still arrive; dazl did not send another')
  if (existing && 'edited' in existing.managed) throw new Error('The evidence text in this note was edited in the CRM and was left unchanged')
  if (existing && options.pending) options.setPending(false)
  if (existing?.managed.version === version) return false
  const body = existing ? existing.note.body.slice(0, existing.managed.start) + block + existing.note.body.slice(existing.managed.end) : block
  const payload = hubspot ? {
    properties: { hs_note_body: body, ...(!existing ? { hs_timestamp: new Date().toISOString() } : {}) },
    ...(!existing ? { associations: [{ to: { id: contactId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: HUBSPOT_NOTE_TO_CONTACT }] }] } : {}),
  } : { content: body, ...(!existing ? { person_id: Number(contactId) } : {}) }
  // An empty association list does not settle a timed-out create. Persist the uncertainty before dispatch.
  if (!existing) options.setPending(true)
  const saved = await request(existing ? `${path}/${existing.note.id}` : path, existing ? hubspot ? 'PATCH' : 'PUT' : 'POST', payload)
  const confirmed = readNote(hubspot ? saved : saved.data)
  const managed = managedBlock(confirmed.body, marker)
  if ((existing && confirmed.id !== existing.note.id) || !managed || 'edited' in managed || managed.version !== version) throw new Error('CRM notes did not confirm the latest evidence')
  if (!existing) options.setPending(false)
  return true
}
