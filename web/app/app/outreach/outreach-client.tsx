'use client'
import { useEffect, useState } from 'react'
import type { PlayOffer } from '@/lib/scan/play-offer-text'
import { PlayOfferCard } from '../play-offer'
import Provenance from './provenance'
import type { OutreachProvenance } from '@/lib/outreach/provenance'
import SequencesClient from './sequences-client'
import SendReadiness from './send-readiness'
import { gmailReconnectNotice } from '@/lib/gmail/notice'
import { forScan, isJobId } from '@/lib/outreach/scan-drafts'
import { dailyCapMessage } from '@/lib/outreach/send-cap-copy'
import Caveat from '@/app/app/caveat'
import CopyOut from './copy-out'
import { copyOutWords, followupHeldWords, type CopyOutView, type ManualFollowupView, type WhatsAppView } from '@/lib/outreach/copy-out-text'
import WhatsAppOut from './whatsapp-out'

// copy_out / manual_followup (Refs #2198): an approved email to send yourself while no mailbox is connected, and the one
// follow-up after an email you sent yourself. words_rev names the words copied.
interface Msg { words_rev?: number; sent_manually_at?: number | null; whatsapp_to?: string | null; whatsapp?: WhatsAppView; copy_out?: CopyOutView; manual_followup?: ManualFollowupView; lead_id: string; send_footer?: string | null; currentness_held?: boolean; provenance?: OutreachProvenance | null; id: string; to_email: string; subject: string; body: string; status: string; error: string | null; sent_at: number | null; test?: number; evidence_state?: 'machine' | 'human' | 'unverified' }

// #1805: said when the day's cap is reached — the shared builder, with the reset time the route
// returns, in the reader's own timezone.
const sendCapNote = (cap: number, resetsAt: number | null) => dailyCapMessage(cap, resetsAt, Intl.DateTimeFormat().resolvedOptions().timeZone)
const ERR: Record<string, string> = {
  not_sales_contact: 'The published address is for recruitment, support, privacy or another restricted purpose. Saved words remain unchanged; approval and sending are blocked.',
  sender_identity_missing: 'Add your name and mailing address in the form at the top of this page first.',
  draft_changed: 'This draft changed while the test was being prepared, so nothing was sent. Check the current words and try again.',
  gmail_not_connected: 'Connect your mailbox in Settings first. Nothing was sent.',
  gmail_reconnect_needed: 'Gmail needs to be reconnected in Settings.',
  suppressed: 'This address unsubscribed, so it will not be emailed.',
  daily_cap: 'You have sent all of today\'s emails. More tomorrow, to keep your mailbox safe.',
  gmail_rate_limited: 'Gmail is rate limiting you. Try again later.',
  changed_since_approval: 'The message changed after approval. Approve it again.',
  lead_currentness_unconfirmed: 'Event timing is unconfirmed. This draft is preserved for inspection but cannot be approved or sent.',
  recipient_provenance_missing: 'Nothing was sent. This saved message cannot be retried. A mailbox check alone is not enough. For future outreach, choose a different eligible lead with a named work email published on the company’s own website.',
  review_unreadable: 'The website check could not be read just now. Nothing was sent and nothing was changed. Try again in a minute.',
  domain_unconfirmed: 'The website behind this draft is not confirmed as the right company. Confirm it on the Leads page ("This website is the right company"). That check is not need or consent. If the lead shows no check there, skip this draft and create a new one from the lead.',
  lead_evidence_withdrawn: 'The lead confirmation behind this draft was withdrawn. Re-confirm the lead on the Leads page - dazl has not verified it.',
  already_sending: 'This message is already being sent.',
  send_outcome_unknown: 'Your mailbox did not confirm that send. Check your Sent folder before trying again.',
  smtp_sign_in_failed: 'Your mailbox refused the sign-in. Nothing was sent. Check the app password in Settings, then try again.',
  smtp_rejected: 'Your mailbox refused this email before sending it. Nothing was sent.',
  smtp_unavailable: 'Your mailbox could not be reached just now. Nothing was sent. Try again in a minute.',
  sender_changed: 'The mailbox you send from changed. Nothing was sent. Check Settings, then try again.',
  reply_sync_stale: 'You have emailed this address before, and dazl cannot check for their reply or unsubscribe right now. Nothing was sent. Check your inbox before writing again.',
  gmail_unavailable: 'Gmail could not be reached just now. Nothing was sent. Try again in a minute.',
  connection_replaced: 'Your mailbox connection changed while sending. Nothing was sent. Check Settings, then try again.',
  already_uncertain: 'We could not confirm whether this was sent. Check your Sent folder, then choose below.',
  copy_out_sequence: 'This email starts a 3-step sequence, which sends its later steps from a connected mailbox. Connect your mailbox to send it.',
}
// A date in the reader's own words and timezone, for the follow-up after an email they sent themselves.
const day = (at: number) => new Date(at * 1000).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })

// A Gmail connection that needs reconnecting matters only while Gmail is what would send: with the tenant's own
// mailbox connected (Refs #2122) approved emails go out from it, so the reconnect banner would be wrong there.
type Mailboxes = { gmail?: { status?: string } | null; mailbox?: { kind?: string; email?: string } | null }
const gmailDownFor = (sj: Mailboxes) => sj.mailbox?.kind !== 'smtp' && gmailReconnectNotice(sj.gmail?.status)
// Plain words for a message's state; never a raw code.
const STATUS_WORDS: Record<string, string> = { sending: 'sending now', uncertain: 'not confirmed' }

export default function OutreachClient() {
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [edit, setEdit] = useState<Record<string, { subject: string; body: string }>>({})
  const [sequenceMessages,setSequenceMessages] = useState<string[]>([])
  // #1679: with reply reading off (every new, send-only Gmail connection) a sequence can never be approved, so it is not offered
  const [sequencesOff,setSequencesOff] = useState(false)
  const [autopilotOn,setAutopilotOn] = useState(false) // whether autopilot may be offered at all (false during the beta); the server decides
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
  async function load() {
    const jobId = new URLSearchParams(window.location.search).get('job_id')
    setMode(isJobId(jobId) ? 'scan' : 'all')
    if (isJobId(jobId)) {
      const lr = await fetch(`/api/leads?job_id=${jobId}&all=1`).catch(() => null)
      const lj = lr?.ok ? await lr.json().catch(() => null) : null
      setScan({ id: jobId, leadIds: lj?.leads ? lj.leads.map((l: { id: string }) => l.id) : null })
      const cr = await fetch(`/api/campaigns/${jobId}`).catch(() => null)
      const cj = cr?.ok ? await cr.json().catch(() => null) : null
      setPlayOffer(cj && 'offer' in cj ? cj.offer ?? null : null)
    }
    try { const r = await fetch('/api/outreach'); if (r.ok) { const j = await r.json(); setMsgs(j.messages); const requested = new URLSearchParams(window.location.search).get('message_id'); const draft = typeof requested === 'string' && /^[a-f0-9]{24}$/.test(requested) ? (j.messages as Msg[]).find(m => m.id === requested && ['draft','approved'].includes(m.status)) : null; if (draft) setEdit(e => e[draft.id] ? e : { ...e, [draft.id]: { subject: draft.subject, body: draft.body } }); setAutopilotOn(j.autopilot_available === true); setLoadFailed(false) } else setLoadFailed(true) } catch { setLoadFailed(true) } finally { setLoaded(true) }
    try { const seq=await fetch('/api/outreach/sequences'); if(seq.ok) { const sj=await seq.json() as { sequences:{message_id:string}[]; gates?:{id:string;ok:boolean}[] }; setSequenceMessages(sj.sequences.map(s=>s.message_id)); setSequencesOff((sj.gates??[]).some(g=>g.id==='read_consent'&&!g.ok)) } } catch { /* sequence markers are optional; the email list above still stands */ }
    try { const sr=await fetch('/api/outreach/settings'); if (sr.ok) { const sj=await sr.json() as Mailboxes; setGmailDown(gmailDownFor(sj)); setSendingFrom(typeof sj.mailbox?.email === 'string' ? sj.mailbox.email : null) } } catch { /* the banner is optional; SendReadiness still reports readiness */ }
  }
  useEffect(() => { void load(); const refresh=()=>void load(); window.addEventListener('sequences-updated',refresh); window.addEventListener('sender-updated',refresh); return ()=>{ window.removeEventListener('sequences-updated',refresh); window.removeEventListener('sender-updated',refresh) } }, []) // eslint-disable-line react-hooks/set-state-in-effect -- every setState in load() follows an await

  // #1804 (CodeRabbit): if the grant is revoked or reconnected in another tab, refresh the banner
  // state when this tab regains focus instead of waiting for a reload. Only the settings read runs
  // here; the full list still reloads on the events above.
  useEffect(() => { const onFocus=()=>{ void fetch('/api/outreach/settings').then(async sr=>{ if (sr.ok) { const sj=await sr.json() as Mailboxes; setGmailDown(gmailDownFor(sj)); setSendingFrom(typeof sj.mailbox?.email === 'string' ? sj.mailbox.email : null) } }).catch(()=>{}) }; window.addEventListener('focus',onFocus); return ()=>window.removeEventListener('focus',onFocus) }, [])

  async function createSequence(id:string) {
    setCreating(true);setNote('Preparing template sequence...')
    try {const r=await fetch('/api/outreach/sequences',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'create',message_id:id})});const j=await r.json(); if(!r.ok) setNote(ERR[j.error] ?? `Could not create sequence (${j.error}).`); else {await load();window.location.reload()}} catch {setNote('Could not reach the server. Refresh before retrying.')} finally {setCreating(false)}
  }

  async function polish(id: string) {
    setNote('')
    const r = await fetch('/api/outreach/polish', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message_id: id }) })
    const j = await r.json()
    if (r.ok && j.rewritten) setNote(`Draft rewritten with AI${j.usage?.model ? ` (${j.usage.model}${j.usage.input_tokens != null ? `, ${j.usage.input_tokens} in / ${j.usage.output_tokens} out tokens` : ''})` : ''}. Review the new text below before anything is approved.`)
    else setNote(j.note || j.error || 'The rewrite did not work - the original draft is unchanged.')
    void load()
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

  async function act(id: string, action: string) {
    setNote('')
    const r = await fetch(`/api/outreach/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) })
    const j = await r.json()
    if (!r.ok) setNote(j.error === 'daily_cap' && Number.isInteger(j.cap) ? sendCapNote(j.cap, Number.isInteger(j.resets_at) ? j.resets_at : null) : ERR[j.error] || 'That did not work')
    else if (j.result === 'uncertain') setNote('Your mailbox did not confirm the send. Check your Sent folder, then choose whether it went out.')
    else if (j.result === 'test_sent') setNote(`Test sent to ${j.to} — the exact email, with the footer and unsubscribe link as the prospect would get them. This draft is unchanged.`)
    void load()
  }
  // #1711: a refused save used to collapse into one generic note, so a blank subject looked like it had
  // silently reverted. The API error code now names the field, shown under the editor; the edit stays open.
  const [editError, setEditError] = useState<Record<string, string>>({})
  const SAVE_ERR: Record<string, string> = {
    bad_subject: 'The subject cannot be empty or longer than 150 characters. Nothing was saved; your last saved subject is still in place.',
    bad_body: 'The message must be 20 to 3000 characters. Nothing was saved; your last saved message is still in place.',
    not_editable: 'This message can no longer be edited.',
    not_found: 'This message is no longer there. Reload the page.',
  }
  async function save(id: string) {
    const e = edit[id]
    const r = await fetch(`/api/outreach/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(e) })
    if (r.ok) { setEdit(x => { const n = { ...x }; delete n[id]; return n }); setEditError(x => { const n = { ...x }; delete n[id]; return n }); void load() }
    else { const j = await r.json().catch(() => null) as { error?: string } | null; setEditError(x => ({ ...x, [id]: SAVE_ERR[j?.error ?? ''] ?? 'That change could not be saved. Your last saved words are still in place.' })) }
  }

  const btn = 'btn-ghost text-xs px-3 py-1.5'
  // #1711: skipped drafts used to stay in the list forever (there is no delete). They are hidden by default now.
  const [showSkipped, setShowSkipped] = useState(false)
  const base = scan ? (scan.leadIds ? forScan(msgs, scan.leadIds) : []) : msgs
  // the toggle counts what this view can actually reveal: the scan-filtered list, not every scan's skipped
  const skippedCount = base.filter(m => m.status === 'skipped').length
  const shown = showSkipped ? base : base.filter(m => m.status !== 'skipped')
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
      {scan && <p className="text-sm border-l-2 border-black pl-3 mb-4" data-testid="scan-filter">{scan.leadIds === null
        ? <>Could not load that scan&apos;s emails. Reload to retry, or </>
        : <>Showing the {shown.length} email{shown.length === 1 ? '' : 's'} from one scan. </>}
        <a className="underline" href="/app/outreach">{scan.leadIds === null ? 'show all emails' : 'Show all emails'}</a>{scan.leadIds === null ? '.' : ''} <a className="underline" href={`/app/leads?job_id=${scan.id}`}>Back to its leads</a></p>}
      {scan && playOffer !== undefined && <div className="mb-4" data-testid="outreach-play-offer"><PlayOfferCard jobId={scan.id} offer={playOffer} onChange={setPlayOffer} /></div>}
      {loaded && !loadFailed && msgs.length === 0 && <p className="text-[#666] text-sm">No emails yet. Open Leads and choose Draft email on a lead with a published address.</p>}
      {loaded && !loadFailed && skippedCount > 0 && <label className="flex items-center gap-2 text-xs text-[#555] mb-4 cursor-pointer"><input type="checkbox" checked={showSkipped} onChange={x => setShowSkipped(x.target.checked)} /> Show skipped ({skippedCount})</label>}
      <div className="flex flex-col gap-3">
        {shown.map(m => {
          const e = edit[m.id]
          const copy = m.status === 'approved' ? m.copy_out : undefined
          return (
            <div key={m.id} className="card p-4 text-sm">
              <div className="flex justify-between text-[#555] text-xs mb-2"><span>To {m.to_email}{m.test ? <span className="ml-2 text-[10px] uppercase tracking-wide text-[#111] border border-[#999] px-1 py-0.5">test mode</span> : null}</span><span>{m.sent_manually_at ? 'sent by you' : STATUS_WORDS[m.status] ?? m.status}</span></div>
              {m.error && m.status !== 'sent' && <p className="text-xs text-[#555] mb-2">{ERR[m.error] ?? 'The last try did not go through.'}</p>}
              {m.currentness_held && ['draft','approved'].includes(m.status) && <p className="text-xs border-l-2 border-black pl-3 mb-2">Held: event timing and current need are unconfirmed. Original draft preserved, approval and sending blocked.</p>}
              {m.evidence_state === 'human' && ['draft','approved'].includes(m.status) && <p className="text-xs text-[#333] border-l-2 border-[#111] pl-3 mb-2">Lead confirmed by you - dazl did not verify the quote. Withdrawing your confirmation on the Leads page blocks approval and sending.</p>}
              {m.evidence_state === 'unverified' && ['draft','approved'].includes(m.status) && <p className="text-xs text-[#111] font-medium border-l-2 border-[#111] pl-3 mb-2">Lead confirmation withdrawn - this can no longer be approved or sent unless you re-confirm the lead or dazl verifies it.</p>}
              {['draft','approved'].includes(m.status) && <Provenance value={m.provenance} />}
              {e ? (
                <div className="flex flex-col gap-2">
                  <div className="text-xs text-[#555]">To: {m.to_email} <span className="text-[#999]">(read-only — to check the final email first, save and use “Send test to me”; the test goes to your own inbox)</span></div>
                  <input className="bg-white border border-black/20 rounded px-3 py-2" value={e.subject} maxLength={150} onChange={x => setEdit({ ...edit, [m.id]: { ...e, subject: x.target.value } })} aria-label="Subject" />
                  <textarea className="bg-white border border-black/20 rounded px-3 py-2" rows={9} value={e.body} maxLength={3000} onChange={x => setEdit({ ...edit, [m.id]: { ...e, body: x.target.value } })} aria-label="Message" />
                  <div className="flex gap-2"><button className={btn} onClick={() => save(m.id)}>Save</button><button className={btn} onClick={() => setEdit(({ [m.id]: _, ...rest }) => rest)}>Cancel</button></div>
                  {editError[m.id] && <p className="text-xs text-[#111] border-l-2 border-[#111] pl-3" role="alert">{editError[m.id]}</p>}
                </div>
              ) : (
                <>
                  <div className="font-medium break-words mb-1">{m.subject}</div>
                  <pre className="whitespace-pre-wrap break-words text-[#333] font-sans mb-3">{m.body}</pre>
                  {(m.status === 'draft' || m.status === 'approved') && (m.send_footer ? <div className="mb-3"><pre className="whitespace-pre-wrap break-words text-[#666] font-sans text-xs" aria-label="Added automatically when sent">{m.send_footer}</pre><p className="text-[11px] text-[#999] mt-1">Added when sent, from your current Settings. Edit your name or address there before sending if it is wrong.</p></div> : <p className="text-xs text-[#666] mb-3">Sending needs your name and mailing address - add them in the form at the top of this page. They are appended automatically.</p>)}
                  <div className="flex gap-2 flex-wrap">
                    {(m.status === 'draft' || m.status === 'approved') && <button className={btn} onClick={() => setEdit({ ...edit, [m.id]: { subject: m.subject, body: m.body } })}>Edit</button>}
                    {!m.currentness_held && m.evidence_state !== 'unverified' && m.status === 'draft' && !sequenceMessages.includes(m.id) && <button className={btn} onClick={() => act(m.id, sendingFrom ? 'approve' : 'approve_copy')}>Approve</button>}
                    {m.status === 'draft' && <button className={btn} title="Rewrite the draft text with AI" onClick={() => void polish(m.id)}>Rewrite with AI</button>}
                    {!m.currentness_held && m.evidence_state !== 'unverified' && m.status === 'draft' && !sequenceMessages.includes(m.id) && !sequencesOff && <button className={btn} disabled={creating} onClick={()=>void createSequence(m.id)} title="Creates editable templates without an AI call or provider charge">Create 3-step sequence (templates)</button>}
                    {!m.currentness_held && m.evidence_state !== 'unverified' && m.status === 'approved' && !copy && <span className="inline-flex flex-wrap items-center gap-2"><button className="btn-primary text-xs px-3 py-1.5" onClick={() => act(m.id, 'send')}>Send now</button>{sendingFrom && <span className="text-xs text-[#666]">from {sendingFrom}</span>}</span>}
                    {(m.status === 'draft' || m.status === 'approved') && <button className={btn} title="Send the exact final email, footer and unsubscribe link included, to your own connected mailbox" onClick={() => act(m.id, 'test')}>Send test to me</button>}
                    {(m.status === 'draft' || m.status === 'approved') && <button className={btn} onClick={() => act(m.id, 'skip')}>Skip</button>}
                    {m.status === 'uncertain' && <><button className={btn} onClick={() => act(m.id, 'mark_sent')}>It was sent</button><button className={btn} onClick={() => act(m.id, 'retry')}>It was not sent, allow retry</button></>}
                    {m.status === 'sent' && !m.test && <button className={btn} title="They asked not to be contacted again: dazl stops email, phone and WhatsApp to them" onClick={() => void askedToStop(m.id)}>They asked me to stop</button>}
                  </div>
                  {m.status === 'sent' && m.whatsapp_to && <p className="text-xs text-[#555] mt-2">Sent by you on WhatsApp to {m.whatsapp_to}.</p>}
                  {copy && ('email' in copy
                    ? <div className="mt-3"><CopyOut email={copy.email} title="No mailbox is connected" intro="dazl cannot send this email for you until you connect your mailbox. You can still send it yourself from your own email app." onSent={() => recordSent(m.id, 'sent_manually', copy.words_rev)} /></div>
                    : <p className="text-xs border-l-2 border-black pl-3 mt-3" data-testid="copy-out-held">No mailbox is connected, and you cannot send this one yourself right now either. {copyOutWords(copy.held)}</p>)}
                  {m.status === 'approved' && m.whatsapp && !m.currentness_held && m.evidence_state !== 'unverified' && <WhatsAppOut view={m.whatsapp} onSent={phone => recordWhatsApp(m.id, phone, m.whatsapp!.words_rev)} />}
                  {m.manual_followup && <div className="mt-3 text-sm" data-testid="manual-followup">
                    {m.manual_followup.state === 'sent' && <p className="text-xs text-[#555]">Follow-up sent by you on {day(m.manual_followup.at)}. dazl sends nothing more to them on its own.</p>}
                    {m.manual_followup.state === 'scheduled' && <p className="text-xs text-[#555]">Follow-up: ready to send yourself on {day(m.manual_followup.due_at)}, if they have not replied. dazl will not send it on its own.</p>}
                    {m.manual_followup.state === 'held' && <p className="text-xs border-l-2 border-black pl-3">Follow-up on hold. {followupHeldWords(m.manual_followup.reason)}</p>}
                    {m.manual_followup.state === 'ready' && <CopyOut email={m.manual_followup.email} title="Follow-up ready" intro="Send it only if they have not replied: dazl does not read replies to emails you sent yourself. It will not send this on its own." recommendConnect={false} onSent={() => recordSent(m.id, 'followup_sent_manually')} />}
                  </div>}
                </>
              )}
            </div>
          )
        })}
      </div>
      {mode === 'all' && <SequencesClient />}
      {mode === 'scan' && <p className="text-sm text-[#555] mt-8" data-testid="sequences-hidden">Cold sequences and campaign analytics cover all your scans, so they are not shown in this one-scan view. <a className="underline text-[#111]" href="/app/outreach">See all emails and sequences</a></p>}
    </div>
  )
}