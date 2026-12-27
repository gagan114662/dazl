import { createHash } from 'node:crypto'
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

export async function syncEvidence(cfg: CrmConfig, lead: CrmLead, contactId: string, f: typeof fetch, target: 'new' | 'matched' | 'unmatched'): Promise<boolean> {
  const source = lead.source_url.trim(), signal = lead.signal.trim()
  if (!lead.id || (!source && !signal) || cfg.provider === 'webhook') return false
  const marker = `Dazl evidence (${digest(lead.id)}:`
  const version = `${marker}${digest(JSON.stringify([signal, source]))})`
  const body = `<p>${version}</p><p>${escapeText(signal)}</p><p>Source: ${escapeText(source)}</p>`
  const owns = (content: string, prefix: string) => content.replace(/^(?:\s*<[^>]+>)*\s*/, '').startsWith(prefix)
  const hubspot = cfg.provider === 'hubspot'
  const origin = hubspot ? 'https://api.hubapi.com' : 'https://api.pipedrive.com'
  const path = hubspot ? '/crm/v3/objects/notes' : '/v1/notes'
  const request = async (endpoint: string, method = 'GET', payload?: unknown) => {
    const url = new URL(endpoint, origin)
    if (!hubspot) url.searchParams.set('api_token', cfg.key ?? '')
    const response = await f(url, {
      method,
      headers: { ...(hubspot ? { authorization: `Bearer ${cfg.key}` } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch(() => null)
    if (!response?.ok) throw new Error(response ? `CRM notes answered HTTP ${response.status}` : 'CRM notes did not answer')
    const result = object(await response.json().catch(() => null))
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

  const owned = target === 'new' ? [] : (await list()).filter(note => owns(note.body, marker))
  if (owned.length > 1) throw new Error('More than one dazl evidence note was found')
  const existing = owned[0]
  if (existing && owns(existing.body, version)) return false
  // A legacy claim is scoped to the provider, not the CRM account. Require a contact identity match before adding a note.
  if (!existing && target === 'unmatched') throw new Error('The saved contact could not be matched to this lead')
  const payload = hubspot ? {
    properties: { hs_note_body: body, ...(!existing ? { hs_timestamp: new Date().toISOString() } : {}) },
    ...(!existing ? { associations: [{ to: { id: contactId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: HUBSPOT_NOTE_TO_CONTACT }] }] } : {}),
  } : { content: body, ...(!existing ? { person_id: Number(contactId) } : {}) }
  const saved = await request(existing ? `${path}/${existing.id}` : path, existing ? hubspot ? 'PATCH' : 'PUT' : 'POST', payload)
  const confirmed = readNote(hubspot ? saved : saved.data)
  if ((existing && confirmed.id !== existing.id) || !owns(confirmed.body, version)) throw new Error('CRM notes did not confirm the latest evidence')
  return true
}
