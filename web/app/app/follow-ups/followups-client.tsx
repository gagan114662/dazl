'use client'
import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import GmailGate from '../gmail-gate'
import { GMAIL_EXPLAINER_PATH } from '@/lib/auth-google-explainer'
import { subscribeFocusRefresh } from '@/lib/focus-refresh'
import { followupAsk } from '@/lib/outreach/followup-ask'
import { ACCOUNT_COOLDOWN_WORDS, RECIPIENT_COOLDOWN_WORDS } from '@/lib/outreach/recipient-cooldown'
import type { FollowupOverview } from '@/lib/outreach/followups'
// Why nothing will be sent (lib/outreach/followups.ts accountHold/threadHold): the runner's own checks, read-only.
const HOLD: Record<string, string> = {
  not_available: 'automatic sending is not available on this server',
  autopilot_off: 'autopilot is off',
  autopilot_paused: 'autopilot is paused',
  consent_outdated: 'autopilot needs your consent again (the terms changed)',
  followups_off: 'the follow-ups switch is off',
  uncertain_send: 'an earlier send has an unknown result - check your Gmail Sent folder first',
  gmail_or_identity: 'Gmail or your sender details need attention',
  reply_reading_unavailable: 'reply reading is unavailable',
  reply_sync_stale: 'replies haven’t synced in the last two hours',
  sequence: 'this lead is in a sequence, which sends instead',
  authority_unreadable: 'the safety check is temporarily unavailable',
  undeliverable: 'this address can’t receive email',
  suppressed: 'this address unsubscribed or bounced',
  no_consent: 'no current follow-up consent from this person',
  replied_again: 'they replied again - this thread is left for you',
  daily_cap: 'today\'s sending limit is reached; it sends when the 24-hour window has room',
}
interface Warm { thread_id: string; company: string; name: string; to_email: string; last_reply_at: number; reply_excerpt: string; reopen: { status: string; body: string } | null }

// One row layout for every list: when the page column is narrower than 36rem (a phone, or a tablet beside the
// sidebar), the schedule or hold stacks under the name and address, each at full width; wider, it sits on the right in
// a column of its own, so a long hold reason never squeezes the name. Long names and addresses wrap instead of
// overflowing. Sized by the page column (a container query), not the window.
const ROW = 'p-4 text-sm flex flex-col gap-1 @xl:flex-row @xl:items-center @xl:gap-4'
const WHO = 'min-w-0 @xl:flex-1 [overflow-wrap:anywhere]'
const SIDE = 'text-xs text-[#555] min-w-0 [overflow-wrap:anywhere] @xl:text-right @xl:shrink-0 @xl:w-56'
const STOPPED: Record<string, string> = { replied: 'They replied again - the sequence stops for you to handle', bounced: 'The address bounced', unsubscribed: 'They unsubscribed', manual: 'Stopped by you', domain_unconfirmed: 'The website is not confirmed as the right company. This thread is stopped and confirming it later does not restart it. Check the lead on the Leads page and start a new draft if you still want to write',
 evidence_withdrawn: 'Lead confirmation withdrawn - re-confirm the lead on the Leads page to contact them again' }
const day = (t: number) => new Date(t * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

export default function FollowupsClient() {
  const [snapshot, setSnapshot] = useState<{ data: FollowupOverview; deadline: number | null } | null>(null)
  const [scheduleExpired, setScheduleExpired] = useState(false)
  const [error, setError] = useState('')
  const overviewRequest = useRef<AbortController | null>(null)
  const [warm, setWarm] = useState<Warm[]>([])
  const [reopens, setReopens] = useState<Warm[]>([])
  const [warmMsg, setWarmMsg] = useState('')
  const loadWarm = () => fetch('/api/outreach/reopen').then(r => r.ok ? r.json() : null).then(j => { if (j) { setWarm(j.warm); setReopens(j.reopens) } }).catch(() => {})
  useEffect(() => { void loadWarm() }, [])
  async function reopenAction(action: string, threadId: string, body?: string) {
    setWarmMsg('')
    let r: Response
    try { r = await fetch('/api/outreach/reopen', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, thread_id: threadId, ...(body !== undefined ? { body } : {}) }) }) } catch { setWarmMsg('Could not reach the server. Reload before trying again.'); return }
    const j = await r.json().catch(() => ({}))
    if (!r.ok) {
      const known: Record<string, string> = {
        suppressed: 'That address unsubscribed or bounced.',
        recipient_cooldown: RECIPIENT_COOLDOWN_WORDS,
        account_cooldown: ACCOUNT_COOLDOWN_WORDS,
        already_created: 'A re-open already exists for this thread.',
        send_uncertain: 'This send may already have gone out. Check your Gmail Sent folder before doing anything else.',
        gmail_reconnect_needed: 'Nothing was sent. Your re-open is still a draft.',
        gmail_not_connected: 'Nothing was sent. Connect Gmail in Settings before trying again.',
        gmail_unavailable: 'Gmail is unavailable. Nothing was sent. Try again shortly.',
        connection_replaced: 'Your Gmail connection changed while sending. Nothing was sent. Check the connection before trying again.',
        already_sent: 'This re-open was already sent.',
        final: 'This re-open was already handled.',
        not_editable: 'This re-open can no longer be edited.',
        daily_cap: 'Daily sending limit reached. Nothing was sent; the draft is kept for later.',
        draft_changed: 'The recipient changed while sending. Review the draft again. Nothing was sent.',
        authority_unreadable: 'We couldn’t check whether it’s safe to send. Nothing was sent. Try again shortly.',
        undeliverable: 'This address can’t receive email. Nothing was sent.',
        not_sales_contact: 'The published address is for recruitment, support, privacy or another restricted purpose. Saved words remain unchanged; sending is blocked.',
        lead_currentness_unconfirmed: 'Event timing is unconfirmed. This draft is preserved for inspection but cannot be sent.',
        recipient_provenance_missing: 'Nothing was sent. This saved message cannot be retried. A mailbox check alone is not enough. For future outreach, choose a different eligible lead with a named work email published on the company’s own website.',
        review_unreadable: 'The website check could not be read just now. Nothing was sent and nothing was changed. Try again in a minute.',
        domain_unconfirmed: 'The website behind this draft is not confirmed as the right company. Confirm it on the Leads page ("This website is the right company"). That check is not need or consent. If the lead shows no check there, skip this draft and create a new one from the lead.',
        lead_evidence_withdrawn: 'The lead confirmation behind this draft was withdrawn. Re-confirm the lead on the Leads page - dazl has not verified it.',
        paused: 'Sending is paused. Resume it in Settings, then try again. Nothing was sent.',
        send_in_progress: 'This send is still in progress. Wait a few minutes, then check your Gmail Sent folder.',
        not_uncertain: 'This re-open is no longer waiting on a result.',
        already_uncertain: 'An earlier send has an unknown result. Check your Gmail Sent folder first.',
      }
      const reconnect = j.error === 'gmail_reconnect_needed'
      setWarmMsg(typeof j.error === 'string' && known[j.error] ? known[j.error] : 'Could not do that')
      if (reconnect) setSnapshot(current => current && { ...current, data: { ...current.data, account: null, gmailNeedsReconnect: true } })
      void loadWarm() // the row may have changed under this page: drop stale controls
      if (reconnect || j.error === 'connection_replaced' || j.error === 'gmail_not_connected') void loadOverview()
      return
    }
    setWarm(j.warm); setReopens(j.reopens)
  }
  const loadOverview = useCallback(async () => {
    overviewRequest.current?.abort()
    const request = new AbortController()
    overviewRequest.current = request
    const startedAt = performance.now()
    setScheduleExpired(true)
    try {
      const response = await fetch('/api/outreach/followups', { signal: request.signal })
      if (request.signal.aborted) return
      if (!response.ok) { setError(response.status === 401 ? 'Sign in first.' : 'Could not load follow-ups'); return }
      const result: FollowupOverview = await response.json()
      if (request.signal.aborted) return
      // Count the request's elapsed time against the server's window before showing any promise.
      const deadline = result.recheck_at == null ? null : startedAt + (result.recheck_at - result.checked_at) * 1000
      setScheduleExpired(deadline !== null && performance.now() >= deadline)
      setSnapshot({ data: result, deadline })
      setError('')
    } catch { if (!request.signal.aborted) setError('Could not load follow-ups') }
  }, [])
  useEffect(() => {
    void loadOverview()
    const unsubscribe = subscribeFocusRefresh((_, kind) => { if (kind === 'focus') void loadOverview() })
    return () => { unsubscribe(); overviewRequest.current?.abort() }
  }, [loadOverview])

  useEffect(() => {
    if (snapshot?.deadline == null) return
    const delay = Math.min(Math.max(0, snapshot.deadline - performance.now()), 2_147_483_647)
    const timer = window.setTimeout(() => void loadOverview(), delay)
    return () => window.clearTimeout(timer)
  }, [snapshot, loadOverview])

  const data = snapshot?.data
  const active = (data?.threads ?? []).filter(t => !t.stopped)
  const stopped = (data?.threads ?? []).filter(t => t.stopped)
  const reconnect = data?.gmailNeedsReconnect && reopens.some(t => t.reopen?.status === 'draft')
  const ask = data ? followupAsk(data) : null
  return (
    <div className="@container p-4 sm:p-8 max-w-3xl">
      <h1 className="text-2xl font-semibold tracking-tight mb-1">Follow-ups</h1>
      <p className="text-[#555] text-sm mb-6">
        {ask === 'unavailable' ? 'You manage replies in your own email during the beta.' : data ? 'Automatic follow-ups only go to people who replied with interest, at most two per thread, 3 and 5 days after the last activity. A new reply from them stops the sequence.' : 'Review your follow-ups here.'}
        {data && !data.enabled && ask !== 'unavailable' && ' They are off right now.'}
      </p>
      {data?.hold && data.hold !== 'followups_off' && data.threads.some(t => t.scheduled_at) && (
        <p className="text-sm mb-6 border-l-2 border-[#e8b04a] pl-3" role="status" data-testid="followups-held">Nothing will be sent right now: {HOLD[data.hold] ?? data.hold}. Dates below are the schedule, not a promise.</p>
      )}
      {data?.account && <p className="text-xs text-[#555] -mt-4 mb-6">Gmail connected as <span className="font-medium">{data.account}</span>.</p>}
      {error && <p className="text-[#111] text-sm border-l-2 border-[#111] pl-3" role="status">{error}</p>}
      {/* #2037: the same sentence as Settings (Replies) while autopilot is not available; Settings then offers no follow-ups switch */}
      {ask === 'unavailable' && <div className="mb-6 card p-6 text-sm text-[#555]" role="status" data-testid="followups-unavailable">Automatic follow-ups are not available during the beta: you write and send every reply yourself.</div>}
      {ask === 'connect' && (
        <div className="mb-6">
          <GmailGate intro="Automatic follow-ups need reply access. New Gmail connections only allow sending." ownMailboxNote="Automatic follow-ups to people who replied are not sent from this mailbox. Answer them from your own email." />
        </div>
      )}
      {ask === 'switch' && (
        <div className="mb-6 card p-6 text-sm text-[#555]">
          Gmail is connected. Turn on the follow-ups switch in <a className="underline underline-offset-2" href="/app/settings">Settings</a> to start automatic follow-ups.
        </div>
      )}
      {data && (
        <>
          <h2 className="text-sm font-semibold mb-2">Active sequences</h2>
          <div className="card divide-y divide-black/5 mb-8">
            {active.length === 0 ? (
              <p className="p-6 text-center text-[#666] text-sm">No active sequences.{ask === 'unavailable' ? '' : ' A sequence starts when someone replies with interest to an outreach email.'}</p>
            ) : active.map(t => (
              <div key={t.thread_id} data-testid="active-row" className={ROW}>
                <div className={WHO}>
                  <div className="font-medium">{t.company || t.name || t.to_email}</div>
                  <div className="text-[#666] text-xs">{t.to_email}{t.last_lead_reply_at ? ` · replied ${day(t.last_lead_reply_at)}` : ''}</div>
                </div>
                <div className={SIDE}>
                  {t.followups_sent} of 2 sent
                  {t.next_due_at && (scheduleExpired
                    ? <div>schedule said {day(t.next_due_at)}</div>
                    : <div>{t.next_due_at <= data.checked_at ? 'next one due now' : `next one ${day(t.next_due_at)}`}, if still eligible</div>)}
                  {!t.next_due_at && t.scheduled_at && t.hold && <div data-testid="thread-held">held: {HOLD[t.hold] ?? t.hold}<br /><span className="text-[#999]">schedule said {day(t.scheduled_at)}</span></div>}
                </div>
              </div>
            ))}
          </div>
          {(warm.length > 0 || reopens.length > 0) && (
            <>
              <h2 className="text-sm font-semibold mb-2">Warm again</h2>
              <p className="text-[#666] text-xs mb-2">They replied with interest, then went quiet 30-90 days ago. Re-opens are drafts - nothing sends unless you review it and press send. One per thread, ever.</p>
              <div className="card divide-y divide-black/5 mb-8">
                {warm.map(t => (
                  <div key={t.thread_id} className="p-4 text-sm flex items-center gap-4">
                    <div className="flex-1 min-w-0">
                      <div className="font-medium">{t.company || t.name || t.to_email}</div>
                      <div className="text-[#666] text-xs">{t.to_email} · last replied {day(t.last_reply_at)}</div>
                      {t.reply_excerpt && <div className="text-[#999] text-xs truncate">They wrote: &ldquo;{t.reply_excerpt}&rdquo;</div>}
                    </div>
                    <button onClick={() => void reopenAction('draft', t.thread_id)} className="font-mono text-xs uppercase border border-black px-2 py-1 hover:bg-black hover:text-white">Draft re-open</button>
                  </div>
                ))}
                {reopens.filter(r => r.reopen).map(t => (
                  <ReopenRow key={t.thread_id} t={t} onAction={reopenAction} />
                ))}
              </div>
              {(reconnect || warmMsg) && <p className="text-[#111] text-xs mb-4 border-l-2 border-[#111] pl-3" role="status">
                {/* Client navigation lets the editor's blur save finish when the link is clicked. */}
                {reconnect && <><Link href={GMAIL_EXPLAINER_PATH} prefetch={false} className="font-medium underline underline-offset-2">Reconnect Gmail</Link> before sending your re-open.</>}
                {reconnect && warmMsg && ' '}{warmMsg}
              </p>}
            </>
          )}
          {data.sent.length > 0 && (
            <>
              <h2 className="text-sm font-semibold mb-2">Sent follow-ups</h2>
              <div className="card divide-y divide-black/5 mb-8">
                {data.sent.map((m, i) => (
                  <div key={`${m.thread_id}-${m.step}-${i}`} className={ROW}>
                    <div className={WHO}>
                      <div className="font-medium">{m.company || m.to_email}</div>
                      <div className="text-[#666] text-xs">follow-up {m.step + 1} of 2 · {m.status}</div>
                    </div>
                    <div className={SIDE}>{day(m.created_at)}</div>
                  </div>
                ))}
              </div>
            </>
          )}
          {stopped.length > 0 && (
            <>
              <h2 className="text-sm font-semibold mb-2">Stopped</h2>
              <div className="card divide-y divide-black/5">
                {stopped.map(t => (
                  <div key={t.thread_id} data-testid="stopped-row" className={ROW}>
                    <div className={WHO}>
                      <div className="font-medium">{t.company || t.name || t.to_email}</div>
                      <div className="text-[#666] text-xs">{STOPPED[t.stopped ?? ''] ?? `Stopped (${t.stopped})`}</div>
                    </div>
                    <div className={SIDE}>{t.followups_sent} of 2 sent</div>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}

function ReopenRow({ t, onAction }: { t: Warm; onAction: (action: string, threadId: string, body?: string) => void }) {
  const [body, setBody] = useState(t.reopen?.body ?? '')
  const st = t.reopen?.status ?? 'draft'
  return (
    <div className="p-4 text-sm">
      <div className="flex items-center gap-3">
        <div className="font-medium flex-1">{t.company || t.name || t.to_email} <span className="text-[#666] text-xs font-normal">{st === 'sent' ? ' - re-open sent' : st === 'skipped' ? ' - skipped' : st === 'approved' ? ' - send started, outcome not confirmed. Check your Gmail Sent folder before doing anything else' : '- draft, review before sending'}</span></div>
        {st === 'draft' && <button onClick={() => onAction('send', t.thread_id, body)} className="font-mono text-xs uppercase border border-black px-2 py-1 hover:bg-black hover:text-white">Send this</button>}
        {(st === 'draft') && <button onClick={() => onAction('skip', t.thread_id)} className="text-xs text-[#666] hover:text-black">Skip</button>}
        {st === 'approved' && <button onClick={() => onAction('mark_sent', t.thread_id)} className="font-mono text-xs uppercase border border-black px-2 py-1 hover:bg-black hover:text-white">It was sent</button>}
        {st === 'approved' && <button onClick={() => onAction('retry', t.thread_id)} className="text-xs text-[#666] hover:text-black">Not in Sent after 10+ minutes - back to draft</button>}
      </div>
      {st === 'approved' && <p className="text-[#b45309] text-xs mt-2">Only choose &ldquo;back to draft&rdquo; after you have waited at least 10 minutes and found nothing in your Gmail Sent folder. A delayed delivery can still arrive, and sending again could email them twice. &ldquo;It was sent&rdquo; sends nothing.</p>}
      {st === 'draft'
        ? <textarea className="field w-full mt-2" rows={5} value={body} onChange={e => setBody(e.target.value)} onBlur={() => { if (body !== t.reopen?.body) void onAction('edit', t.thread_id, body) }} />
        : <p className="text-[#666] text-xs mt-2 whitespace-pre-wrap">{t.reopen?.body}</p>}
    </div>
  )
}
