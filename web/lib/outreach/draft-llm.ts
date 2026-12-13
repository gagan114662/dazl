// LLM-written outreach copy with the tenant's Memory as context.
// Polish runs ONLY on an explicit per-draft request (POST /api/outreach/polish) or
// inside a tenant-enabled automation. Draft creation does not call the model.
// Any failure leaves the template in place.
import type Database from 'better-sqlite3'
import { ownerGuarded, spendRefused } from '../llm/owner-guard.ts'
import { defaultVendor, getKey } from '../llm/key-store.ts'
import type { Vendor } from '../llm/vendors.ts'
import { providers, type Provider, type DetailedCompletion } from '../llm/provider.ts'
import { subscriptionLink, subscriptionProvider } from '../llm/subscription-provider.ts'
import { operatorKey } from '../scan/trial.ts'
import { credentialStore, setModelKeyOwner, withModelKeyOwner } from '../ops/model-credential.ts'
import { getMasterKey } from '../secrets.ts'
import { draftOffer } from '../scan/play-offer-text.ts'
import { playOfferRow } from './service.ts'
import { getMemory, memoryPromptBlock, type Memory } from '../memory.ts'
import { memoryForLead, readTenantOffer } from './play-memory.ts'
import { launchPolicyView, type LaunchPolicy } from './launch-policy.ts'
import { productTruth, type ProductTruth } from '../product-truth.ts'
import { truthClaimIssues } from './capability-claims.ts'
import { draftGroundingContext, supportedEvidence, type DraftCopyLead } from './draft-copy.ts'
import { groundingIssues } from './draft-grounding.ts'
import { draftPrompt, followupPrompt } from './draft-prompts.ts'

export interface LlmDeps { fetchImpl?: typeof fetch; master?: Buffer; providers?: Record<string, Provider> }

export interface PolishUsage { model: string | null; input_tokens?: number; output_tokens?: number }
export type PolishResult =
  | { rewritten: true; vendor: Vendor; usage?: PolishUsage }
  | { rewritten: false; reason: 'no_key' | 'no_profile' | 'no_evidence' | 'offer_conflict' | 'offer_unreadable' | 'unusable' | 'blocked_claim' | 'ungrounded' | 'spend_limit' | 'error'; usage?: PolishUsage }

// Accounting only: vendor, requested + served model, bounded outcome code, token
// counts, request id. Never secrets, never the prompt, never the output text,
// never raw provider error text.
type PolishPurpose = 'polish' | 'polish_platform'
type PolishOutcome = 'pending' | 'rewritten' | 'unusable' | 'blocked_claim' | 'ungrounded' | 'error' | 'no_key' | 'no_profile' | 'no_evidence' | 'offer_conflict' | 'offer_unreadable' | 'superseded' | 'spend_limit'

// A durable PENDING attempt is written before any provider call. If it cannot be
// recorded, the paid call is refused - no invisible spend. Null means "do not call".
function beginAttempt(db: Database.Database, tenantId: string, messageId: string, vendor: Vendor, requestedModel: string | null, purpose: PolishPurpose): number | null {
  try {
    const r = db.prepare("INSERT INTO outreach_llm_usage (tenant_id, message_id, purpose, vendor, requested_model, outcome) VALUES (?, ?, ?, ?, ?, 'pending')")
      .run(tenantId, messageId, purpose, vendor, requestedModel)
    return Number(r.lastInsertRowid)
  } catch {
    return null
  }
}

// Finalizes the pending row after the provider answers. If this write fails the row
// honestly stays 'pending' (unknown, never missing) and the provider is NEVER
// retried on account of an audit failure.
function finishAttempt(db: Database.Database, attemptId: number, outcome: PolishOutcome, d?: DetailedCompletion): void {
  try {
    db.prepare('UPDATE outreach_llm_usage SET outcome = ?, model = ?, request_id = ?, input_tokens = ?, output_tokens = ?, cache_read_input_tokens = ?, cache_creation_input_tokens = ? WHERE id = ?')
      .run(outcome, d?.model ?? null, d?.request_id ?? null, d?.usage?.input_tokens ?? null, d?.usage?.output_tokens ?? null, d?.usage?.cache_read_input_tokens ?? null, d?.usage?.cache_creation_input_tokens ?? null, attemptId)
  } catch { /* pending row stays - honest unknown */ }
}

// Best-effort record for attempts refused before any provider call (no spend risk).
function recordRefusal(db: Database.Database, tenantId: string, messageId: string, vendor: Vendor | null, outcome: PolishOutcome, purpose: PolishPurpose = 'polish'): void {
  try {
    db.prepare("INSERT INTO outreach_llm_usage (tenant_id, message_id, purpose, vendor, outcome) VALUES (?, ?, ?, ?, ?)")
      .run(tenantId, messageId, purpose, vendor, outcome)
  } catch { /* refusals carry no spend; a missing table must not mask the refusal */ }
}

function pickProvider(db: Database.Database, tenantId: string, deps: LlmDeps, allowPlatform = false): { provider: Provider; key: string; vendor: Vendor; purpose: PolishPurpose } | null {
  // The operator's subscription link, when configured, writes every draft and follow-up (lib/llm/subscription-provider.ts): no API
  // key is read or sent, for an account with a saved key as much as for one without. Test doubles (deps.providers) are left alone.
  if (!deps.providers && subscriptionLink()) {
    setModelKeyOwner('platform')
    return { provider: ownerGuarded(db, tenantId, subscriptionProvider), key: '', vendor: 'anthropic', purpose: 'polish_platform' }
  }
  let vendor: ReturnType<typeof defaultVendor> = null
  try { vendor = defaultVendor(db, tenantId) } catch { return null } // key table may predate this deploy
  let key = vendor ? getKey(db, tenantId, vendor, deps.master ?? getMasterKey()) : null
  let purpose: PolishPurpose = 'polish'
  if (!vendor && allowPlatform) {
    const platform = operatorKey()
    if (platform) {
      ({ vendor, key } = platform)
      purpose = 'polish_platform'
      setModelKeyOwner('platform') // the operator's key, not the workspace's (lib/ops/model-credential.ts)
    }
  }
  if (!vendor || !key) return null
  const raw = (deps.providers ?? providers)[vendor]
  // The owner's spend pool (lib/llm/owner-guard.ts): every completion reserves its worst case first.
  const provider = raw && ownerGuarded(db, tenantId, raw)
  return provider?.complete || provider?.completeDetailed ? { provider, key, vendor, purpose } : null
}

type LeadCtx = DraftCopyLead & { company: string; name: string; signal: string; source_url: string }
const LEAD_COLS = 'l.company, l.name, l.signal, l.source_url, l.evidence_excerpt, l.confidence, l.human_confirmed_at, l.review_reason, l.event_date, l.event_date_proof, l.signal_kind'
// What the model is shown of a lead: the evidence a draft may state (supportedEvidence), never an unchecked excerpt.
const promptLead = (lead: LeadCtx) => ({ company: lead.company, name: lead.name, signal: lead.signal, evidence: supportedEvidence(lead) })
// The seller's own settings a figure in a draft may come from, beside the offer itself.
const memorySupport = (m: Memory | null): string[] => m ? [m.tone, m.icp, ...m.objections.flatMap(o => [o.q, o.a])] : []

// What the product does NOT ship, for a tenant whose launch policy binds the product truth record (#402): the model is
// told, and its output is checked against the same record (truthClaimIssues) whatever it was told.
function truthPromptBlock(truth: ProductTruth): string {
  const no = truth.capabilities.filter(c => c.state !== 'available').map(c => c.name)
  return `\n\nProduct facts (the only capabilities you may mention): never promise or imply any of these, they are not available: ${JSON.stringify(no)}. Do not state a price. Do not compare the product with any other vendor or tool.`
}

// Bounded certainty guard: a polished draft must not assert a funding event as fact.
// These claims come from heuristic, unconfirmed sources - reject the rewrite and keep
// the template. Bounded on purpose: a phrase list, not a fact checker.
const BLOCKED_CLAIM = /congratulat|\byour (recent )?(funding|raise|seed|series\s*[a-e])\b|\bfunding round\b/i

// Parses "Subject: ... \n\n body". Returns null on unusable output so the caller keeps the template.
export function parseDraftOutput(text: string): { subject: string; body: string } | null {
  const m = /^\s*Subject:\s*(.+)$/im.exec(text)
  if (!m) return null
  const subject = m[1].trim().replace(/^["']|["']$/g, '').slice(0, 150)
  const body = text.slice(m.index + m[0].length).replace(/^\s*\n/, '').trim().slice(0, 3000)
  if (subject.length < 3 || body.length < 20) return null
  return { subject, body }
}

// Rewrites a still-unsent draft with the tenant's model and Memory. Explicit calls only.
// It states the same offer as the template draft (draftOffer: the play's own offer, else the Memory positioning or the
// onboarding profile offer). With no offer anywhere the model would have to invent what the seller sells, so it refuses
// with 'no_profile'; a contested play refuses too. Every refusal comes before any paid call.
export async function polishDraft(db: Database.Database, tenantId: string, messageId: string, businessName: string, deps: LlmDeps = {}): Promise<PolishResult> {
  const r = await polishDraftWithWords(db, tenantId, messageId, businessName, deps, undefined, true)
  delete r.words
  return r as PolishResult
}
// The same, also returning the words it wrote (autopilot binds them to tell its own polish from an owner edit, #929).
// baseRev: the words revision the caller bound (autopilot's inserted template); the polish starts only from that revision.
// Whose key the model call uses is recorded for the deep health check (lib/ops/model-credential.ts): a workspace's saved key is the
// customer's; pickProvider names the operator's key 'platform' when it falls back to it. Set here, not inherited, because a draft can
// be written from inside a scan that runs on another key.
export function polishDraftWithWords(db: Database.Database, tenantId: string, messageId: string, businessName: string, deps: LlmDeps = {}, baseRev?: number, allowPlatform = false): Promise<PolishResult & { words?: { subject: string; body: string } }> {
  return withModelKeyOwner({ owner: 'customer', db: credentialStore(db) }, () => polishWithWords(db, tenantId, messageId, businessName, deps, baseRev, allowPlatform))
}
async function polishWithWords(db: Database.Database, tenantId: string, messageId: string, businessName: string, deps: LlmDeps, baseRev: number | undefined, allowPlatform: boolean): Promise<PolishResult & { words?: { subject: string; body: string } }> {
  const p = pickProvider(db, tenantId, deps, allowPlatform)
  if (!p) { recordRefusal(db, tenantId, messageId, null, 'no_key'); return { rewritten: false, reason: 'no_key' } }
  const msg = db.prepare(`SELECT m.id, m.words_rev, m.lead_id, ${LEAD_COLS} FROM outreach_messages m JOIN leads l ON l.id = m.lead_id WHERE m.id = ? AND m.tenant_id = ? AND m.status = 'draft'`).get(messageId, tenantId) as { lead_id: string; words_rev: number } & LeadCtx & { id: string } | undefined
  if (!msg || (baseRev !== undefined && msg.words_rev !== baseRev)) { recordRefusal(db, tenantId, messageId, p.vendor, 'superseded', p.purpose); return { rewritten: false, reason: 'error' } }
  let memory: Memory | null, r: ReturnType<typeof draftOffer>
  // The owner's claim authority (#402): a launch policy that binds the product truth record. An unreadable policy row
  // binds nothing here; under a launch the send gates stop on it (launchGate throws), and without one a person approves.
  const claims: LaunchPolicy['claims'] | undefined = launchPolicyView(db, tenantId).accepted?.policy.claims
  const truth = claims?.productTruthVersion !== undefined ? productTruth() : null
  try { memory = getMemory(db, tenantId); r = draftOffer(playOfferRow(db, tenantId, msg.lead_id), readTenantOffer(db, tenantId)) } catch { recordRefusal(db, tenantId, messageId, p.vendor, 'offer_unreadable', p.purpose); return { rewritten: false, reason: 'offer_unreadable' } } // no paid call
  if (r.refuse) { recordRefusal(db, tenantId, messageId, p.vendor, r.refuse, p.purpose); return { rewritten: false, reason: r.refuse } }
  if (!r.offer) { recordRefusal(db, tenantId, messageId, p.vendor, 'no_profile', p.purpose); return { rewritten: false, reason: 'no_profile' } }
  memory = { ...(memory ?? { icp: '', positioning: '', tone: '', exclusions: [], objections: [], updated_at: 0 }), positioning: r.offer }
  // No checked evidence for this lead (the person confirmed it themselves, it is held for review, or no quote is stored): a
  // rewrite would have nothing of the lead's to cite and would have to guess. Refused before any paid call; the template stays.
  const offer = r.offer
  if (!supportedEvidence(msg)) { recordRefusal(db, tenantId, messageId, p.vendor, 'no_evidence', p.purpose); return { rewritten: false, reason: 'no_evidence' } }
  const attemptId = beginAttempt(db, tenantId, messageId, p.vendor, p.provider.configuredModel?.() ?? null, p.purpose)
  if (attemptId === null) return { rewritten: false, reason: 'error' } // audit unavailable: refuse the paid call
  const finish = (outcome: PolishOutcome, d?: DetailedCompletion) => finishAttempt(db, attemptId, outcome, d)
  // usage rides along only when the provider reported it - no undefined keys.
  const result = (r: PolishResult & { words?: { subject: string; body: string } }): PolishResult & { words?: { subject: string; body: string } } => { if (r.usage === undefined) delete r.usage; return r }
  try {
    let text: string
    let usage: PolishUsage | undefined
    const prompt = draftPrompt(businessName, promptLead(msg), memoryPromptBlock(memory) + (truth ? truthPromptBlock(truth) : ''))
    let d: DetailedCompletion | undefined
    if (p.provider.completeDetailed) {
      d = await p.provider.completeDetailed(p.key, prompt, deps.fetchImpl, 600)
      text = d.text
      usage = { model: d.model, input_tokens: d.usage?.input_tokens, output_tokens: d.usage?.output_tokens }
    } else {
      text = await p.provider.complete!(p.key, prompt, deps.fetchImpl, 600)
    }
    const parsed = parseDraftOutput(text)
    if (!parsed) { finish('unusable', d); return result({ rewritten: false, reason: 'unusable', usage }) }
    if (BLOCKED_CLAIM.test(parsed.subject) || BLOCKED_CLAIM.test(parsed.body)) { finish('blocked_claim', d); return result({ rewritten: false, reason: 'blocked_claim', usage }) }
    // A claim the shipped product does not back (an unshipped channel or integration, an unpublished price, an
    // unbenchmarked comparison): the rewrite is refused and the template stays.
    if (truth && claims && truthClaimIssues(`${parsed.subject}\n${parsed.body}`, truth, { benchmarkUrls: claims.benchmarkUrls, acceptedVersion: claims.productTruthVersion }).length) { finish('blocked_claim', d); return result({ rewritten: false, reason: 'blocked_claim', usage }) }
    // Grounding (lib/outreach/draft-grounding.ts): the rewrite must refer to this lead's checked evidence and to the seller's own
    // offer, and carry no unfilled slot, no figure and no link the stored words do not have. Otherwise it is discarded.
    if (groundingIssues(parsed, draftGroundingContext(msg, businessName, offer, { allowedUrls: [msg.source_url], support: memorySupport(memory) })).length) { finish('ungrounded', d); return result({ rewritten: false, reason: 'ungrounded', usage }) }
    // Compare-and-set on the draft's words revision it started from (#929): every writer of the words bumps words_rev, so an
    // owner edit (even one that restores the original text, A to B to A) or any other writer during the model await makes this
    // output void - it never overwrites words the owner has since written.
    const r = db.prepare("UPDATE outreach_messages SET subject = ?, body = ?, words_rev = words_rev + 1 WHERE id = ? AND tenant_id = ? AND status = 'draft' AND words_rev = ?").run(parsed.subject, parsed.body, messageId, tenantId, msg.words_rev)
    // changes 0 means the draft left 'draft' state or its words changed between our read and write: the
    // tenant's own action won the race - that is superseded, not a provider error.
    if (r.changes === 1) { finish('rewritten', d); return result({ rewritten: true, vendor: p.vendor, usage, words: { subject: parsed.subject, body: parsed.body } }) }
    finish('superseded', d)
    return result({ rewritten: false, reason: 'error', usage })
  } catch (e) {
    if (spendRefused(e)) { finish('spend_limit'); return { rewritten: false, reason: 'spend_limit' } } // the owner's spend limit: no call was made
    finish('error')
    return { rewritten: false, reason: 'error' }
  }
}

// Whether a model-written follow-up may be used: a body only, the seller's booking link kept when there is one, and the same
// grounding as the first draft (the lead's checked evidence and the seller's offer referred to, no unfilled slot, no figure or
// link of its own). Shared by the reply follow-ups here and the sequence steps (lib/outreach/sequences.ts).
export function usableFollowup(text: string, lead: LeadCtx, businessName: string, memory: Memory | null, bookingUrl: string | null | undefined): boolean {
  if (text.length < 20 || /^\s*Subject:/im.test(text)) return false
  if (bookingUrl && !text.includes(bookingUrl)) return false // a dropped booking link is a broken draft
  return groundingIssues({ body: text }, draftGroundingContext(lead, businessName, memory?.positioning ?? '', { allowedUrls: [bookingUrl], support: memorySupport(memory) })).length === 0
}

// LLM follow-up body on the tenant's key with Memory; null means "use the template".
export function llmFollowupText(db: Database.Database, tenantId: string, step: number, lead: LeadCtx & { lead_id?: string }, businessName: string, bookingUrl: string | null | undefined, deps: LlmDeps = {}): Promise<string | null> {
  return withModelKeyOwner({ owner: 'customer', db: credentialStore(db) }, () => followupText(db, tenantId, step, lead, businessName, bookingUrl, deps))
}
async function followupText(db: Database.Database, tenantId: string, step: number, lead: LeadCtx & { lead_id?: string }, businessName: string, bookingUrl: string | null | undefined, deps: LlmDeps = {}): Promise<string | null> {
  const p = pickProvider(db, tenantId, deps)
  if (!p) return null
  try {
    const memory = lead.lead_id ? memoryForLead(db, tenantId, lead.lead_id) : getMemory(db, tenantId)
    const text = (await p.provider.complete!(p.key, followupPrompt({ thread: 'replied', last: step !== 0, ordinal: step + 1, businessName, lead: promptLead(lead), bookingUrl, memoryBlock: memoryPromptBlock(memory) }), deps.fetchImpl, 400)).trim().slice(0, 3000)
    return usableFollowup(text, lead, businessName, memory, bookingUrl) ? text : null
  } catch {
    return null
  }
}
