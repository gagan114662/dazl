// Push a lead to the tenant's own CRM. Per-user credentials stored encrypted in the
// connectors vault (never returned by any API). Three targets: HubSpot (service-key or private-app
// token), Pipedrive (API token), or a generic HTTPS webhook the tenant controls.
// A push failure is reported to the caller, never swallowed silently.
import { createHash, randomBytes } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { Db } from '../db/client.ts'
import { getEnabledCredential, readEnabledCredential, saveCredential, deleteCredential, audit } from '../connectors/store.ts'
import { fetchPublicHtml, defaultLookup, type Lookup } from '../net/public-fetch.ts'
import { EVIDENCE_WARNING, syncEvidence } from './evidence.ts'

export type CrmProvider = 'hubspot' | 'pipedrive' | 'webhook'
// Every CRM a push can target. The product truth record (lib/product-truth.ts) lists exactly these as shipped.
export const CRM_PROVIDERS: readonly CrmProvider[] = ['hubspot', 'pipedrive', 'webhook']
export interface CrmConfig { provider: CrmProvider; key?: string; url?: string }
export interface CrmLead { id?: string; company: string; name: string; contact: string | null; signal: string; source_url: string; fit?: number | null; intent?: number | null; why?: string | null }

const CONNECTOR = 'crm'
const TIMEOUT = 10_000

export function saveCrmConfig(db: Database.Database, tenantId: string, cfg: CrmConfig, master?: Buffer): void {
  db.transaction(() => {
    saveCredential(db, tenantId, CONNECTOR, JSON.stringify(cfg), master)
    // For CRM this timestamp marks the current credential, including an in-place reconnect.
    db.prepare('UPDATE tenant_connectors SET created_at = ? WHERE tenant_id = ? AND connector = ?')
      .run(Math.floor(Date.now() / 1000), tenantId, CONNECTOR)
  }).immediate()
}
export function getCrmConfig(db: Database.Database, tenantId: string, master?: Buffer): CrmConfig | null {
  return parseCrmConfig(getEnabledCredential(db, tenantId, CONNECTOR, master))
}

export async function readCrmProvider(db: Db, tenantId: string): Promise<CrmProvider | null> {
  return parseCrmConfig(await readEnabledCredential(db, tenantId, CONNECTOR))?.provider ?? null
}

function parseCrmConfig(raw: string | null): CrmConfig | null {
  if (!raw) return null
  try {
    const c = JSON.parse(raw) as CrmConfig
    if (!CRM_PROVIDERS.includes(c.provider)) return null
    if (c.provider === 'webhook' && !/^https:\/\/\S{4,400}$/.test(c.url ?? '')) return null
    if (c.provider !== 'webhook' && !(c.key ?? '').trim()) return null
    return c
  } catch { return null }
}
export const disconnectCrm = (db: Database.Database, tenantId: string): boolean => deleteCredential(db, tenantId, CONNECTOR)

// What a push did. 'failed': the CRM definitely created nothing (a refusal, a bad key, a rate limit), so trying again
// is safe. 'unknown': the create may or may not have happened (a server error, a timeout after the request went out,
// a success status without a readable record id), so trying again could create a duplicate: the caller must not retry
// blindly (see pushBlocked) until someone checks the CRM.
export type PushFailure = 'failed' | 'unknown'
export class CrmPushError extends Error {
  readonly outcome: PushFailure
  // the record id the CRM answered with, when its read-back did not confirm it (#569): the record to check by hand
  readonly externalId: string | null
  // true: the record dazl already holds for this lead is still the lead's record (an update or a check of it did not go
  // through), so the stored record stays as it was. Only set on 'failed'.
  readonly keep: boolean
  constructor(message: string, outcome: PushFailure, externalId: string | null = null, keep = false) { super(message); this.outcome = outcome; this.externalId = externalId; this.keep = keep }
}
// What a push that went through did: created a record, updated the one dazl pushed before, found the lead already
// there and wrote nothing, or (the generic webhook, which names no record) sent the lead.
export type PushKind = 'created' | 'updated' | 'already' | 'sent'
export interface PushResult { message: string; externalId: string | null; result: PushKind; warning?: string }

// A thrown fetch is 'unknown' (the request may have reached the CRM before the connection or the timeout ended it)
// unless the error says no connection was ever made.
const NEVER_CONNECTED = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'])
async function call(crm: string, f: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  try { return await f(url, init) } catch (e) {
    const code = (e as { cause?: { code?: string } })?.cause?.code
    throw code && NEVER_CONNECTED.has(code) ? new CrmPushError(`${crm} could not be reached`, 'failed') : new CrmPushError(`${crm} did not answer; the contact may or may not have been created`, 'unknown')
  }
}
const readJson = async (res: Response): Promise<unknown> => { try { return JSON.parse(await res.text()) } catch { return undefined } }
const obj = (v: unknown): Record<string, unknown> | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
// The CRM's own words for a refusal (HubSpot: message; Pipedrive: error, error_info), as one short line of plain text.
const REASON_MAX = 200
function crmReason(body: unknown): string {
  const j = obj(body)
  const said = [j?.message, j?.error, j?.error_info].filter((v): v is string => typeof v === 'string' && !!v.trim())
  return [...new Set(said)].join(' ').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, REASON_MAX)
}
// A non-2xx answer: a 5xx (or anything we cannot read as a refusal) may hide a created record; a 4xx is a refusal, and
// carries the CRM's reason when it gave one.
const refused = async (crm: string, res: Response): Promise<CrmPushError> => {
  if (res.status >= 500 || res.status < 400) return new CrmPushError(`${crm} ${res.status}; the contact may or may not have been created`, 'unknown')
  const why = crmReason(await readJson(res))
  return new CrmPushError(why ? `${crm} ${res.status}: ${why}` : `${crm} ${res.status}`, 'failed')
}
// HubSpot ids are decimal strings; Pipedrive ids are positive integers. Anything else is not a record we can point at.
const hubspotId = (v: unknown) => typeof v === 'string' && /^\d{1,20}$/.test(v) ? v : null
const pipedriveId = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? String(v) : null

export async function readCrmAccount(cfg: CrmConfig, f: typeof fetch = fetch): Promise<string | null> {
  const init = { redirect: 'error' as const, signal: AbortSignal.timeout(TIMEOUT) }
  const read = async (url: string, options: RequestInit) => {
    const response = await f(url, { ...init, ...options }).catch(() => null)
    return response?.ok ? obj(await readJson(response)) : null
  }
  if (cfg.provider === 'hubspot') {
    const details = await read('https://api.hubapi.com/account-info/v3/details', { headers: { authorization: `Bearer ${cfg.key}` } })
    const account = pipedriveId(details?.portalId)
    if (account) return account
    // Older private apps can look up their Hub ID even when the account-details scope is unavailable.
    const info = await read('https://api.hubapi.com/oauth/v2/private-apps/get/access-token-info', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tokenKey: cfg.key }),
    })
    return pipedriveId(info?.hubId)
  }
  if (cfg.provider !== 'pipedrive') return null
  const me = await read('https://api.pipedrive.com/v1/users/me', { headers: { 'x-api-token': cfg.key ?? '' } })
  return me?.success === true ? pipedriveId(obj(me.data)?.company_id) : null
}

// #569: a create counts only when the provider, asked again, shows a live record with that id holding this lead: its
// email (case-insensitive), or, for a lead without one, its company (HubSpot) or name (Pipedrive). An id the provider
// cannot show back, or shows holding someone else, or a read-back that fails or cannot be read, is 'unknown' (a record
// may exist somewhere), never "created". One GET per create, no retry.
type ReadBackCheck = (rec: Record<string, unknown>) => string | null
const same = (a: unknown, b: string) => typeof a === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase()
async function readBack(crm: 'HubSpot' | 'Pipedrive', f: typeof fetch, url: string, init: RequestInit, id: string, check: ReadBackCheck): Promise<void> {
  const what = crm === 'HubSpot' ? 'contact' : 'person'
  const unknown = (why: string) => new CrmPushError(`${crm} named ${what} ${id} but ${why}; the ${what} may or may not have been created`, 'unknown', id)
  let got: Response
  // any thrown read is unknown: the create has already been answered, so "never connected" says nothing about it
  try { got = await call(crm, f, url, init) } catch { throw unknown('reading it back failed') }
  if (got.status === 404 || got.status === 410) throw unknown('has no such record')
  if (!got.ok) throw unknown(`reading it back answered ${got.status}`)
  const rec = obj(await readJson(got))
  const why = rec ? check(rec) : 'reading it back gave no record'
  if (why) throw unknown(why)
}
const hubspotCheck = (id: string, lead: CrmLead): ReadBackCheck => rec => {
  if (hubspotId(rec.id) !== id) return 'reading it back showed another record'
  if (rec.archived === true) return 'it is archived'
  const p = obj(rec.properties)
  const email = (lead.contact ?? '').trim()
  if (email) return same(p?.email, email) ? null : "it does not hold this lead's email"
  return same(p?.company, lead.company) ? null : "it does not hold this lead's company"
}
const pipedriveCheck = (id: string, lead: CrmLead, name: string): ReadBackCheck => rec => {
  const d = rec.success === true ? obj(rec.data) : null
  if (!d) return 'reading it back was not a success'
  if (pipedriveId(d.id) !== id) return 'reading it back showed another record'
  if (d.active_flag !== true) return 'it is deleted'
  const email = (lead.contact ?? '').trim()
  if (email) {
    const emails = [...(Array.isArray(d.email) ? d.email.map(x => obj(x)?.value) : []), d.primary_email]
    return emails.some(v => same(v, email)) ? null : "it does not hold this lead's email"
  }
  return same(d.name, name) ? null : "it does not hold this lead's name"
}

// ---------- generic webhook: what is sent, and its idempotency key (GetFoolish/dazl-qa#36) ----------
// The webhook takes no claim (see the push claims below), so the same lead can reach the endpoint more than once: a
// second click, a send again after a timeout or a 5xx whose first POST did arrive. Every delivery therefore carries a
// key the receiver can de-duplicate on, in the Idempotency-Key request header and as idempotency_key in the JSON body
// (for receivers that cannot read headers). The key is the SHA-256 (64 lowercase hex) of the lead exactly as it is
// sent: the same lead content gives the same key on every send, from any process, on any day; a different lead, or
// the same lead after its content changed (a contact found since), gives a different one. The send time (`at`) is not
// part of it. It holds nothing the payload does not already hold, and it goes only to the tenant's own endpoint.
export const WEBHOOK_IDEMPOTENCY_HEADER = 'idempotency-key'
const webhookLead = (lead: CrmLead) => ({ company: lead.company, name: lead.name, contact: lead.contact, signal: lead.signal, source_url: lead.source_url, fit: lead.fit ?? null, intent: lead.intent ?? null, why: lead.why ?? null })
export function webhookIdempotencyKey(lead: CrmLead): string {
  const l = webhookLead(lead)
  // a JSON array in a fixed field order: field boundaries are kept and key order can never change the hash
  return createHash('sha256').update(JSON.stringify(['dazl', 'lead.pushed', 1, l.company, l.name, l.contact, l.signal, l.source_url, l.fit, l.intent, l.why])).digest('hex')
}

// Pushes one lead. Returns what was created (or found) and its record id, after reading it back from the provider
// (readBack); throws CrmPushError otherwise.
export async function pushLead(cfg: CrmConfig, lead: CrmLead, fetchImpl?: typeof fetch, deps: { lookup?: Lookup } = {}): Promise<PushResult> {
  const name = lead.name || lead.company
  const f = fetchImpl ?? fetch
  if (cfg.provider === 'hubspot') {
    const [firstname, ...rest] = name.split(' ')
    const auth = { authorization: `Bearer ${cfg.key}` }
    const res = await call('HubSpot', f, 'https://api.hubapi.com/crm/v3/objects/contacts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ properties: { email: lead.contact ?? undefined, firstname, lastname: rest.join(' ') || undefined, company: lead.company, hs_lead_status: 'NEW' } }),
      signal: AbortSignal.timeout(TIMEOUT),
    })
    if (res.status === 409) {
      // Nothing was created. HubSpot names the contact that holds this email ("Existing ID: 123"); it counts as this
      // lead only when that contact's email is the lead's own. Anything else is a refusal, never "already there".
      const existing = /Existing ID: (\d{1,20})\b/.exec(String(obj(await readJson(res))?.message ?? ''))?.[1]
      const email = (lead.contact ?? '').trim().toLowerCase()
      if (!existing || !email) throw new CrmPushError('HubSpot reported a conflicting contact that could not be matched to this lead', 'failed')
      const got = await call('HubSpot', f, `https://api.hubapi.com/crm/v3/objects/contacts/${existing}?properties=email`, { headers: auth, signal: AbortSignal.timeout(TIMEOUT) })
        .catch(() => null)
      const found = got?.ok ? obj(await readJson(got)) : null
      const foundEmail = obj(found?.properties)?.email
      if (!found || hubspotId(found.id) !== existing || typeof foundEmail !== 'string') throw new CrmPushError('HubSpot reported a conflicting contact that could not be checked', 'failed')
      if (foundEmail.trim().toLowerCase() !== email) throw new CrmPushError('HubSpot reported a conflicting contact that is not this lead', 'failed')
      return { message: 'Already in HubSpot (matching contact exists)', externalId: existing, result: 'already' }
    }
    if (!res.ok) throw await refused('HubSpot', res)
    const id = hubspotId(obj(await readJson(res))?.id)
    if (!id) throw new CrmPushError('HubSpot answered without a contact id; the contact may or may not have been created', 'unknown')
    await readBack('HubSpot', f, `https://api.hubapi.com/crm/v3/objects/contacts/${id}?properties=email,company`, { headers: auth, signal: AbortSignal.timeout(TIMEOUT) }, id, hubspotCheck(id, lead))
    return { message: 'Contact created in HubSpot', externalId: id, result: 'created' }
  }
  if (cfg.provider === 'pipedrive') {
    const res = await call('Pipedrive', f, `https://api.pipedrive.com/v1/persons?api_token=${encodeURIComponent(cfg.key ?? '')}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, email: lead.contact ?? undefined, org_name: lead.company }),
      signal: AbortSignal.timeout(TIMEOUT),
    })
    if (!res.ok) throw await refused('Pipedrive', res)
    const j = obj(await readJson(res))
    if (j?.success === false) throw new CrmPushError(crmReason(j) ? `Pipedrive rejected the contact: ${crmReason(j)}` : 'Pipedrive rejected the contact', 'failed')
    const id = j?.success === true ? pipedriveId(obj(j.data)?.id) : null
    if (!id) throw new CrmPushError('Pipedrive answered without a person id; the person may or may not have been created', 'unknown')
    await readBack('Pipedrive', f, `https://api.pipedrive.com/v1/persons/${id}?api_token=${encodeURIComponent(cfg.key ?? '')}`, { signal: AbortSignal.timeout(TIMEOUT) }, id, pipedriveCheck(id, lead, name))
    return { message: 'Person created in Pipedrive', externalId: id, result: 'created' }
  }
  // generic webhook: the tenant's own HTTPS endpoint gets the full lead payload.
  // Tenant-controlled URL, so the POST goes through the SSRF guard at push time (DNS can
  // be re-pointed after the URL was saved): public addresses only, pinned at connect time,
  // redirects are NOT followed (a redirecting webhook is reported as the 3xx it returns).
  // Each delivery names itself (GetFoolish/dazl-qa#36): the Idempotency-Key header and the body's idempotency_key
  // carry the same key, so an endpoint that sees a key twice can drop the repeat.
  const payload = webhookLead(lead)
  const idempotencyKey = webhookIdempotencyKey(lead)
  const r = await fetchPublicHtml(cfg.url!, {
    fetchImpl,
    lookup: deps.lookup ?? defaultLookup,
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'dazl-crm-webhook/1.0', [WEBHOOK_IDEMPOTENCY_HEADER]: idempotencyKey },
    body: JSON.stringify({ source: 'dazl', event: 'lead.pushed', idempotency_key: idempotencyKey, lead: payload, at: new Date().toISOString() }),
    accept: null,
    maxBytes: 64_000,
    timeoutMs: TIMEOUT,
    followRedirects: false,
  })
  // A 3xx is never followed: the payload and headers go only to the URL the tenant approved (#926). The original
  // endpoint did receive the full POST before answering 3xx, so whether it kept the lead is unknown, not failed.
  // The webhook takes no claim, so this blocks nothing and nothing is retried automatically.
  if ('error' in r && r.redirect) throw new CrmPushError(`Webhook answered with a redirect (${r.status}); dazl does not follow webhook redirects, so the lead was not sent anywhere else. Check whether your endpoint received it, and update the webhook URL to its final address.`, 'unknown')
  // The webhook protocol is the tenant's own: any 2xx (a 204 with no body included) is delivery, and no record id is
  // expected. Its errors stay plain failures, as before.
  if ('error' in r) throw new Error(r.error === 'not_public' ? 'Webhook address is not public' : r.status ? `Webhook ${r.status}` : `Webhook ${r.error}`)
  return { message: 'Lead sent to your webhook', externalId: null, result: 'sent' }
}

// ---------- a push of a lead dazl has pushed before, or whose earlier push has an unknown result (#365) ----------
// dazl keeps the CRM's own record id for each lead it pushed (crm_push_claims.external_id). A later push never sends a
// second create while that record may exist:
//   done     only a contact this workspace created (the claim's created_id) can be written to. Only contact fields
//            that were empty at read time are sent by id (for example, an email found since). Source evidence is kept
//            separately in a note dazl owns. Neither CRM offers a conditional write, so a value a person
//            types into an empty field in the sub-second gap between the two can be overwritten. A record dazl did
//            not create (HubSpot named it for a duplicate email, a lookup by email found it, the person said it is
//            there) is linked and shown as "already there", and never written: two leads can share an address, and a
//            salesperson's own contact is theirs. A stored record that no longer answers by id is called gone only
//            when a lookup by the lead's email is conclusive too; until then the result is unknown.
//   unknown  the record is looked up first: by the id the CRM named, when it named one, then by the lead's email (the
//            only field either CRM lets dazl find a contact by without a custom field, which would need an access scope
//            dazl does not ask for). Found: adopted as this lead's record, nothing is written. Not there: the create is
//            sent. Anything else (no email to look up, a lookup that failed, two matches): still unknown, and nothing is
//            written; a person has to look.
// HubSpot reads a contact by email directly, and refuses a second contact with the same email itself. Pipedrive finds
// people by email through its search, which can lag a create, and allows two people with one email: "not found" there
// counts only once the unknown push is SEARCH_SETTLE_SECONDS old.
export const SEARCH_SETTLE_SECONDS = 120
// created: the stored record is one this workspace's own push created (reclaimPush)
export type PriorPush = { state: 'none' } | { state: 'done' | 'unknown'; externalId: string | null; ageSeconds: number; created?: boolean; legacy?: boolean; evidencePending?: boolean }
type Look = { found: string; rec: Record<string, unknown> } | { absent: true; settled: boolean } | { unsure: string }
interface Native {
  crm: 'HubSpot' | 'Pipedrive'
  what: 'contact' | 'person'
  // identity: the record must hold this lead (its email, or company/name without one), for an id nobody confirmed yet
  byId(id: string, identity: boolean): Promise<Look>
  byEmail(email: string): Promise<Look>
  // what the lead has for fields that are empty in this record now; null when there is nothing to add
  fill(rec: Record<string, unknown>): Record<string, unknown> | null
  update(id: string, fields: Record<string, unknown>): Promise<void>
}
const getJson = async (crm: string, f: typeof fetch, url: string, headers: Record<string, string>): Promise<{ status: number; ok: boolean; body: Record<string, unknown> | null } | null> => {
  const res = await call(crm, f, url, { headers, signal: AbortSignal.timeout(TIMEOUT) }).catch(() => null)
  return res ? { status: res.status, ok: res.ok, body: obj(await readJson(res)) } : null
}
const GONE = new Set([404, 410])
const empty = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && !v.trim())

function hubspot(cfg: CrmConfig, lead: CrmLead, f: typeof fetch): Native {
  const auth = { authorization: `Bearer ${cfg.key}` }
  const base = 'https://api.hubapi.com/crm/v3/objects/contacts'
  const props = 'properties=email,firstname,lastname,company'
  const [firstname, ...rest] = (lead.name || lead.company).split(' ')
  const want: Record<string, string | undefined> = { email: (lead.contact ?? '').trim() || undefined, firstname, lastname: rest.join(' ') || undefined, company: lead.company }
  const read = async (url: string, id: string | null, identity: boolean): Promise<Look> => {
    const got = await getJson('HubSpot', f, url, auth)
    if (!got) return { unsure: 'HubSpot did not answer when dazl looked for this contact' }
    if (GONE.has(got.status)) return { absent: true, settled: true }
    const found = got.ok && got.body ? hubspotId(got.body.id) : null
    if (!got.body || !found || (id && found !== id)) return { unsure: got.ok ? 'HubSpot answered the lookup without a contact dazl could read' : `HubSpot answered the lookup with ${got.status}` }
    if (got.body.archived === true) return { absent: true, settled: true }
    const why = identity ? hubspotCheck(found, lead)(got.body) : null
    return why ? { unsure: `HubSpot has contact ${found}, but ${why}` } : { found, rec: got.body }
  }
  return {
    crm: 'HubSpot', what: 'contact',
    byId: (id, identity) => read(`${base}/${id}?${props}`, id, identity),
    byEmail: email => read(`${base}/${encodeURIComponent(email)}?idProperty=email&${props}`, null, true),
    fill(rec) {
      const p = obj(rec.properties)
      const add = Object.entries(want).filter(([k, v]) => v !== undefined && empty(p?.[k]))
      return add.length ? Object.fromEntries(add) : null
    },
    async update(id, fields) {
      const res = await call('HubSpot', f, `${base}/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify({ properties: fields }), signal: AbortSignal.timeout(TIMEOUT) })
      if (GONE.has(res.status)) throw new CrmPushError('gone', 'failed')
      if (!res.ok) throw await refused('HubSpot', res)
      if (hubspotId(obj(await readJson(res))?.id) !== id) throw new CrmPushError('HubSpot answered the update without the contact', 'unknown')
    },
  }
}

function pipedrive(cfg: CrmConfig, lead: CrmLead, f: typeof fetch): Native {
  const token = `api_token=${encodeURIComponent(cfg.key ?? '')}`
  const base = 'https://api.pipedrive.com/v1/persons'
  const name = lead.name || lead.company
  const email = (lead.contact ?? '').trim()
  const emailsOf = (d: Record<string, unknown>) => (Array.isArray(d.email) ? d.email : []).map(obj).filter((e): e is Record<string, unknown> => !!e && typeof e.value === 'string' && !!e.value.trim())
  const byId = async (id: string, identity: boolean): Promise<Look> => {
    const got = await getJson('Pipedrive', f, `${base}/${id}?${token}`, {})
    if (!got) return { unsure: 'Pipedrive did not answer when dazl looked for this person' }
    if (GONE.has(got.status)) return { absent: true, settled: true }
    const d = got.ok && got.body?.success === true ? obj(got.body.data) : null
    if (!d || pipedriveId(d.id) !== id) return { unsure: got.ok ? 'Pipedrive answered the lookup without a person dazl could read' : `Pipedrive answered the lookup with ${got.status}` }
    if (d.active_flag !== true) return { absent: true, settled: true }
    const why = identity ? pipedriveCheck(id, lead, name)(got.body!) : null
    return why ? { unsure: `Pipedrive has person ${id}, but ${why}` } : { found: id, rec: d }
  }
  return {
    crm: 'Pipedrive', what: 'person', byId,
    async byEmail(addr) {
      const got = await getJson('Pipedrive', f, `${base}/search?term=${encodeURIComponent(addr)}&fields=email&exact_match=true&limit=2&${token}`, {})
      const items = got?.ok && got.body?.success === true ? obj(got.body.data)?.items : null
      if (!Array.isArray(items)) return { unsure: got ? `Pipedrive answered the lookup with ${got.status} and no list of people` : 'Pipedrive did not answer when dazl looked for this person' }
      const ids = items.map(i => pipedriveId(obj(obj(i)?.item)?.id))
      if (ids.length === 0) return { absent: true, settled: false }
      const only = ids.length === 1 ? ids[0] : null
      if (!only) return { unsure: ids.length > 1 ? 'Pipedrive shows more than one person with this email' : 'Pipedrive answered the lookup without a person dazl could read' }
      return byId(only, true)
    },
    // a person always has a name, so the name is never written; the email is added only to a person with no address
    fill: d => email && emailsOf(d).length === 0 && empty(d.primary_email) ? { email: [{ value: email, primary: true }] } : null,
    async update(id, fields) {
      const res = await call('Pipedrive', f, `${base}/${id}?${token}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fields), signal: AbortSignal.timeout(TIMEOUT) })
      if (GONE.has(res.status)) throw new CrmPushError('gone', 'failed')
      if (!res.ok) throw await refused('Pipedrive', res)
      const j = obj(await readJson(res))
      if (j?.success === false) throw new CrmPushError(crmReason(j) ? `Pipedrive rejected the update: ${crmReason(j)}` : 'Pipedrive rejected the update', 'failed')
      if (j?.success !== true || pipedriveId(obj(j.data)?.id) !== id) throw new CrmPushError('Pipedrive answered the update without the person', 'unknown')
    },
  }
}

// Pushes one lead given where its earlier push stands (prior, from the claim): see the block above. The generic webhook
// has no record to look up or update: it is always a plain pushLead.
type CrmWriteCheckpoint = (contactId: string, change: { created?: true; evidencePending?: boolean }) => void

export async function syncLead(cfg: CrmConfig, lead: CrmLead, prior: PriorPush, fetchImpl?: typeof fetch, deps: { lookup?: Lookup; checkpoint?: CrmWriteCheckpoint } = {}): Promise<PushResult> {
  if (cfg.provider === 'webhook') return pushLead(cfg, lead, fetchImpl, deps)
  const f = fetchImpl ?? fetch
  const evidence = (id: string, fresh: boolean, pending: boolean) => syncEvidence(cfg, lead, id, f, {
    fresh, pending, setPending: evidencePending => {
      if (!deps.checkpoint) throw new Error('Dazl could not save the progress of this push')
      deps.checkpoint(id, { evidencePending })
    },
  })
  const create = async () => {
    const result = await pushLead(cfg, lead, f, deps)
    const id = result.externalId
    if (result.result !== 'created' || !id) return result
    try {
      deps.checkpoint?.(id, { created: true })
      await evidence(id, true, false)
    } catch {
      // Report the confirmed contact as created even when its note cannot be confirmed.
      return { ...result, message: `${result.message}. ${EVIDENCE_WARNING}`, warning: EVIDENCE_WARNING }
    }
    return result
  }
  if (prior.state === 'none') return create()
  const n = (cfg.provider === 'hubspot' ? hubspot : pipedrive)(cfg, lead, f)
  const email = (lead.contact ?? '').trim()
  const stored = prior.externalId
  if (prior.state === 'unknown') {
    let look: Look = stored ? await n.byId(stored, true) : { absent: true, settled: true }
    if ('absent' in look) look = email ? await n.byEmail(email) : stored ? look : { unsure: `this lead has no email address dazl could find it by in ${n.crm}` }
    if ('found' in look) return { message: `Already in ${n.crm} (found ${n.what} ${look.found})`, externalId: look.found, result: 'already' }
    if ('unsure' in look) throw new CrmPushError(`The earlier push of this lead has an unknown result, and ${look.unsure}.`, 'unknown', stored)
    if (prior.legacy) throw new CrmPushError(`Dazl could not verify which account received the earlier push. Check the CRM account used for that push before resolving it.`, 'unknown', stored)
    if (!look.settled && prior.ageSeconds < SEARCH_SETTLE_SECONDS) throw new CrmPushError(`The earlier push of this lead has an unknown result. ${n.crm} does not show this ${n.what} yet, which can take a couple of minutes after a push: try again then.`, 'unknown', stored)
    return create()
  }
  // done
  const kept = (why: string, id: string | null) => new CrmPushError(why, 'failed', id, true)
  // The operator identifies the original account before reclaimPush releases a legacy record for a write.
  // Then verify the contact itself; a known account binding does not depend on fields a salesperson can edit.
  let look: Look | null = stored ? await n.byId(stored, !!prior.legacy) : null
  if (stored && look && !('found' in look) && (prior.legacy || prior.evidencePending)) {
    throw kept(prior.legacy ? 'Dazl could not re-confirm the saved contact in the connected CRM account. Nothing was changed.' : EVIDENCE_WARNING, stored)
  }
  let linked = false // found by email under another id: a record dazl did not create
  if (!look || 'absent' in look) {
    // the stored record does not answer by id (deleted, or merged into another one in the CRM), or no id is known
    const other: Look = email ? await n.byEmail(email) : { unsure: `this lead has no email address dazl could find it by in ${n.crm}` }
    // the person said it is there and dazl holds no id for it: nothing to update, nothing is created
    if (!stored) return 'found' in other ? { message: `Already in ${n.crm} (${n.what} ${other.found})`, externalId: other.found, result: 'already' } : { message: 'Already in your CRM', externalId: null, result: 'already' }
    // gone is said only when the lookup by email is conclusive too: otherwise a merged record, or a search that is
    // down or behind, would let the next push create a duplicate
    if ('unsure' in other) throw new CrmPushError(`${n.crm} no longer shows ${n.what} ${stored}, and ${other.unsure}.`, 'unknown', stored)
    if ('absent' in other && !other.settled && prior.ageSeconds < SEARCH_SETTLE_SECONDS) throw new CrmPushError(`${n.crm} no longer shows ${n.what} ${stored}, and its search may not be up to date yet: try again in a couple of minutes.`, 'unknown', stored)
    if ('absent' in other) throw new CrmPushError(`${n.crm} no longer has the ${n.what} dazl pushed for this lead (${n.what} ${stored}). Push again to create it.`, 'failed')
    look = other; linked = true
  }
  if ('unsure' in look) throw kept(`Could not check this ${n.what} in ${n.crm} just now, so nothing was changed (${look.unsure}). It is still ${n.what} ${stored}.`, stored)
  if ('absent' in look) throw kept(`Could not check this ${n.what} in ${n.crm} just now, so nothing was changed.`, stored) // not reachable: handled above
  const id = look.found
  const owned = prior.created && !linked && id === stored
  if (owned && prior.legacy) {
    try { deps.checkpoint?.(id, {}) }
    catch { throw kept('Dazl could not save the verified CRM account. Nothing was changed.', id) }
  }
  const fields = owned ? n.fill(look.rec) : null
  if (fields) {
    try { await n.update(id, fields) } catch (e) {
      // A failed update is not an unknown create: keep the previously verified record ID on the claim.
      throw kept(`${n.crm} did not update ${n.what} ${id}: ${e instanceof CrmPushError && e.outcome === 'failed' && e.message !== 'gone' ? e.message : `${n.crm} did not confirm the change`}. Nothing else was created.`, id)
    }
  }
  let evidenceUpdated = false
  if (owned) {
    try { evidenceUpdated = await evidence(id, false, !!prior.evidencePending) }
    catch (e) {
      throw kept(`The evidence note in ${n.crm} could not be confirmed. ${e instanceof Error ? e.message : 'CRM notes did not answer'}. Push again to check it.`, id)
    }
  }
  if (!fields && !evidenceUpdated) return { message: `Already in ${n.crm} (${n.what} ${id})`, externalId: id, result: 'already' }
  return { message: `${n.what === 'contact' ? 'Contact' : 'Person'} updated in ${n.crm} (${n.what} ${id})`, externalId: id, result: 'updated' }
}

// Audit one push attempt on the connectors settings page: ok, worker_error (nothing created), uncertain (unknown: it
// may have been created), or what the user found when resolving an unknown push.
export type PushAudit = 'ok' | 'worker_error' | 'uncertain' | 'resolved_created' | 'resolved_not_created'
export function auditPush(db: Database.Database, tenantId: string, provider: string, lead: { company: string; scan_job_id?: string | null }, status: PushAudit): void {
  audit(db, { tenantId, connector: `crm:${provider}`, jobId: lead.scan_job_id ?? null, lookup: lead.company.slice(0, 200), status, results: status === 'ok' || status === 'resolved_created' ? 1 : 0 })
}

// ---------- push claims (crm_push_claims, lib/connectors/store.ts) ----------
// A native CRM create (HubSpot, Pipedrive) is sent only by the request that claimed (tenant, destination, lead) first,
// keyed on the lead id, never its company text.
// The provider-scoped hold survives reconnects. A provider-confirmed account ID fences writes: rotated tokens in
// the same account reuse the claim, and another account cannot use or release that account's record ID.
//   pending   a create is (or was) on its way. A claim still pending after STALE_CLAIM_SECONDS belongs to a request
//             that crashed or could not record its result: it is unknown.
//   uncertain the CRM's answer did not say whether the record exists.
//   Both block a new push until the user resolves it. A claim that could not be finished stays pending, so a failure
//   to record never makes a retry look safe.
//   ok, resolved_created: the CRM has the record. A new push returns that recorded result and never creates again (a
//             lost response, a reload or a replay cannot duplicate it). Only failed and resolved_not_created, where the
//             CRM definitely has nothing, may be claimed again.
// Each claim carries a random attempt id; only the request holding that id may finish it, so an older request can never
// finish a later claim, even one taken in the same second.
export const STALE_CLAIM_SECONDS = 300
export type ClaimBlock = 'in_progress' | 'unknown' | 'done' | 'account_changed' | 'confirm_link'
export const crmDestination = (cfg: CrmConfig): string => cfg.provider
const nowS = () => Math.floor(Date.now() / 1000)

// Claims the push atomically. Returns the attempt id (the fence finishClaim needs), or why the lead is blocked: done
// (with the recorded record id) when the CRM already has it.
export function claimPush(db: Database.Database, tenantId: string, destination: string, leadId: string, now = nowS(), accountId: string | null = null): { attemptId: string } | { blocked: ClaimBlock; externalId?: string | null } {
  const attemptId = randomBytes(12).toString('hex')
  const r = db.prepare(`INSERT INTO crm_push_claims (tenant_id, destination, lead_id, status, attempt_id, claimed_at, updated_at, account_id) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)
    ON CONFLICT (tenant_id, destination, lead_id) DO UPDATE SET status = 'pending', external_id = NULL, created_id = NULL, attempt_id = excluded.attempt_id, claimed_at = excluded.claimed_at, updated_at = excluded.updated_at, account_id = excluded.account_id, evidence_state = NULL, reason = NULL
    WHERE crm_push_claims.status IN ('failed', 'resolved_not_created') AND crm_push_claims.external_id IS NULL`).run(tenantId, destination, leadId, attemptId, now, now, accountId)
  if (r.changes === 1) return { attemptId }
  const c = db.prepare(`SELECT status, external_id, created_id, claimed_at, account_id, ${CONFIRMED_CONTACT} AS contact_confirmed FROM crm_push_claims WHERE tenant_id = ? AND destination = ? AND lead_id = ?`).get(tenantId, destination, leadId) as ConfirmableClaim
  if (c.account_id && c.account_id !== accountId) return { blocked: 'account_changed' }
  if (claimIsDone(c, now)) return { blocked: accountId && legacyRecord(c) ? 'confirm_link' : 'done', externalId: c.external_id }
  return { blocked: c.status === 'pending' && c.claimed_at > now - STALE_CLAIM_SECONDS ? 'in_progress' : 'unknown' }
}
// Records the outcome of the claim this request holds. False when the claim is no longer this request's attempt
// (resolved as stale, then claimed again); the caller then reports the outcome as unknown.
// record: what the push did (result) and, for failed and unknown, the CRM's reason, kept for the lead's card.
export type PushRecord = { result: PushKind | 'failed' | 'unknown'; reason?: string | null }
export function finishClaim(db: Database.Database, tenantId: string, destination: string, leadId: string, attemptId: string, status: 'ok' | 'failed' | 'uncertain' | 'resolved_created', externalId: string | null, now = nowS(), record: PushRecord | null = null): boolean {
  // created_id: the record this workspace's own push created, written once, when the create is confirmed. It is the
  // only record dazl ever writes to again (syncLead), and it outlives later results.
  const made = record?.result === 'created' && status === 'ok' ? externalId : null
  return db.prepare("UPDATE crm_push_claims SET status = ?, external_id = ?, created_id = COALESCE(?, created_id), result = ?, reason = ?, updated_at = ? WHERE tenant_id = ? AND destination = ? AND lead_id = ? AND status = 'pending' AND attempt_id = ?")
    .run(status, externalId, made, record?.result ?? null, record?.reason ? record.reason.slice(0, 400) : null, now, tenantId, destination, leadId, attemptId).changes === 1
}
// Save the confirmed contact and the note-create fence before dispatch. A process that dies during a note write must
// not turn the confirmed contact into an unknown contact create or allow another note POST.
export function checkpointCrmWrite(db: Database.Database, tenantId: string, destination: string, leadId: string, attemptId: string, accountId: string, id: string, change: Parameters<CrmWriteCheckpoint>[1]): boolean {
  const state = change.evidencePending ? 'pending' : change.created || change.evidencePending === false ? 'ready' : null
  return db.prepare(`UPDATE crm_push_claims SET account_id = ?, external_id = ?, created_id = COALESCE(?, created_id),
    evidence_state = COALESCE(?, evidence_state), result = COALESCE(?, result), reason = COALESCE(?, reason)
    WHERE tenant_id = ? AND destination = ? AND lead_id = ? AND status = 'pending' AND attempt_id = ? AND (account_id IS NULL OR account_id = ?)`)
    .run(accountId, id, change.created ? id : null, state, change.created ? 'created' : null, change.created || change.evidencePending ? EVIDENCE_WARNING : null, tenantId, destination, leadId, attemptId, accountId).changes === 1
}

// Legacy claims can hold an owned record before any account or note checkpoint exists.
const CONFIRMED_CONTACT = '(external_id IS NOT NULL AND (COALESCE(external_id = created_id, FALSE) OR evidence_state IS NOT NULL))'
type ClaimStatus = { status: string; claimed_at: number; contact_confirmed: 0 | 1 }
type ConfirmableClaim = ClaimStatus & { external_id: string | null; created_id: string | null; account_id: string | null }
const claimIsStale = (c: ClaimStatus, now: number) => c.status === 'pending' && c.claimed_at <= now - STALE_CLAIM_SECONDS
const claimIsDone = (c: ClaimStatus, now: number) => c.status === 'ok' || c.status === 'resolved_created' || (claimIsStale(c, now) && c.contact_confirmed === 1)
const legacyRecord = (c: ConfirmableClaim) => !c.account_id && c.external_id === c.created_id ? c.external_id : null

// A stale contact create is unknown, but a stale note write still has its confirmed contact ID.
export function reclaimPush(db: Database.Database, tenantId: string, destination: string, leadId: string, now = nowS(), accountId: string | null = null, confirmedLegacyId?: string): { attemptId: string; prior: 'done' | 'unknown'; priorStatus: 'ok' | 'resolved_created' | 'uncertain'; externalId: string | null; created: boolean; ageSeconds: number; legacy?: boolean; evidencePending?: boolean } | null {
  const c = db.prepare(`SELECT status, external_id, created_id, attempt_id, claimed_at, updated_at, account_id, evidence_state, ${CONFIRMED_CONTACT} AS contact_confirmed FROM crm_push_claims WHERE tenant_id = ? AND destination = ? AND lead_id = ?`).get(tenantId, destination, leadId) as (ConfirmableClaim & { attempt_id: string; updated_at: number; evidence_state: string | null }) | undefined
  if (!c || (c.account_id && c.account_id !== accountId)) return null
  const done = claimIsDone(c, now)
  const legacy = done && accountId ? legacyRecord(c) : null
  if ((legacy || confirmedLegacyId) && legacy !== confirmedLegacyId) return null
  if (!done && c.status !== 'uncertain' && !claimIsStale(c, now)) return null
  const attemptId = randomBytes(12).toString('hex')
  const took = db.prepare('UPDATE crm_push_claims SET status = ?, attempt_id = ?, claimed_at = ?, updated_at = ? WHERE tenant_id = ? AND destination = ? AND lead_id = ? AND status = ? AND attempt_id = ?')
    .run('pending', attemptId, now, now, tenantId, destination, leadId, c.status, c.attempt_id).changes === 1
  return took ? { attemptId, prior: done ? 'done' : 'unknown', priorStatus: done ? c.status === 'resolved_created' ? 'resolved_created' : 'ok' : 'uncertain', externalId: c.external_id, created: !!c.external_id && c.external_id === c.created_id, ageSeconds: Math.max(0, now - c.updated_at), ...(accountId && !c.account_id ? { legacy: true } : {}), ...(c.evidence_state === 'pending' ? { evidencePending: true } : {}) } : null
}
// Where a lead's push stands, read-only (the page's "Check again"): nothing is claimed or sent.
//   none        nothing is held: a push may be made (never pushed, failed, or resolved as not created)
//   in_progress a push is on its way; unknown: its result is not known (resolve it); done: the CRM has the record
export type PushState = 'none' | 'in_progress' | 'unknown' | 'done'
// result and reason: what the last finished push did (PushRecord), null when none is recorded; at: when, in seconds.
export interface PushStanding { state: PushState; externalId: string | null; result: PushRecord['result'] | null; reason: string | null; at: number | null }
type ClaimRow = ClaimStatus & { lead_id: string; external_id: string | null; result: string | null; reason: string | null; updated_at: number }
const RESULTS: readonly string[] = ['created', 'updated', 'already', 'failed', 'unknown']
function standing(c: ClaimRow | undefined, now: number): PushStanding {
  if (!c) return { state: 'none', externalId: null, result: null, reason: null, at: null }
  const result = RESULTS.includes(c.result ?? '') ? c.result as PushRecord['result'] : null
  if (c.status === 'failed' || c.status === 'resolved_not_created') return { state: 'none', externalId: null, result: c.status === 'failed' ? 'failed' : null, reason: c.status === 'failed' ? c.reason : null, at: c.updated_at }
  if (c.status === 'pending' && c.claimed_at > now - STALE_CLAIM_SECONDS) return { state: 'in_progress', externalId: null, result: null, reason: null, at: c.claimed_at }
  if (claimIsDone(c, now)) return { state: 'done', externalId: c.external_id, result: result && result !== 'unknown' ? result : c.status === 'resolved_created' ? 'already' : 'created', reason: c.reason, at: c.updated_at }
  return { state: 'unknown', externalId: null, result: 'unknown', reason: c.status === 'uncertain' ? c.reason : null, at: c.updated_at }
}
const CLAIM_COLUMNS = `lead_id, status, external_id, result, reason, claimed_at, updated_at, ${CONFIRMED_CONTACT} AS contact_confirmed`
export function claimState(db: Database.Database, tenantId: string, destination: string, leadId: string, now = nowS()): PushStanding {
  return standing(db.prepare(`SELECT ${CLAIM_COLUMNS} FROM crm_push_claims WHERE tenant_id = ? AND destination = ? AND lead_id = ?`).get(tenantId, destination, leadId) as ClaimRow | undefined, now)
}
// The same, for the leads of one list: only this tenant's claims for this destination, at most STANDING_MAX leads.
export const STANDING_MAX = 100
export function claimStates(db: Database.Database, tenantId: string, destination: string, leadIds: readonly string[], now = nowS()): Record<string, PushStanding> {
  const ids = [...new Set(leadIds)].slice(0, STANDING_MAX)
  if (!ids.length) return {}
  const rows = db.prepare(`SELECT ${CLAIM_COLUMNS} FROM crm_push_claims WHERE tenant_id = ? AND destination = ? AND lead_id IN (${ids.map(() => '?').join(', ')})`).all(tenantId, destination, ...ids) as ClaimRow[]
  return Object.fromEntries(rows.map(c => [c.lead_id, standing(c, now)]))
}
// The line a lead's card shows for where its push stands. '' when there is nothing to say.
const CRM_NAME: Record<CrmProvider, string> = { hubspot: 'HubSpot', pipedrive: 'Pipedrive', webhook: 'your webhook' }
export function standingText(provider: CrmProvider, s: PushStanding): string {
  const crm = CRM_NAME[provider], rec = s.externalId ? ` (record ${s.externalId})` : ''
  if (s.state === 'in_progress') return 'Being pushed right now.'
  if (s.state === 'unknown') return `Result unknown, check your CRM.${s.reason ? ` ${s.reason}` : ''}`
  // the record is there, and the last push of it changed nothing: say both
  if (s.state === 'done' && s.result === 'failed') return `In ${crm}${rec}.${s.reason ? ` ${s.reason}` : ' The last push did not update it.'}`
  if (s.state === 'done') {
    const result = s.result === 'updated' ? 'Updated' : s.result === 'already' ? 'Already' : 'Created'
    return `${result} in ${crm}${rec}${s.reason ? `. ${s.reason}` : ''}`
  }
  return s.result === 'failed' ? `Not pushed${s.reason ? `: ${s.reason}` : '.'}` : ''
}
// The user checked the CRM after an unknown outcome. Only an unknown claim (uncertain, or pending past the stale
// limit) can be resolved, atomically: a second resolve, or one racing a fresh push, changes nothing.
export function resolveClaim(db: Database.Database, tenantId: string, destination: string, leadId: string, created: boolean, now = nowS(), accountId: string | null = null): boolean {
  // An unconfirmed ID is dropped; the person vouched for the contact being there, not for that ID.
  return db.prepare(`UPDATE crm_push_claims SET status = ?, result = ?, reason = NULL, external_id = NULL, updated_at = ? WHERE tenant_id = ? AND destination = ? AND lead_id = ?
    AND (account_id IS NULL OR account_id = ?)
    AND (status = 'uncertain' OR (status = 'pending' AND claimed_at <= ? AND NOT ${CONFIRMED_CONTACT}))`)
    .run(created ? 'resolved_created' : 'resolved_not_created', created ? 'already' : null, now, tenantId, destination, leadId, accountId, now - STALE_CLAIM_SECONDS).changes === 1
}
