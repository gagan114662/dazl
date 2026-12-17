'use client'
import { useRouter, useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import GmailGate from '../gmail-gate'
import ConversionPanel from './conversion-panel'

// One row per thread (its deciding reply), paginated and filtered on the server (lib/outreach/inbox.ts).
interface Row { gmail_id: string; thread_id: string; from_email: string; excerpt: string; classification: string; received_at: number; replies: number; company: string | null; lead_name: string | null; followups_sent: number | null; stopped: string | null; unread: boolean; needs_owner: boolean }
interface Counts { threads: number; needs_owner: number; unread: number; unread_needs_owner: number }
interface Info { available: boolean; consent_accepted: boolean; read_granted: boolean; account: string | null; threads: Row[]; next_cursor: string | null; counts: Counts; booking_url: string | null }
// A page of the list, tagged with the query it answers (status and play). Only the current query's page is shown or
// changed: a response to an earlier query (a slow first filter, a load-more or a mark-read started before a switch)
// is dropped, never merged into another filter's list or counts.
type Listed = Info & { key: string }
const queryKey = (status: Status, jobId: string | null, cls: string | null = null, since: number | null = null) => `${status}|${jobId ?? ''}|${cls ?? ''}|${since ?? ''}`
const listUrl = (status: Status, jobId: string | null, cursor: string | null, cls: string | null = null, since: number | null = null) => `/api/outreach/inbox?status=${status}${jobId ? `&job_id=${jobId}` : ''}${cls ? `&class=${cls}` : ''}${since !== null ? `&sent_since=${since}` : ''}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
type Status = 'all' | 'needs_owner' | 'unread'
const FILTERS: [Status, string, keyof Counts][] = [['all', 'All', 'threads'], ['needs_owner', 'Needs you', 'needs_owner'], ['unread', 'Unread', 'unread']]
interface ThreadMsg { dir: 'out' | 'in'; kind: 'original' | 'followup' | 'reply'; subject: string | null; body: string; at: number; classification: string | null }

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
  const [failedKey, setFailedKey] = useState<string | null>(null)
  const [moreKey, setMoreKey] = useState<string | null>(null) // a load-more in flight, for that query
  const moreCtl = useRef<AbortController | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [threads, setThreads] = useState<Record<string, ThreadMsg[]>>({})
  // #902: per-thread read state, so a failed read and a read that returned no messages each get a terminal state
  // instead of both showing Loading forever; load-more failure is shown with its own retry.
  const [threadErr, setThreadErr] = useState<Record<string, string>>({})
  const [moreErr, setMoreErr] = useState<{ key: string; msg: string } | null>(null) // keyed like moreKey: it describes ONE list, never another
  const [retryTick, setRetryTick] = useState(0)
  // First page of the current query. A filter or play change aborts the previous query's requests (first page and
  // load-more); a response that still lands after that is dropped by the aborted signal.
  useEffect(() => {
    const c = new AbortController()
    fetch(listUrl(status, jobId, null, cls, since), { signal: c.signal }).then(r => r.ok ? r.json() : Promise.reject(new Error('inbox_' + r.status)))
      .then((j: Info) => { if (!c.signal.aborted) setList({ ...j, key }) })
      .catch(() => { if (!c.signal.aborted) setFailedKey(key) })
    return () => { c.abort(); moreCtl.current?.abort() }
  }, [status, jobId, cls, since, key, retryTick]) // status, jobId, cls and since are what key is made of; retryTick is the explicit Try again
  const current = list && list.key === key ? list : null
  function loadMore() {
    if (!current?.next_cursor || moreKey === key) return
    const k = key, c = new AbortController()
    moreCtl.current = c
    setMoreKey(k); setMoreErr(null)
    fetch(listUrl(status, jobId, current.next_cursor, cls, since), { signal: c.signal }).then(r => r.ok ? r.json() : Promise.reject(new Error(`error ${r.status}`))).then((j: Info | null) => {
      if (!j || !Array.isArray(j.threads)) throw new Error('unexpected response')
      // Appended only to the list it was asked for. Rows already shown are kept; a thread that moved since the first
      // page is not shown twice.
      if (j && !c.signal.aborted) setList(cur => cur && cur.key === k ? { ...j, key: k, threads: [...cur.threads, ...j.threads.filter(t => !cur.threads.some(x => x.thread_id === t.thread_id))] } : cur)
    }).catch(() => { if (!c.signal.aborted) setMoreErr({ key: k, msg: 'Could not load older conversations. Your current list is unchanged. Try again below.' }) }).finally(() => setMoreKey(m => m === k ? null : m))
  }
  function loadThread(threadId: string) {
    setThreadErr(e => { const c = { ...e }; delete c[threadId]; return c })
    void fetch(`/api/outreach/inbox?thread_id=${encodeURIComponent(threadId)}`)
      .then(async r => {
        if (!r.ok) throw new Error(r.status === 401 || r.status === 403 ? 'your session may have expired' : `error ${r.status}`)
        const j = await r.json().catch(() => null)
        if (!j || !Array.isArray(j.messages)) throw new Error('unexpected response')
        setThreads(t => ({ ...t, [threadId]: j.messages }))
      })
      .catch((e: Error) => setThreadErr(x => ({ ...x, [threadId]: e.message === 'your session may have expired' ? 'Could not load this thread. You may need to sign in again.' : 'Could not load this thread. Check your connection and try again.' })))
  }
  function toggle(threadId: string) {
    if (open === threadId) return setOpen(null)
    setOpen(threadId)
    if (!threads[threadId]) loadThread(threadId)
    // Opening a thread reads it. The row and the totals of the list it was opened from update; if the filter or play
    // changed meanwhile, that other list keeps the server's own counts.
    const row = current?.threads.find(t => t.thread_id === threadId)
    const k = key
    if (row?.unread) void fetch('/api/outreach/inbox', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ thread_id: threadId, action: 'read' }) })
      .then(r => { if (r.ok) setList(cur => cur && cur.key === k && cur.threads.some(t => t.thread_id === threadId && t.unread) ? { ...cur, threads: cur.threads.map(t => t.thread_id === threadId ? { ...t, unread: false } : t), counts: { ...cur.counts, unread: Math.max(0, cur.counts.unread - 1), unread_needs_owner: Math.max(0, cur.counts.unread_needs_owner - (row.needs_owner ? 1 : 0)) } } : cur) }).catch(() => {})
  }
  const i = current ?? list // consent, account and booking link do not depend on the query
  if (!i) return failedKey === key ? <div className="p-8 text-sm" role="alert">Could not load your inbox. <button className="underline" onClick={() => { setFailedKey(null); setRetryTick(t => t + 1) }} data-testid="inbox-retry">Try again</button></div> : <div className="p-8 text-sm text-[#555]">Loading...</div>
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
      {i.consent_accepted && i.read_granted && !current && (failedKey === key
        ? <p className="text-sm" role="alert">Could not load these conversations. <button className="underline" onClick={() => { setFailedKey(null); setRetryTick(t => t + 1) }} data-testid="inbox-retry">Try again</button></p>
        : <p className="text-sm text-[#555]" data-testid="inbox-loading">Loading...</p>)}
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
                <button aria-expanded={open === r.thread_id} className="ml-auto text-[var(--ink)] font-medium whitespace-nowrap underline underline-offset-2 min-h-11 min-w-11 inline-flex items-center" onClick={() => toggle(r.thread_id)}>{open === r.thread_id ? 'Hide thread' : 'View thread'}</button>
              </div>
              {open === r.thread_id && (
                <div className="mb-3 border-l-2 border-[var(--line)] pl-3 space-y-4">
                  {threadErr[r.thread_id]
                    ? <p className="text-xs" role="alert" data-testid="thread-error">{threadErr[r.thread_id]} <button className="underline" onClick={() => loadThread(r.thread_id)}>Try again</button></p>
                    : !threads[r.thread_id] ? <p className="text-xs text-[#6b6b6b]" data-testid="thread-loading">Loading...</p>
                    : threads[r.thread_id].length === 0 && <p className="text-xs text-[#6b6b6b]" data-testid="thread-empty">No messages are stored for this thread.</p>}
                  {(threads[r.thread_id] ?? []).map((m, idx) => (
                    <div key={idx} className="text-sm">
                      <div className="text-xs text-[var(--ink-2)]">{m.dir === 'out' ? (m.kind === 'followup' ? 'You (automatic follow-up)' : 'You') : 'Reply'} · <MessageTime at={m.at} />{m.subject ? ` · ${m.subject}` : ''}</div>
                      {m.body && <p className="whitespace-pre-wrap mt-1">{m.body}</p>}
                    </div>
                  ))}
                </div>
              )}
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
