'use client'
import { useEffect, useRef, useState } from 'react'
import { readBatchReviewState, reviewDrafts } from '@/lib/outreach/review-drafts'
import { accessCode, ACCESS_WORDS, hasDraftPlaceholder, placeholderWarning } from '@/lib/outreach/draft-feedback'
import type { PlayOffer } from '@/lib/scan/play-offer-text'
import { PlayOfferCard } from '../play-offer'
import Provenance from './provenance'
import type { OutreachProvenance } from '@/lib/outreach/provenance'
import SequencesClient from './sequences-client'
import { FOLLOWUP_WAIT_COPY } from '@/lib/outreach/followup-wait-copy'
import SendReadiness from './send-readiness'
import { gmailReconnectNotice } from '@/lib/gmail/notice'
import { forScan, isJobId, listUrl } from '@/lib/outreach/scan-drafts'
import { dailyCapMessage } from '@/lib/outreach/send-cap-copy'
import Caveat from '@/app/app/caveat'
import { ACCOUNT_COOLDOWN_WORDS, ACCOUNT_CONTACTED_SINCE_WORDS, RECIPIENT_COOLDOWN_WORDS, RECIPIENT_CONTACTED_SINCE_WORDS } from '@/lib/outreach/recipient-cooldown'
import CopyOut from './copy-out'
import { copyOutWords, followupHeldWords, type CopyOutView, type ManualFollowupView, type WhatsAppView } from '@/lib/outreach/copy-out-text'
import WhatsAppOut from './whatsapp-out'

// copy_out / manual_followup (Refs #2198): an approved email to send yourself while no mailbox is connected, and the one
// follow-up after an email you sent yourself. words_rev names the words copied.
interface Msg { send_hold?: string; draft_revision?: number; approval_revision?: number | null; approval_hold?: string | null; words_rev?: number; sent_manually_at?: number | null; whatsapp_to?: string | null; whatsapp?: WhatsAppView; copy_out?: CopyOutView; manual_followup?: ManualFollowupView; lead_id: string; send_footer?: string | null; currentness_held?: boolean; provenance?: OutreachProvenance | null; id: string; to_email: string; subject: string; body: string; status: string; error: string | null; sent_at: number | null; test?: number; evidence_state?: 'machine' | 'human' | 'unverified' }

// #1805: said when the day's cap is reached — the shared builder, with the reset time the route
// returns, in the reader's own timezone.
const sendCapNote = (cap: number, resetsAt: number | null) => dailyCapMessage(cap, resetsAt, Intl.DateTimeFormat().resolvedOptions().timeZone)
const ERR: Record<string, string> = Object.assign(Object.create(null), {
  lead_excluded: 'This company is on your exclusion list. Check the search before contacting them.',
  lead_existing_customer: 'This company is on the customer list you gave dazl, so it is not emailed.',
  approve_sequence_set: 'Review and approve all three emails together in Sequences.',
  approval_changed: 'Approval could not be removed. Check the latest status before taking another action.',
  ...ACCESS_WORDS,
  not_a_draft: 'This email has changed. Review its latest status.',
  not_skippable: 'This email has changed. Review its latest status.',
  not_found: 'This email is no longer in your workspace. Reload the page to see the current list.',
  refreshing: 'Checking the saved draft…',
  paused: 'Sending is paused. Check your mailbox settings.',
  test_tenant_recipient: 'This test workspace can only contact its approved test inbox.',
  personal_email: 'Choose a published work email instead of a personal mailbox.',
  authority_unreadable: 'We couldn’t check whether it’s safe to send. Nothing was sent. Try again shortly.',
  undeliverable: 'This address can’t receive email. Nothing was sent.',
  not_sales_contact: 'The published address is for recruitment, support, privacy or another restricted purpose. Saved words remain unchanged; approval and sending are blocked.',
  sender_identity_missing: 'Add your name and mailing address in the form at the top of this page first.',
  draft_changed: 'This draft changed. Review its latest words and approval status before trying again.',
  placeholder: placeholderWarning,
  lead_quarantined: 'You rejected this lead. It cannot receive an email unless you restore it on Leads.',
  lead_ungraded: 'The fit check did not finish. Run the search again before contacting this lead.',
  gmail_not_connected: 'Connect your mailbox in Settings first. Nothing was sent.',
  gmail_reconnect_needed: 'Gmail needs to be reconnected in Settings.',
  suppressed: 'This address unsubscribed, so it will not be emailed.',
  recipient_cooldown: RECIPIENT_COOLDOWN_WORDS,
  account_cooldown: ACCOUNT_COOLDOWN_WORDS,
  recipient_contacted_since_approval: RECIPIENT_CONTACTED_SINCE_WORDS,
  account_contacted_since_approval: ACCOUNT_CONTACTED_SINCE_WORDS,
  daily_cap: 'You have sent all of today\'s emails. More tomorrow, to keep your mailbox safe.',
  gmail_rate_limited: 'Gmail is rate limiting you. Try again later.',
  changed_since_approval: 'The message changed after approval. Approve it again.',
  lead_currentness_unconfirmed: 'Event timing is unconfirmed. This draft is preserved for inspection but cannot be approved or sent.',
  recipient_provenance_missing: 'Nothing was sent. This saved message cannot be retried. A mailbox check alone is not enough. For future outreach, choose a different eligible lead with a named work email published on the company’s own website.',
  review_unreadable: 'The website check could not be read just now. Nothing was sent and nothing was changed. Try again in a minute.',
  domain_unconfirmed: 'The website behind this draft is not confirmed as the right company. Confirm it on the Leads page ("This website is the right company"). That check is not need or consent. If the lead shows no check there, skip this draft and create a new one from the lead.',
  lead_evidence_withdrawn: 'The lead confirmation behind this draft was withdrawn. Re-confirm the lead on the Leads page - dazl has not verified it.',
  lead_research_only: 'This lead is research only now, so this draft cannot be approved or sent. Your words are kept. Review the lead to see why.',
  lead_needs_review: 'This lead needs your review again. Check its source on Leads first; until then this draft cannot be approved or sent.',
  lead_shared_inbox: 'This draft goes to a shared inbox (such as info@ or sales@), which is not a contact, so it cannot be approved or sent. Your words are kept.',
  already_sending: 'This message is already being sent.',
  send_outcome_unknown: 'Your mailbox did not confirm that send. Check your Sent folder before trying again. An empty Sent folder alone does not show it was not delivered.',
  smtp_sign_in_failed: 'Your mailbox refused the sign-in. Nothing was sent. Check the app password in Settings, then try again.',
  smtp_rejected: 'Your mailbox refused this email before sending it. Nothing was sent.',
  smtp_unavailable: 'Your mailbox could not be reached just now. Nothing was sent. Try again in a minute.',
  sender_changed: 'The mailbox you send from changed. Nothing was sent. Check Settings, then try again.',
  reply_sync_stale: 'You have emailed this address before, and dazl cannot check for their reply or unsubscribe right now. Nothing was sent. Check your inbox before writing again.',
  gmail_unavailable: 'Gmail could not be reached just now. Nothing was sent. Try again in a minute.',
  connection_replaced: 'Your mailbox connection changed while sending. Nothing was sent. Check Settings, then try again.',
  already_uncertain: 'We could not confirm whether this was sent. Check your Sent folder, then choose below. An empty Sent folder alone does not show it was not delivered.',
  // The first email of an approved set is refused before anything is handed over: nothing was sent.
  mailbox_reading_off: `Nothing was sent. ${FOLLOWUP_WAIT_COPY.mailbox_reading_off}`,
  mailbox_read_failed: `Nothing was sent. ${FOLLOWUP_WAIT_COPY.mailbox_read_failed}`,
  mailbox_reading_stale: `Nothing was sent. ${FOLLOWUP_WAIT_COPY.mailbox_reading_stale}`,
  mailbox_message_unread: `Nothing was sent. ${FOLLOWUP_WAIT_COPY.mailbox_message_unread}`,
  copy_out_sequence: 'This email starts a 3-step sequence, which sends its later steps from a connected mailbox. Connect your mailbox to send it.',
})
// A date in the reader's own words and timezone, for the follow-up after an email they sent themselves.
const day = (at: number) => new Date(at * 1000).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })

// A Gmail connection that needs reconnecting matters only while Gmail is what would send: with the tenant's own
// mailbox connected (Refs #2122) approved emails go out from it, so the reconnect banner would be wrong there.
type Mailboxes = { gmail?: { status?: string } | null; mailbox?: { kind?: string; email?: string } | null }
const gmailDownFor = (sj: Mailboxes) => sj.mailbox?.kind !== 'smtp' && gmailReconnectNotice(sj.gmail?.status)
// Plain words for a message's state; never a raw code.
const STATUS_WORDS: Record<string, string> = { draft: 'draft', approved: 'approved', sent: 'sent', skipped: 'skipped', sending: 'sending now', uncertain: 'not confirmed' }
const words = (options: Record<string, string>, code: unknown, fallback: string) =>
  typeof code === 'string' && Object.hasOwn(options, code) ? options[code] : fallback

const REWRITE: Record<string, string> = {
  ...ACCESS_WORDS,
  no_key: 'Rewriting is unavailable right now. You can edit the draft yourself.',
  spend_limit: 'The workspace spending limit was reached. You can edit the draft yourself.',
  no_profile: 'Add what you sell in Business before rewriting the draft.',
  offer_conflict: 'Choose what you sell on the campaign page before rewriting.',
  blocked_claim: 'The suggested rewrite contained an unverified claim. Your draft is unchanged.',
}


// Bind edits to the original words, including when a later refresh updates
// the list while the editor is still open.
const draftEdit = (m: Msg) => ({
  subject: m.subject, body: m.body, words_rev: m.draft_revision, reviewed_status: m.status,
})

export default function OutreachClient() {
  const opened = useRef<string | null>(null)
  const reads = useRef(0)
  const pending = useRef(new Set<string>())
  const [busy, setBusy] = useState<Record<string, boolean>>({})
  const [feedback, setFeedback] = useState<Record<string, string>>({})
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [edit, setEdit] = useState<Record<string, ReturnType<typeof draftEdit>>>({})
  const [sequenceMessages,setSequenceMessages] = useState<string[]>([])
  // #1679: with reply reading off (every new, send-only Gmail connection) a sequence can never be approved, so it is not offered
  const [sequencesOff,setSequencesOff] = useState(false)
  const [autopilotOn,setAutopilotOn] = useState(false) // whether autopilot may be offered at all (false during the beta); the server decides
  const [selection, setSelection] = useState<Set<Msg>>(new Set())
  const [batchReady, setBatchReady] = useState(false)
  const [mailboxReady, setMailboxReady] = useState(false)
  const [reviewing, setReviewing] = useState(false)
  const [working, setWorking] = useState(false)
  const [creating,setCreating] = useState(false)
  // #1804: a Gmail connection that was there and is now revoked or expired (status needs_reconnect) gets one
  // plain banner: queued work is safe, nothing sent, reconnect to resume. Never-connected is SendReadiness's case.
  const [gmailDown,setGmailDown] = useState(false)
  // The address a Send goes out from now, named beside the Send button (Refs #2122). null: no mailbox can send.
  const [sendingFrom,setSendingFrom] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)

  // ?job_id=<scan> (from "Review drafts" on Leads): only that scan's emails. The scan's leads are read from the existing
  // leads endpoint (all=1: a hidden or rejected lead's draft still belongs to the scan). If they cannot be read the filter
  // fails closed: no emails are listed (never another scan's under this scan's link), with a link to show all.
  const [scan, setScan] = useState<{ id: string; leadIds: string[] | null } | null>(null)
  // Sequences and campaign analytics cover the whole workspace, so a one-scan view never renders them (not even before
  // the scan's leads load, or after that load fails). null until the URL has been read.
  const [mode, setMode] = useState<'all' | 'scan' | null>(null)
  // What the filtered play sells (its campaign record): the offer its drafts use (lib/scan/play-offer.ts).
  const [playOffer, setPlayOffer] = useState<PlayOffer | null | undefined>(undefined)
  async function load(messagesOnly = false) {
    const generation = ++reads.current
    const jobId = new URLSearchParams(window.location.search).get('job_id')
    setMode(isJobId(jobId) ? 'scan' : 'all')
    if (!messagesOnly && isJobId(jobId)) {
      const lr = await fetch(`/api/leads?job_id=${jobId}&all=1`, { signal: AbortSignal.timeout(15000) }).catch(() => null)
      const lj = lr?.ok ? await lr.json().catch(() => null) : null
      if (generation !== reads.current) return
      setScan({ id: jobId, leadIds: Array.isArray(lj?.leads) ? lj.leads.map((l: { id: string }) => l.id) : null })
      const cr = await fetch(`/api/campaigns/${jobId}`, { signal: AbortSignal.timeout(15000) }).catch(() => null)
      const cj = cr?.ok ? await cr.json().catch(() => null) : null
      if (generation !== reads.current) return
      setPlayOffer(cj && typeof cj === 'object' && 'offer' in cj ? cj.offer ?? null : null)
    }
    try {
      // #1711: the link's own email and search are named, so an older one is not lost behind the newest 200
      const r = await fetch(listUrl(window.location.search), { signal: AbortSignal.timeout(15000) })
      const j = r.ok ? await r.json() : null
      if (generation !== reads.current) return
      if (!Array.isArray(j?.messages)) throw new Error('missing drafts')
      setSelection(new Set())
      setReviewing(false)
      setMsgs(j.messages)
      setMailboxReady(j.mailbox_ready === true)
      const requested = new URLSearchParams(window.location.search).get('message_id')
      // A link from a lead opens the editor once. A save, cancel or status
      // refresh must leave the approval controls accessible.
      if (requested && /^[a-f0-9]{24}$/.test(requested) && opened.current !== requested) {
        const draft = (j.messages as Msg[]).find(m => m.id === requested && ['draft', 'approved'].includes(m.status))
        if (draft) {
          opened.current = requested
          setEdit(e => e[draft.id] ? e : { ...e, [draft.id]: draftEdit(draft) })
          requestAnimationFrame(() => document.getElementById('draft-' + requested)?.scrollIntoView({ block: 'center' }))
        } else setNote('This draft is no longer available to edit. Check its latest status below.')
      }
      setAutopilotOn(j.autopilot_available === true)
      setLoadFailed(false)
    } catch { if (generation === reads.current) setLoadFailed(true) }
    finally { if (generation === reads.current) setLoaded(true) }
    if (generation !== reads.current) return
    setBatchReady(false)
    const batch = await readBatchReviewState()
    if (generation !== reads.current) return
    if (batch) {
      setSequenceMessages(batch.messageIds)
      setSequencesOff(batch.sequencesOff)
      setBatchReady(true)
    }
    try { const sr=await fetch('/api/outreach/settings'); if (sr.ok) { const sj=await sr.json() as Mailboxes; if (generation !== reads.current) return; setGmailDown(gmailDownFor(sj)); setSendingFrom(typeof sj.mailbox?.email === 'string' ? sj.mailbox.email : null) } } catch { /* the banner is optional; SendReadiness still reports readiness */ }
  }
  useEffect(() => { void load(); const refresh=()=>void load(); window.addEventListener('sequences-updated',refresh); window.addEventListener('sender-updated',refresh); return ()=>{ window.removeEventListener('sequences-updated',refresh); window.removeEventListener('sender-updated',refresh) } }, []) // eslint-disable-line react-hooks/set-state-in-effect -- every setState in load() follows an await

  // #1804 (CodeRabbit): if the grant is revoked or reconnected in another tab, refresh the banner
  // state when this tab regains focus instead of waiting for a reload. Only the settings read runs
  // here; the full list still reloads on the events above.
  useEffect(() => { const onFocus=()=>{ void fetch('/api/outreach/settings').then(async sr=>{ if (sr.ok) { const sj=await sr.json() as Mailboxes; setGmailDown(gmailDownFor(sj)); setSendingFrom(typeof sj.mailbox?.email === 'string' ? sj.mailbox.email : null) } }).catch(()=>{}) }; window.addEventListener('focus',onFocus); return ()=>window.removeEventListener('focus',onFocus) }, [])

  async function createSequence(id:string) {
    setCreating(true);setNote('Preparing template sequence...')
    try {const r=await fetch('/api/outreach/sequences',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'create',message_id:id})});const j=await r.json(); if(!r.ok) setNote(words(ERR, j?.error, 'We couldn’t create the sequence. Check the draft and try again.')); else {await load();window.location.reload()}} catch {setNote('Could not reach the server. Refresh before retrying.')} finally {setCreating(false)}
  }

  const tell = (id: string, line: string) => setFeedback(old => ({ ...old, [id]: line }))
  async function once(id: string, run: () => Promise<void>) {
    if (pending.current.has(id)) return
    pending.current.add(id)
    setBusy(old => ({ ...old, [id]: true }))
    setNote('')
    tell(id, '')
    try { await run() } finally {
      pending.current.delete(id)
      setBusy(old => ({ ...old, [id]: false }))
    }
  }

  async function polish(id: string) {
    await once(id, async () => {
      try {
        const r = await fetch('/api/outreach/polish', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message_id: id }), signal: AbortSignal.timeout(60000) })
        const j = await r.json()
        tell(id, r.ok && j?.rewritten === true ? 'Draft rewritten. Review the new words before approving.'
          : words(REWRITE, j?.reason ?? accessCode(r.status, j?.error), 'The rewrite could not be confirmed. Check your draft before trying again.'))
      } catch { tell(id, 'The rewrite could not be confirmed. Check your draft before trying again.') }
      await load(true)
    })
  }

  // Copy-out (Refs #2198): "I sent it" on an email (or its follow-up) the person sent from their own email app.
  async function recordSent(id: string, action: 'sent_manually' | 'followup_sent_manually', wordsRev?: number) {
    setNote('')
    try {
      const r = await fetch(`/api/outreach/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, words_rev: wordsRev }) })
      const j = await r.json().catch(() => ({})) as { error?: string; result?: string }
      if (!r.ok) setNote(`Nothing was recorded. ${copyOutWords(j.error ?? '')}`)
      else setNote(j.result === 'already_sent' ? 'This email was already recorded as sent.' : 'Recorded as sent by you. dazl counts this contact; it will not send anything to them on its own.')
    } catch { setNote('Could not reach dazl, so nothing was recorded. Try again.') }
    await load()
  }

  // Contact depth: the same approved email sent from WhatsApp's click-to-chat, and "they asked me to stop" on any channel.
  async function recordWhatsApp(id: string, phone: string, wordsRev: number) {
    setNote('')
    try {
      const r = await fetch(`/api/outreach/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'sent_on_whatsapp', phone, words_rev: wordsRev }) })
      const j = await r.json().catch(() => ({})) as { error?: string; result?: string }
      if (!r.ok) setNote(`Nothing was recorded. ${copyOutWords(j.error ?? '')}`)
      else setNote(j.result === 'already_sent' ? 'This email was already recorded as sent.' : `Recorded as sent by you on WhatsApp to ${phone}. dazl will not email them as well.`)
    } catch { setNote('Could not reach dazl, so nothing was recorded. Try again.') }
    await load()
  }
  async function askedToStop(id: string) {
    setNote('')
    try {
      const r = await fetch(`/api/outreach/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'asked_to_stop' }) })
      setNote(r.ok ? 'Recorded. dazl will not email them, and will not offer their number for WhatsApp, again.' : 'Nothing was recorded. Try again.')
    } catch { setNote('Could not reach dazl, so nothing was recorded. Try again.') }
    await load()
  }

  async function act(id: string, action: string, revision?: number | null) {
    await once(id, async () => {
      const undo = action === 'undo_approval'
      const needsReview = action === 'approve' || action === 'approve_copy' || action === 'send'
      const reviewed = needsReview ? msgs.find(m => m.id === id)?.draft_revision : revision
      const unknown = action === 'send' || action === 'test'
        ? 'We couldn’t confirm the send. Check your Sent folder before trying again.'
        : 'We couldn’t confirm the change. Check the latest status before trying again.'
      try {
        const r = await fetch(`/api/outreach/${id}`, {
          method: undo ? 'PATCH' : 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(undo || needsReview ? { action, words_rev: reviewed } : { action }), signal: AbortSignal.timeout(30000),
        })
        const j = await r.json()
        if (!r.ok) tell(id, j.error === 'daily_cap' && Number.isInteger(j.cap) ? sendCapNote(j.cap, Number.isInteger(j.resets_at) ? j.resets_at : null) : words(ERR, accessCode(r.status, j.error), unknown))
        else if (undo && j.ok === true && j.status === 'draft') {
          // Hide every old send affordance immediately, including during a failed reload.
          setMsgs(old => old.map(m => m.id === id ? { ...m, status: 'draft', approval_revision: null, approval_hold: 'refreshing' } : m))
          tell(id, 'Approval removed. Review the draft before approving again.')
        }
        else if (j.result === 'uncertain') tell(id, 'Your mailbox did not confirm the send. Check your Sent folder before deciding what to do. An empty Sent folder alone does not show it was not delivered.')
        else if (j.result === 'test_sent') tell(id, 'Test sent to your own inbox. This draft is unchanged.')
        else if (j.result === 'sent') tell(id, 'Sent.')
        else if (j.ok !== true || undo) tell(id, unknown)
        else if (action === 'approve' || action === 'approve_copy') tell(id, 'Approved. This email has not been sent.')
      } catch { tell(id, unknown) }
      await load(true)
    })
  }
  // #1711: a refused save used to collapse into one generic note, so a blank subject looked like it had
  // silently reverted. The API error code now names the field, shown under the editor; the edit stays open.
  const [editError, setEditError] = useState<Record<string, string>>({})
  const SAVE_ERR: Record<string, string> = {
    signed_out: 'You are signed out, so nothing was saved. Your edits are still here. Sign in again in another tab, then press Save.',
    forbidden: 'Your role in this workspace does not allow edits, so nothing was saved. Your edits are still here to copy.',
    placeholder: placeholderWarning,
    bad_subject: 'The subject cannot be empty or longer than 150 characters. Nothing was saved; your last saved subject is still in place.',
    bad_body: 'The message must be 20 to 3000 characters. Nothing was saved; your last saved message is still in place.',
    draft_changed: 'Someone changed this draft. Your edits are still here. Copy any changes you want to keep, then cancel to review the latest version.',
    not_editable: 'This message can no longer be edited.',
    not_found: 'This message is no longer there. Reload the page.',
  }
  function closeEditor(id: string) {
    setEdit(current => { const next = { ...current }; delete next[id]; return next })
    setEditError(current => { const next = { ...current }; delete next[id]; return next })
  }

  async function save(id: string) {
    const e = edit[id]
    const problem = (text: string) => setEditError(old => ({ ...old, [id]: text }))
    if (hasDraftPlaceholder(e.subject, e.body)) return problem(placeholderWarning)
    if (!e.subject.trim()) return problem(SAVE_ERR.bad_subject)
    if (e.body.trim().length < 20) return problem(SAVE_ERR.bad_body)
    await once(id, async () => {
      const unknown = 'We couldn’t confirm the save. Your edits are still here. Check the draft before trying again.'
      try {
        const r = await fetch(`/api/outreach/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(e), signal: AbortSignal.timeout(20000) })
        const j = await r.json()
        if (!r.ok || j?.ok !== true) {
          problem(words(SAVE_ERR, accessCode(r.status, j?.error), unknown))
          if (j?.error === 'draft_changed') await load(true)
          return
        }
        // Do not expose the previous approval or its Send button while the
        // updated version is still loading.
        setMsgs(old => old.map(m => m.id === id ? { ...m, ...e, status: 'draft', approval_revision: null, approval_hold: 'refreshing' } : m))
        closeEditor(id)
        tell(id, 'Draft saved. Review it before approving.')
        await load(true)
      } catch { problem(unknown) }
    })
  }

  const btn = 'btn-ghost text-xs px-3 py-1.5'
  // #1711: skipped drafts used to stay in the list forever (there is no delete). They are hidden by default now.
  const [showSkipped, setShowSkipped] = useState(false)
  const base = scan ? (scan.leadIds ? forScan(msgs, scan.leadIds) : []) : msgs
  // the toggle counts what this view can actually reveal: the scan-filtered list, not every scan's skipped
  const skippedCount = base.filter(m => m.status === 'skipped').length
  const shown = showSkipped ? base : base.filter(m => m.status !== 'skipped')
  // Selections belong to the loaded versions. Never act on refreshed or hidden rows.
  const eligible = batchReady && !loadFailed && !creating ? shown.filter(m =>
    m.status === 'draft' && Number.isSafeInteger(m.draft_revision) && !edit[m.id] && !busy[m.id] &&
    !m.approval_hold && !m.currentness_held && m.evidence_state !== 'unverified' &&
    !hasDraftPlaceholder(m.subject, m.body) && !sequenceMessages.includes(m.id)) : []
  const selected = eligible.filter(m => selection.has(m))
  async function reviewSelected(action: 'approve' | 'approve_copy' | 'skip') {
    if (!selected.length || pending.current.size || working || !reviewing) return
    const generation = reads.current
    const ids = selected.map(m => m.id)
    ids.forEach(id => pending.current.add(id))
    setWorking(true)
    setBusy(old => ({ ...old, ...Object.fromEntries(ids.map(id => [id, true])) }))
    try {
      const results = await reviewDrafts(selected, action, () => reads.current === generation)
      for (const { id, ok, error } of results) {
        tell(id, ok ? (action === 'skip' ? 'Skipped.' : 'Approved. No email was sent.')
          : words(ERR, error, 'Check the current draft before trying again.'))
      }
      const count = results.filter(r => r.ok).length
      const left = selected.length - count
      setNote(`${action === 'skip' ? 'Skipped' : 'Approved'} ${count} of ${selected.length}. No emails sent.` +
        (left ? ` Check the status of ${left} remaining draft${left === 1 ? '' : 's'}.` : ''))
      setSelection(new Set())
      setReviewing(false)
      await load(true)
    } finally {
      ids.forEach(id => pending.current.delete(id))
      setBusy(old => ({ ...old, ...Object.fromEntries(ids.map(id => [id, false])) }))
      setWorking(false)
    }
  }
  // #1711: a list that failed to load (or has not loaded yet) is not "0 emails from one scan"
  const scanUnread = !!scan && (scan.leadIds === null || (loaded && loadFailed && msgs.length === 0))
  return (
    <div className="p-8 max-w-3xl">
      <h1 className="text-2xl font-bold mb-1">Outreach</h1>
      <Caveat className="text-[#555] text-sm mb-6" summary={autopilotOn ? 'Review and approve each email, then send it; only autopilot (if you turn it on) and the later steps of a sequence you approved send without a click.' : 'Review and approve each email, then send it; only the later steps of a sequence you approved send without a click.'}>Review each email, approve it, then send. Manual emails send only after your click. {autopilotOn ? 'If you turn on autopilot, it can send first emails on its own after you approve the first sends (its consent text is in Settings).' : ''} A sequence sends its later steps only after you approve all three steps together. Every email gets your name, mailing address and an unsubscribe link added automatically.</Caveat>
      {gmailDown && <div className="card p-4 mb-4 text-sm" role="alert" data-testid="gmail-reconnect-banner"><p className="font-medium mb-1">Gmail is disconnected</p><p className="text-[#555]">Your approved emails stay queued and nothing is lost. Reconnect Gmail, then press Send again on each approved email.</p><a className="btn-primary inline-block mt-3" href="/app/connect-gmail">Reconnect Gmail</a></div>}
      {/* #1804 (Qodo): readiness re-reads its settings when the gmail state flips, so the page never says 'Ready to send' beside the disconnect banner. */}
      <SendReadiness key={gmailDown ? 'gmail-down' : 'gmail-up'} />
      {note && <p className="text-sm text-[#111] border-l-2 border-[#111] pl-3 mb-4" role="status">{note}</p>}
      {!loaded && <p className="text-[#666] text-sm" role="status">Loading your emails...</p>}
      {loaded && loadFailed && <p className="text-sm text-[#111] border-l-2 border-black pl-3 mb-4" role="alert">Could not load your emails. Refresh to retry.</p>}
      {scan && <p className="text-sm border-l-2 border-black pl-3 mb-4" data-testid="scan-filter">{scanUnread
        ? <>Could not load that scan&apos;s emails. Reload to retry, or </>
        : !loaded ? null
        : <>Showing the {shown.length} email{shown.length === 1 ? '' : 's'} from one scan. </>}
        <a className="underline" href="/app/outreach">{scanUnread ? 'show all emails' : 'Show all emails'}</a>{scanUnread ? '.' : ''} <a className="underline" href={`/app/leads?job_id=${scan.id}`}>Back to its leads</a></p>}
      {scan && playOffer !== undefined && <div className="mb-4" data-testid="outreach-play-offer"><PlayOfferCard jobId={scan.id} offer={playOffer} onChange={setPlayOffer} /></div>}
      {loaded && !loadFailed && msgs.length === 0 && <p className="text-[#666] text-sm">No emails yet. Open Leads and choose Draft email on a lead with a published address.</p>}
      {(eligible.length > 0 || working) && <section aria-label="Review drafts" className="card p-4 mb-4 text-sm">
        {working ? <p role="status">Updating your drafts…</p> : <>
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex items-center gap-2">
              <input type="checkbox" checked={selected.length === eligible.length} onChange={e => {
                setSelection(new Set(e.target.checked ? eligible : []))
                setReviewing(false)
              }} /> Select all eligible drafts ({eligible.length})
            </label>
            {selected.length > 0 && !reviewing && <button type="button" className={btn} onClick={() => setReviewing(true)}>Review selected ({selected.length})</button>}
          </div>
          {reviewing && selected.length > 0 && <>
            <ul className="my-3 max-h-48 overflow-y-auto divide-y divide-black/10">
              {selected.map(m => <li key={m.id} className="py-2 break-words"><strong>{m.to_email}</strong> · {m.subject}</li>)}
            </ul>
            <p className="mb-3">Review the full wording below. Approval does not send email.</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={btn} disabled={Object.values(busy).some(Boolean)} onClick={() => reviewSelected(mailboxReady ? 'approve' : 'approve_copy')}>Approve {selected.length}</button>
              <button type="button" className={btn} disabled={Object.values(busy).some(Boolean)} onClick={() => reviewSelected('skip')}>Skip {selected.length}</button>
              <button type="button" className={btn} onClick={() => { setSelection(new Set()); setReviewing(false) }}>Cancel</button>
            </div>
          </>}
        </>}
      </section>}
      {loaded && !loadFailed && skippedCount > 0 && <label className="flex items-center gap-2 text-xs text-[#555] mb-4 cursor-pointer"><input type="checkbox" checked={showSkipped} onChange={x => setShowSkipped(x.target.checked)} /> Show skipped ({skippedCount})</label>}
      <div className="flex flex-col gap-3">
        {shown.map(m => {
          const e = edit[m.id]
          const placeholder = hasDraftPlaceholder(m.subject, m.body)
          const reason = m.status === 'approved' ? m.send_hold : m.status === 'draft' ? m.approval_hold : null
          const hold = reason ? words(ERR, reason, 'Review this lead before contacting them.') : null
          const unavailable = placeholder || !!hold || loadFailed || !!busy[m.id]
          const copy = !unavailable && !m.currentness_held && m.evidence_state !== 'unverified' && m.status === 'approved' ? m.copy_out : undefined
          return (
            <fieldset key={m.id} id={`draft-${m.id}`} className="card p-4 text-sm min-w-0" disabled={!!busy[m.id]} aria-busy={!!busy[m.id]}>
              {eligible.includes(m) && <label className="mb-2 inline-flex items-center gap-2 text-xs">
                <input type="checkbox" aria-label={`Select draft to ${m.to_email}: ${m.subject}`} checked={selection.has(m)} disabled={working} onChange={event => {
                  const next = new Set(selection)
                  if (event.target.checked) next.add(m)
                  else next.delete(m)
                  setSelection(next)
                  setReviewing(false)
                }} /> Select draft
              </label>}
              <div className="flex justify-between text-[#555] text-xs mb-2"><span>To {m.to_email}{m.test ? <span className="ml-2 text-[10px] uppercase tracking-wide text-[#111] border border-[#999] px-1 py-0.5">test mode</span> : null}</span><span>{m.sent_manually_at ? 'sent by you' : words(STATUS_WORDS, m.status, 'Status unavailable')}</span></div>
              {m.error && m.status !== 'sent' && <p className="text-xs text-[#555] mb-2">{ERR[m.error] ?? 'The last try did not go through.'}</p>}
              {feedback[m.id] && <p role="status" className="mb-3 text-sm">{feedback[m.id]}</p>}
              {hold && <p className="text-sm mb-2" role="status">{hold}</p>}
              {!e && placeholder && ['draft', 'approved'].includes(m.status) && <p role="alert" className="text-sm mb-2">{placeholderWarning}</p>}
              {(hold || m.currentness_held || m.evidence_state === 'unverified') && ['draft','approved'].includes(m.status) && <a className="underline text-sm" href={`/app/leads/${encodeURIComponent(m.lead_id)}`}>Review lead and source</a>}
              {m.currentness_held && ['draft','approved'].includes(m.status) && <p className="text-xs border-l-2 border-black pl-3 mb-2">Held: event timing and current need are unconfirmed. Original draft preserved, approval and sending blocked.</p>}
              {m.evidence_state === 'human' && ['draft','approved'].includes(m.status) && <p className="text-xs text-[#333] border-l-2 border-[#111] pl-3 mb-2">Lead confirmed by you - dazl did not verify the quote. Withdrawing your confirmation on the Leads page blocks approval and sending.</p>}
              {m.evidence_state === 'unverified' && ['draft','approved'].includes(m.status) && <p className="text-xs text-[#111] font-medium border-l-2 border-[#111] pl-3 mb-2">Lead confirmation withdrawn - this can no longer be approved or sent unless you re-confirm the lead or dazl verifies it.</p>}
              {['draft','approved'].includes(m.status) && <Provenance value={m.provenance} recipient={m.to_email} />}
              {e ? (
                <div className="flex flex-col gap-2">
                  <div className="text-xs text-[#555]">To: {m.to_email} <span className="text-[#999]">(read-only — to check the final email first, save and use “Send test to me”; the test goes to your own inbox)</span></div>
                  <input disabled={!!busy[m.id]} className="bg-white border border-black/20 rounded px-3 py-2" value={e.subject} maxLength={150} onChange={x => setEdit({ ...edit, [m.id]: { ...e, subject: x.target.value } })} aria-label="Subject" />
                  <textarea disabled={!!busy[m.id]} className="bg-white border border-black/20 rounded px-3 py-2" rows={9} value={e.body} maxLength={3000} onChange={x => setEdit({ ...edit, [m.id]: { ...e, body: x.target.value } })} aria-label="Message" />
                  <div className="flex gap-2"><button disabled={!!busy[m.id]} className={btn} onClick={() => save(m.id)}>{busy[m.id] ? 'Saving…' : 'Save'}</button><button disabled={!!busy[m.id]} className={btn} onClick={() => closeEditor(m.id)}>Cancel</button></div>
                  {editError[m.id] && <p className="text-xs text-[#111] border-l-2 border-[#111] pl-3" role="alert">{editError[m.id]}{editError[m.id] === SAVE_ERR.signed_out && <> <a className="underline" href="/sign-in" target="_blank" rel="noopener">Sign in in a new tab</a></>}</p>}
                </div>
              ) : (
                <>
                  <div className="font-medium break-words mb-1">{m.subject}</div>
                  <pre className="whitespace-pre-wrap break-words text-[#333] font-sans mb-3">{m.body}</pre>
                  {(m.status === 'draft' || m.status === 'approved') && (m.send_footer ? <div className="mb-3"><pre className="whitespace-pre-wrap break-words text-[#666] font-sans text-xs" aria-label="Added automatically when sent">{m.send_footer}</pre><p className="text-[11px] text-[#999] mt-1">Added when sent, from your current Settings. Edit your name or address there before sending if it is wrong.</p></div> : <p className="text-xs text-[#666] mb-3">Sending needs your name and mailing address - add them in the form at the top of this page. They are appended automatically.</p>)}
                  <div className="flex gap-2 flex-wrap">
                    {(m.status === 'draft' || m.status === 'approved') && <button disabled={!!busy[m.id]} className={btn} onClick={() => setEdit({ ...edit, [m.id]: draftEdit(m) })}>Edit</button>}
                    {!unavailable && !m.currentness_held && m.evidence_state !== 'unverified' && m.status === 'draft' && !sequenceMessages.includes(m.id) && <button className={btn} onClick={() => act(m.id, mailboxReady ? 'approve' : 'approve_copy')}>Approve</button>}
                    {m.status === 'approved' && Number.isSafeInteger(m.approval_revision) && !loadFailed && <button type="button" className={btn}
                      onClick={() => act(m.id, 'undo_approval', m.approval_revision)}>Undo approval</button>}
                    {m.status === 'draft' && <button className={btn} title="Rewrite the draft text with AI" onClick={() => void polish(m.id)}>Rewrite with AI</button>}
                    {!unavailable && !m.currentness_held && m.evidence_state !== 'unverified' && m.status === 'draft' && !sequenceMessages.includes(m.id) && !sequencesOff && <button className={btn} disabled={creating} onClick={()=>void createSequence(m.id)} title="Creates editable templates without an AI call or provider charge">Create 3-step sequence (templates)</button>}
                    {!unavailable && !m.currentness_held && m.evidence_state !== 'unverified' && m.status === 'approved' && !copy && <span className="inline-flex flex-wrap items-center gap-2"><button className="btn-primary text-xs px-3 py-1.5" onClick={() => act(m.id, 'send')}>Send now</button>{sendingFrom && <span className="text-xs text-[#666]">from {sendingFrom}</span>}</span>}
                    {(m.status === 'draft' || m.status === 'approved') && <button className={btn} title="Send the exact final email, footer and unsubscribe link included, to your own connected mailbox" onClick={() => act(m.id, 'test')}>Send test to me</button>}
                    {(m.status === 'draft' || m.status === 'approved') && <button className={btn} onClick={() => act(m.id, 'skip')}>Skip</button>}
                    {m.status === 'uncertain' && <><button className={btn} onClick={() => act(m.id, 'mark_sent')}>It was sent</button><button className={btn} onClick={() => act(m.id, 'retry')}>It was not sent, allow retry</button></>}
                    {m.status === 'sent' && !m.test && <button className={btn} title="They asked not to be contacted again: dazl stops email, phone and WhatsApp to them" onClick={() => void askedToStop(m.id)}>They asked me to stop</button>}
                  </div>
                  {m.status === 'sent' && m.whatsapp_to && <p className="text-xs text-[#555] mt-2">Sent by you on WhatsApp to {m.whatsapp_to}.</p>}
                  {copy && ('email' in copy
                    ? <div className="mt-3"><CopyOut email={copy.email} title="No mailbox is connected" intro="dazl cannot send this email for you until you connect your mailbox. You can still send it yourself from your own email app." onSent={() => recordSent(m.id, 'sent_manually', copy.words_rev)} /></div>
                    : <p className="text-xs border-l-2 border-black pl-3 mt-3" data-testid="copy-out-held">No mailbox is connected, and you cannot send this one yourself right now either. {copyOutWords(copy.held)}</p>)}
                  {!unavailable && m.status === 'approved' && m.whatsapp && !m.currentness_held && m.evidence_state !== 'unverified' && <WhatsAppOut view={m.whatsapp} onSent={phone => recordWhatsApp(m.id, phone, m.whatsapp!.words_rev)} />}
                  {m.manual_followup && <div className="mt-3 text-sm" data-testid="manual-followup">
                    {m.manual_followup.state === 'sent' && <p className="text-xs text-[#555]">Follow-up sent by you on {day(m.manual_followup.at)}. dazl sends nothing more to them on its own.</p>}
                    {m.manual_followup.state === 'scheduled' && <p className="text-xs text-[#555]">Follow-up: ready to send yourself on {day(m.manual_followup.due_at)}, if they have not replied. dazl will not send it on its own.</p>}
                    {m.manual_followup.state === 'held' && <p className="text-xs border-l-2 border-black pl-3">Follow-up on hold. {followupHeldWords(m.manual_followup.reason)}</p>}
                    {m.manual_followup.state === 'ready' && <CopyOut email={m.manual_followup.email} title="Follow-up ready" intro="Send it only if they have not replied: dazl does not read replies to emails you sent yourself. It will not send this on its own." recommendConnect={false} onSent={() => recordSent(m.id, 'followup_sent_manually')} />}
                  </div>}
                </>
              )}
            </fieldset>
          )
        })}
      </div>
      {mode === 'all' && <SequencesClient />}
      {mode === 'scan' && <p className="text-sm text-[#555] mt-8" data-testid="sequences-hidden">Cold sequences and campaign analytics cover all your scans, so they are not shown in this one-scan view. <a className="underline text-[#111]" href="/app/outreach">See all emails and sequences</a></p>}
    </div>
  )
}