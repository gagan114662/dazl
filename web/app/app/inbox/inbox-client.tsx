'use client'
import { useRouter, useSearchParams } from 'next/navigation'
import { useCallback, useEffect, useRef, useState } from 'react'
import GmailGate from '../gmail-gate'
import ConversionPanel from './conversion-panel'
import { count, nullableText, readError, record, requestJson, string } from '../request-state'
import type { InboxClaim } from '@/lib/outreach/inbox-claim'

// One row per thread (its deciding reply), paginated and filtered on the server (lib/outreach/inbox.ts).
interface Row { gmail_id: string; thread_id: string; from_email: string; excerpt: string; classification: string; received_at: number; replies: number; company: string | null; lead_name: string | null; followups_sent: number | null; stopped: string | null; unread: boolean; needs_owner: boolean }
interface Counts { threads: number; needs_owner: number; unread: number; unread_needs_owner: number }
interface Info { available: boolean; consent_accepted: boolean; read_granted: boolean; account: string | null; reading_problem?: string | null; reading_notice?: string | null; threads: Row[]; next_cursor: string | null; counts: Counts; booking_url: string | null }
// A page of the list, tagged with the query it answers (status and play). Only the current query's page is shown or
// changed: a response to an earlier query (a slow first filter, a load-more or a mark-read started before a switch)
// is dropped, never merged into another filter's list or counts.
type Listed = Info & { key: string }
const queryKey = (status: Status, jobId: string | null, cls: string | null = null, since: number | null = null) => `${status}|${jobId ?? ''}|${cls ?? ''}|${since ?? ''}`
const listUrl = (status: Status, jobId: string | null, cursor: string | null, cls: string | null = null, since: number | null = null) => `/api/outreach/inbox?status=${status}${jobId ? `&job_id=${jobId}` : ''}${cls ? `&class=${cls}` : ''}${since !== null ? `&sent_since=${since}` : ''}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
type Status = 'all' | 'needs_owner' | 'unread'
const FILTERS: [Status, string, keyof Counts][] = [['all', 'All', 'threads'], ['needs_owner', 'Needs you', 'needs_owner'], ['unread', 'Unread', 'unread']]
interface ThreadMsg { dir: 'out' | 'in'; kind: 'original' | 'followup' | 'reply'; subject: string | null; body: string; at: number; classification: string | null; receipt?: string }

function isRow(v: unknown): v is Row {
  return record(v) && string(v.gmail_id) && string(v.thread_id) && !!v.thread_id && string(v.from_email) &&
    string(v.excerpt) && string(v.classification) && count(v.received_at) && count(v.replies) &&
    nullableText(v.company) && nullableText(v.lead_name) && (v.followups_sent === null || count(v.followups_sent)) &&
    nullableText(v.stopped) && typeof v.unread === 'boolean' && typeof v.needs_owner === 'boolean'
}
function isPage(v: unknown): v is Info {
  return record(v) && typeof v.available === 'boolean' && typeof v.consent_accepted === 'boolean' &&
    typeof v.read_granted === 'boolean' && nullableText(v.account) && nullableText(v.booking_url ?? null) && nullableText(v.reading_problem ?? null) && nullableText(v.reading_notice ?? null) &&
    (nullableText(v.next_cursor) || (!v.available && v.next_cursor === undefined)) &&
    Array.isArray(v.threads) && v.threads.every(isRow) && record(v.counts) && count(v.counts.threads) &&
    count(v.counts.needs_owner) && count(v.counts.unread) && count(v.counts.unread_needs_owner)
}
function isClaim(v: unknown): v is InboxClaim | null {
  return v === null || (record(v) && nullableText(v.name) && typeof v.mine === 'boolean')
}
function isDetail(v: unknown): v is { messages: ThreadMsg[]; claim?: InboxClaim | null; can_claim?: boolean } {
  return record(v) && (v.claim === undefined || isClaim(v.claim)) && (v.can_claim === undefined || typeof v.can_claim === 'boolean') &&
    Array.isArray(v.messages) && v.messages.every((m: unknown) => record(m) &&
    (m.dir === 'in' ? m.kind === 'reply' : m.dir === 'out' && (m.kind === 'original' || m.kind === 'followup')) &&
    nullableText(m.subject) && string(m.body) && count(m.at) && nullableText(m.classification) &&
    (m.receipt === undefined || (string(m.receipt) && /^[a-f0-9]{64}$/.test(m.receipt))))
}

const BADGE: Record<string, string> = {
  positive: 'text-[#265740] border-[#c4dbca] bg-[#eef6ee]',
  negative: 'text-[var(--ink-2)] border-[var(--line)]',
  opt_out: 'text-[var(--ink-2)] border-[var(--line)] bg-[var(--soft)]',
  uncertain: 'text-[#8a5a00] border-[#e8b04a] bg-[#fff7e3]',
  bounce_review: 'text-[#8a5a00] border-[#e8b04a] bg-[#fff7e3]',
  auto: 'text-[var(--ink-2)] border-[var(--line)]',
  other: 'text-[var(--ink-2)] border-[var(--line)]',
}
const LABEL: Record<string, string> = {
  positive: 'interested', negative: 'not interested', opt_out: 'opted out', auto: 'auto-reply', other: 'other',
  uncertain: 'needs your review', bounce_review: 'possible bounce - unverified',
  bounce: 'delivery failed', soft_bounce: 'temporary delivery issue', bounce_unmatched: 'unmatched delivery notice',
}

function MessageTime({ at }: { at: number }) {
  const date = new Date(at * 1000)
  if (!Number.isFinite(date.getTime())) return null
  return <time dateTime={date.toISOString()} title={date.toLocaleString()}>{date.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })}</time>
}

// The booking link belongs to the sender. Show the same advice once for the list,
// even when the inbox contains many conversations marked interested.
function InterestedNote({ link }: { link: string | null }) {
  const [copy, setCopy] = useState<'copied' | 'failed' | null>(null)
  useEffect(() => {
    if (copy !== 'copied') return
    const timer = setTimeout(() => setCopy(null), 1500)
    return () => clearTimeout(timer)
  }, [copy])
  async function copyLink() {
    if (!link) return
    try { await navigator.clipboard.writeText(link); setCopy('copied') } catch { setCopy('failed') }
  }
  return (
    <aside aria-label="Review interested replies" className="mb-4 border-l-2 border-[var(--accent)] pl-3 text-sm text-[var(--ink-2)]">
      <p>dazl uses keywords to mark replies as interested. Read the reply before acting. Nothing is sent from this page.</p>
      {link ? (
        <>
          <div className="flex items-center flex-wrap gap-x-3">
            <span className="break-all text-[var(--ink)]">{link}</span>
            <button type="button" className="underline underline-offset-2 min-h-11" onClick={copyLink}>
              <span aria-live="polite">{copy === 'copied' ? 'Copied' : copy === 'failed' ? 'Copy failed. Select the link to copy it.' : 'Copy link'}</span>
            </button>
          </div>
          <p className="text-xs">Paste this link into your reply to offer a meeting. Copying it does not check availability, reserve a time or book a meeting.</p>
        </>
      ) : <p><a href="/app/settings#sender-details" className="underline underline-offset-2">Add a booking link</a> to share it in your replies.</p>}
    </aside>
  )
}

// Keep a detail request and its acknowledgement with the mounted conversation. Closing it, changing
// filters or leaving Inbox cancels both. Reopening always reads a fresh detail rather than a cached excerpt.
function ThreadDetail({ threadId, unread, onRead }: { threadId: string; unread: boolean; onRead: (id: string) => void }) {
  const [messages, setMessages] = useState<ThreadMsg[] | null>(null)
  const [claim, setClaim] = useState<InboxClaim | null>(null)
  const [canClaim, setCanClaim] = useState(false)
  const [claimBusy, setClaimBusy] = useState(false)
  const [claimError, setClaimError] = useState('')
  const [failure, setFailure] = useState('')
  const [notice, setNotice] = useState<'failed' | 'changed' | 'viewer' | null>(null)
  const [attempt, setAttempt] = useState(0)
  const pane = useRef<HTMLDivElement>(null)
  const retry = () => { setFailure(''); setNotice(null); setAttempt(n => n + 1) }

  useEffect(() => {
    const c = new AbortController()
    void requestJson(`/api/outreach/inbox?thread_id=${encodeURIComponent(threadId)}`, isDetail, { signal: c.signal })
      .then(detail => {
        if (c.signal.aborted) return
        setMessages(detail.messages)
        setClaim(detail.claim ?? null)
        setCanClaim(detail.can_claim === true)
      })
      .catch(e => {
        if (!c.signal.aborted) setFailure(readError('this thread', e))
      })
    return () => c.abort()
  }, [threadId, attempt])

  useEffect(() => {
    if (!unread || !messages?.length || !pane.current) return
    const unseen = new Set(pane.current.querySelectorAll<HTMLElement>('[data-receipt]'))
    if (!unseen.size) return
    const c = new AbortController()
    // The window rectangle alone misses clipping inside a scroll container.
    const intersecting = new Set<Element>()
    let saving = false
    // Only the replies that actually reached the visible viewport. A long conversation may need several
    // passes. Serialize them so a slow response cannot overwrite a newer count or start a duplicate write.
    async function acknowledge() {
      if (saving || c.signal.aborted || document.visibilityState !== 'visible') return
      const visible = [...unseen].filter(node => {
        if (!intersecting.has(node)) return false
        const box = node.getBoundingClientRect()
        return node.isConnected && box.height > 0 && box.width > 0 && box.bottom > 0 && box.top < window.innerHeight &&
          box.right > 0 && box.left < window.innerWidth && getComputedStyle(node).visibility === 'visible'
      })
      if (!visible.length) return
      saving = true
      try {
        const response = await fetch('/api/outreach/inbox', { method: 'POST', signal: c.signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ thread_id: threadId, action: 'read', receipts: visible.map(node => node.dataset.receipt) }) })
        const result = response.ok ? await response.json() : null
        if (c.signal.aborted) return
        if (response.status === 403) { setNotice('viewer'); return }
        if (response.status === 409) { setNotice('changed'); return }
        if (!response.ok || result?.ok !== true || typeof result.unread !== 'boolean') throw new Error('unconfirmed')
        if (!result.unread) { onRead(threadId); return }
        for (const node of visible) unseen.delete(node)
        if (!unseen.size) { setNotice('changed'); return }
        saving = false
        void acknowledge()
      } catch {
        if (!c.signal.aborted) setNotice('failed')
      }
    }
    const check = () => { void acknowledge() }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRatio > 0) intersecting.add(entry.target)
        else intersecting.delete(entry.target)
      }
      check()
    // Edge contact has zero area. Request another notification when pixels become visible.
    }, { threshold: Number.EPSILON })
    for (const node of unseen) observer.observe(node)
    document.addEventListener('visibilitychange', check)
    return () => { c.abort(); observer.disconnect(); document.removeEventListener('visibilitychange', check) }
  }, [messages, unread, threadId, onRead])

  async function updateClaim(action: 'claim' | 'release') {
    setClaimBusy(true)
    setClaimError('')
    try {
      const response = await fetch('/api/outreach/inbox', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ thread_id: threadId, action }) })
      if (!response.ok && response.status !== 409) throw new Error('unconfirmed')
      const result: unknown = await response.json()
      if (!record(result) || !isClaim(result.claim)) throw new Error('unconfirmed')
      setClaim(result.claim)
      if (response.status === 409) setClaimError('Someone else is answering this conversation.')
    } catch {
      setClaimError('Could not confirm the change. Try again or reopen the conversation.')
    } finally { setClaimBusy(false) }
  }

  return (
    <div ref={pane} className="mb-3 border-l-2 border-[var(--line)] pl-3 space-y-4">
      {messages && (claim || canClaim) && <div className="flex flex-wrap items-center gap-x-3 text-sm">
        <p role="status" className={claim ? undefined : 'sr-only'}>{claim ? (claim.mine ? 'You’re answering this' : `${claim.name ?? 'A workspace member'} is answering this`) : ''}</p>
        {canClaim && (!claim || claim.mine) && <button type="button" className="underline underline-offset-2 min-h-11"
          disabled={claimBusy} onClick={() => void updateClaim(claim ? 'release' : 'claim')}>
          {claim ? 'Release conversation' : "I'm answering this"}
        </button>}
      </div>}
      {claimError && <p role="alert" className="text-sm">{claimError}</p>}
      {failure
        ? <p className="text-xs" role="alert" data-testid="thread-error">{failure} <button className="underline" onClick={retry}>Try again</button></p>
        : !messages ? <p className="text-xs text-[#6b6b6b]" data-testid="thread-loading">Loading...</p>
        : messages.length === 0 && <p className="text-xs text-[#6b6b6b]" data-testid="thread-empty">No messages are stored for this thread.</p>}
      {messages?.map((m, idx) => (
        <div key={idx} className="text-sm" data-receipt={m.dir === 'in' && m.receipt ? m.receipt : undefined}>
          <div className="text-xs text-[var(--ink-2)]">{m.dir === 'out' ? (m.kind === 'followup' ? 'You (automatic follow-up)' : 'You') : 'Reply'} · <MessageTime at={m.at} />{m.subject ? ` · ${m.subject}` : ''}</div>
          {m.body && <p className="whitespace-pre-wrap mt-1">{m.body}</p>}
        </div>
      ))}
      {notice === 'viewer' && <p role="status" className="text-sm">Only workspace operators and admins can mark replies as read.</p>}
      {notice === 'failed' && <p role="alert" className="text-sm">Could not confirm this reply was marked as read. <button type="button" className="underline" onClick={retry}>Try again</button></p>}
      {notice === 'changed' && <p role="status" className="text-sm">This conversation has changed. <button type="button" className="underline" onClick={retry}>Load latest replies</button></p>}
    </div>
  )
}

export default function InboxClient() {
  // ?status=needs_owner&job_id=<play> (the Outcomes page links here with both).
  const q = useSearchParams()
  const asked = q?.get('status') as Status | null
  const [status, setStatus] = useState<Status>(asked && FILTERS.some(f => f[0] === asked) ? asked : 'all')
  const [jobId, setJobId] = useState<string | null>(/^[a-f0-9]{24}$/.test(q?.get('job_id') ?? '') ? q!.get('job_id') : null)
  // ?class=positive (Home's Interested tile, #1040): only threads whose deciding reply is interested; the API filters it.
  // Read from the URL on every navigation (a plain Inbox link turns it off); Show all replies removes it from the URL.
  const router = useRouter()
  const cls = q?.get('class') === 'positive' ? 'positive' : null
  // ?sent_since=<epoch> (Home's Replied / Interested tiles): only threads replying to emails sent since then, as the tiles count
  const sinceRaw = q?.get('sent_since') ?? null, since = sinceRaw !== null && /^\d{1,12}$/.test(sinceRaw) ? Number(sinceRaw) : null
  const sinceBad = sinceRaw !== null && since === null   // a hand-edited link: said, never silently widened to every thread
  const showAll = () => { const u = new URLSearchParams(q?.toString() ?? ''); u.delete('class'); u.delete('sent_since'); const s = u.toString(); router.replace(`/app/inbox${s ? `?${s}` : ''}`, { scroll: false }) }
  const key = queryKey(status, jobId, cls, since)
  const [list, setList] = useState<Listed | null>(null) // the newest page that arrived, for whichever query it answers
  const [failed, setFailed] = useState<{ key: string; message: string } | null>(null)
  const [moreKey, setMoreKey] = useState<string | null>(null) // a load-more in flight, for that query
  const moreCtl = useRef<AbortController | null>(null)
  const [expanded, setOpen] = useState<{ key: string; id: string } | null>(null)
  const open = expanded?.key === key ? expanded.id : null
  const [moreErr, setMoreErr] = useState<{ key: string; msg: string } | null>(null) // keyed like moreKey: it describes ONE list, never another
  const [retryTick, setRetryTick] = useState(0)
  // First page of the current query. A filter or play change aborts the previous query's requests (first page and
  // load-more); a response that still lands after that is dropped by the aborted signal.
  useEffect(() => {
    const c = new AbortController()
    requestJson(listUrl(status, jobId, null, cls, since), isPage, { signal: c.signal })
      .then(page => { if (!c.signal.aborted) { setList({ ...page, key }); setFailed(null); setMoreErr(null) } })
      .catch(e => { if (!c.signal.aborted) setFailed({ key, message: readError('your inbox', e) }) })
    return () => { c.abort(); moreCtl.current?.abort() }
  }, [status, jobId, cls, since, key, retryTick]) // status, jobId, cls and since are what key is made of; retryTick is the explicit Try again
  const current = list && list.key === key ? list : null
  function loadMore() {
    if (!current?.next_cursor || moreKey === key) return
    const k = key, c = new AbortController()
    moreCtl.current = c
    setMoreKey(k); setMoreErr(null)
    requestJson(listUrl(status, jobId, current.next_cursor, cls, since), isPage, { signal: c.signal }).then(j => {
      // Appended only to the list it was asked for. Rows already shown are kept; a thread that moved since the first
      // page is not shown twice.
      if (j && !c.signal.aborted) setList(cur => cur && cur.key === k ? { ...j, key: k, threads: [...cur.threads, ...j.threads.filter(t => !cur.threads.some(x => x.thread_id === t.thread_id))] } : cur)
    }).catch(e => { if (!c.signal.aborted) setMoreErr({ key: k, msg: readError('older conversations', e) + ' Your current list is unchanged. Try again below.' }) }).finally(() => {
      if (moreCtl.current === c) setMoreKey(null)
    })
  }
  const onRead = useCallback((threadId: string) => {
    setList(cur => {
      if (!cur || cur.key !== key) return cur
      const row = cur.threads.find(t => t.thread_id === threadId)
      if (!row?.unread) return cur
      return {
        ...cur,
        threads: cur.threads.map(t => t === row ? { ...t, unread: false } : t),
        counts: { ...cur.counts, unread: Math.max(0, cur.counts.unread - 1),
          unread_needs_owner: Math.max(0, cur.counts.unread_needs_owner - (row.needs_owner ? 1 : 0)) },
      }
    })
  }, [key])
  const i = current ?? list // consent, account and booking link do not depend on the query
  const loadError = failed?.key === key && <p className="text-sm" role="alert">{failed.message} <button className="underline min-h-11" onClick={() => { setFailed(null); setRetryTick(t => t + 1) }} data-testid="inbox-retry">Try again</button></p>
  if (!i) return <div className="p-8 text-sm">{loadError || <p role="status">Loading...</p>}</div>
  return (
    <div className="p-4 sm:p-8 max-w-4xl [overflow-wrap:anywhere]">
      <h1 className="text-2xl font-bold tracking-tight mb-4">Inbox</h1>
      <ConversionPanel />
      {sinceBad && <p className="text-sm mb-4" role="alert" data-testid="since-bad">This link&apos;s date filter is not valid, so every thread is shown. <button type="button" className="underline" onClick={showAll}>Clear it</button></p>}
      {(cls === 'positive' || since !== null) && <p className="text-sm mb-4" data-testid="class-filter">{since !== null
        ? `Showing threads with a reply from a person to an email sent since ${new Date(since * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}${cls === 'positive' ? ' whose latest reply is interested' : ''}, as counted on Home. `
        : 'Showing threads whose latest reply is interested, not counting auto-replies (a later delivery notice in the thread counts; all time, not only the last 30 days). '}
        <button type="button" className="underline" onClick={showAll}>Show all replies</button></p>}
      {i.consent_accepted && i.read_granted && i.account && (
        <p className="text-sm text-[var(--ink-2)] max-w-prose mb-5">Reading replies to your outreach as <span className="font-medium text-[var(--ink)]">{i.account}</span>. With your consent, dazl also checks delivery-failure notices for its sends. Unmatched notices are not kept as replies.</p>
      )}
      {i.reading_problem && <p className="text-sm max-w-prose mb-5" role="status" data-testid="reading-problem">{i.reading_problem} <a className="underline underline-offset-2" href="/app/settings">Open Settings</a></p>}
      {i.reading_notice && <p className="text-sm max-w-prose mb-5" role="status" data-testid="reading-notice">{i.reading_notice}</p>}
      {(!i.consent_accepted || !i.read_granted) && (
        <GmailGate intro="Check your reply settings. New Gmail connections can only send email. Look for replies and delivery notices in your own mailbox." />
      )}
      {i.consent_accepted && i.read_granted && (
        <div className="flex flex-wrap items-center gap-2 mb-4" role="group" aria-label="Filter conversations" data-testid="inbox-filters">
          {FILTERS.map(([st, label, ck]) => (
            <button key={st} className={st === status ? 'btn-primary btn-sm' : 'btn-ghost btn-sm'} aria-pressed={st === status} onClick={() => { setOpen(null); setMoreErr(null); setStatus(st) }} data-testid={`inbox-filter-${st}`}>
              {label} <span className="tabular-nums">{current ? current.counts[ck] : '…'}</span>
            </button>
          ))}
          {jobId && <span className="text-xs text-[#555]" data-testid="inbox-play-scope">This play only. <button className="underline" onClick={() => { setOpen(null); setJobId(null) }}>Show every play</button></span>}
        </div>
      )}
      {loadError || (i.consent_accepted && i.read_granted && !current &&
        <p role="status" className="text-sm text-[#555]" data-testid="inbox-loading">Loading...</p>)}
      {current && i.consent_accepted && i.read_granted && current.threads.length === 0 && (
        <div className="text-sm text-[#555]">{/* "No replies yet" only when nothing narrows the list: under Home's filters (?sent_since, ?class) an empty list is the filter's, not the workspace's */}
          <p className="card p-5" data-testid="inbox-empty">{status === 'all' && !jobId && !cls && since === null ? 'No replies yet. When someone answers an outreach email, it shows up here.' : 'No conversations match this filter.'}</p></div>
      )}
      {current?.threads.some(r => r.classification === 'positive') && i.consent_accepted && i.read_granted &&
        <InterestedNote key={i.booking_url} link={i.booking_url} />}
      {current && current.threads.length > 0 && (
        <ul className="card divide-y divide-[var(--line)]" aria-label="Conversations">
          {current.threads.map(r => (
            <li key={r.thread_id} className="px-4 sm:px-5 pt-4 pb-2" data-testid="inbox-thread">
              <div className="flex items-center justify-between gap-x-3 gap-y-2 flex-wrap">
                <div className="text-sm">
                  {r.unread && <span role="img" className="inline-block w-2 h-2 rounded-full bg-[var(--accent)] mr-2 align-middle" aria-label="Unread" />}
                  <span className={r.unread ? 'font-semibold' : 'font-medium'}>{r.company || r.from_email}</span>
                  {r.company && <span className="text-[var(--ink-2)]"> ({r.lead_name || r.from_email})</span>}
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-2)]">
                  <span className={`px-2 py-0.5 rounded-full border font-medium ${BADGE[r.classification] ?? BADGE.other}`}>{LABEL[r.classification] ?? r.classification.replace(/_/g, ' ')}</span>
                  <MessageTime at={r.received_at} />
                </div>
              </div>
              {r.excerpt && <p className="text-sm mt-2">{r.excerpt}</p>}
              <div className="text-xs text-[var(--ink-2)] mt-1 flex flex-wrap items-center gap-x-3">
                {r.replies > 1 && <span>{r.replies} replies</span>}
                <span>{r.stopped === 'review' ? 'Follow-ups stopped: this reply needs your review' : r.stopped ? `Follow-ups stopped (${r.stopped.replace(/_/g, ' ')})` : r.followups_sent ? `Follow-ups sent: ${r.followups_sent}` : 'No follow-up sent'}</span>
                <button aria-expanded={open === r.thread_id} className="ml-auto text-[var(--ink)] font-medium whitespace-nowrap underline underline-offset-2 min-h-11 min-w-11 inline-flex items-center" onClick={() => setOpen(open === r.thread_id ? null : { key, id: r.thread_id })}>{open === r.thread_id ? 'Hide thread' : 'View thread'}</button>
              </div>
              {open === r.thread_id && <ThreadDetail key={key} threadId={r.thread_id} unread={r.unread} onRead={onRead} />}
            </li>
          ))}
        </ul>
      )}
      {moreErr && moreErr.key === key && <p className="text-sm mt-4" role="alert" data-testid="inbox-more-error">{moreErr.msg}</p>}
      {current?.next_cursor && (
        <button className="btn-ghost btn-sm mt-4" onClick={loadMore} disabled={moreKey === key} data-testid="inbox-more">{moreKey === key ? 'Loading...' : 'Show older conversations'}</button>
      )}
    </div>
  )
}
