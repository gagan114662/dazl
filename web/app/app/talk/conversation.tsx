'use client'
// #2552, #2591 row 4: with DAZL_TALK_ENABLED=1 (lib/talk/enabled.ts) signed-in Home is one conversation. The person
// says or types what they want; POST /api/talk reads the message into one action, and this page runs it through the
// routes every other page uses: POST /api/scan starts a search, POST /api/outreach writes a draft, and a draft on
// screen is approved and sent, with the words the person saw, only on its Send it button or a "send it" that POST
// /api/talk confirmed (lib/talk/send-gate.ts). Leads, Outreach and Settings stay the detail pages each reply links to.
import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { startRefusal, type StartRefusal } from '@/lib/scan/start-refusal'
import { offersPlanInterest, planInterestState, type PlanInterestState } from '@/lib/plan-interest-copy'
import { takeIntroduction, saveIntroduction } from '@/lib/landing-intro'
import { saveSearchDraft, takeSearchDraft } from '@/lib/search-draft'
import { offerLabel } from '@/lib/offer-line'
import { sellerInput, WELCOME_HREF } from '@/lib/welcome'
import { TALK_COMPANY_MAX, TALK_LEADS_MAX, TALK_MESSAGE_MAX } from '@/lib/talk/limits'
import TrialRefusalNotice from '../trial-refusal-notice'
import PlanInterestBox from '../plan-interest-box'
import { Icon } from '../ui/icons'
import {
  alreadyDrafted, ASK_SELLS, cannotDraft, companiesFound, confirmSend, draftChanged, DRAFT_FAILED, draftShown, explainLead, GREETING_NEW,
  leadsFound, LOST_SEARCH, MORE_ON_LEADS, NO_DRAFT, NO_LEADS_YET, NOT_ON_LIST, NOT_STARTED, NO_MAILBOX, queued, START_FROM_SITE, searchEnded, searching,
  SEND_FAILED, SEND_UNCERTAIN, sentTo, talkCompany, talkLead, talkTrouble, toCheck, UNCONFIRMED_START,
  type TalkCompany, type TalkLead,
  VOICE_LISTENING, VOICE_NOTE, VOICE_START, VOICE_STOP,
} from './talk-words'
import { useVoice } from './voice'

type Goto = { href: string; label: string }
// footer: the sender's name, address and unsubscribe line the send adds, shown so the person sees every word that goes out.
interface Draft { id: string; to: string; subject: string; body: string; footer: string | null; rev: number }
type Item = { n: number; from: 'you'; text: string }
  | { n: number; from: 'dazl'; text: string; links?: Goto[]; companies?: TalkCompany[]; credit?: { by: string; release: string }; leads?: TalkLead[]; first?: number; draft?: Draft }
interface Search { query: string; job: string | null; ended: boolean; companies: boolean; more: boolean }
// pending: a change asked for while this conversation's search runs; it starts when that search ends.
interface Convo { items: Item[]; search: Search | null; pending: { query: string; sells: string | null } | null; leads: TalkLead[]; focus: number | null; draft: Draft | null }
const EMPTY: Convo = { items: [], search: null, pending: null, leads: [], focus: null, draft: null }
// What a search start came to. A search that did not start gives the person's words back to the box to change.
type Started = 'started' | 'asked' | 'stopped'
// Refusals POST /api/talk answers for this message alone; any other failure means no model could read it.
const READ_REFUSALS = new Set(['spend_limit', 'accounting_pending', 'spend_refused', 'rate_limited', 'unreadable', 'forbidden'])
const JOB = /^[0-9a-f]{24}$/
const POLL_MS = 4000
const KEPT_ITEMS = 80
const COMPANIES_SHOWN = 5

export const SELLS_SETTINGS_HREF = '/app/settings#account'
const leadsHref = (job: string) => `/app/leads?job_id=${job}`
const outreachHref = (id: string) => `/app/outreach?message_id=${encodeURIComponent(id)}`
// Loading another page is a page load, outside the component (as the sign-in forms do).
function open(to: string) { window.location.assign(to) }
function reload() { window.location.reload() }
const post = (url: string, body: unknown, ms = 30000) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) })
const readJson = async (r: Response) => r.json().catch(() => null) as Promise<Record<string, unknown> | null>
// A route's own refusal sentence is shown as it is; a bare code never is.
const plainError = (j: Record<string, unknown> | null): string | null => typeof j?.error === 'string' && /\s/.test(j.error.trim()) ? j.error.trim() : null

// The thread is kept in this tab only, for one person in one workspace: coming back from Leads or Outreach shows it
// again, and another account signed in on the same browser never reads it.
const storeKey = (tenant: string, actor: string) => `dazl:talk:${tenant}:${actor}`
function restore(key: string): Convo | null {
  try {
    const raw = sessionStorage.getItem(key)
    const c = raw ? JSON.parse(raw) as Convo : null
    return c && Array.isArray(c.items) && Array.isArray(c.leads) ? { ...EMPTY, ...c } : null
  } catch { return null }
}

interface Message { id: string; to_email?: string | null; subject?: string | null; body?: string | null; send_footer?: string | null; status?: string; draft_revision?: number | null }
const asDraft = (m: Message): Draft | null => typeof m.id === 'string' && Number.isSafeInteger(m.draft_revision) && m.to_email
  ? { id: m.id, to: m.to_email, subject: m.subject ?? '', body: m.body ?? '', footer: m.send_footer?.trim() ? m.send_footer : null, rev: m.draft_revision as number } : null
// The log keeps its last KEPT_ITEMS lines. A draft whose line has left the log is no longer on screen, so it can no longer be sent.
const onScreen = (c: Convo): Convo => c.draft && !c.items.some(i => i.from === 'dazl' && i.draft?.id === c.draft!.id) ? { ...c, draft: null } : c
async function readMessages(query: string): Promise<{ messages: Message[]; mailbox: boolean } | null> {
  const r = await fetch(`/api/outreach?${query}`, { cache: 'no-store' })
  const j = r.ok ? await readJson(r) : null
  return Array.isArray(j?.messages) ? { messages: j.messages as Message[], mailbox: j.mailbox_ready === true } : null
}

export default function Conversation() {
  const [c, setC] = useState<Convo>(EMPTY)
  const cRef = useRef<Convo>(EMPTY)
  // Every change goes through the ref first, so an action that changes the thread and then reads it sees its own change.
  const change = useCallback((f: (old: Convo) => Convo) => { const next = f(cRef.current); cRef.current = next; setC(next) }, [])
  const say = useCallback((text: string, extra: Omit<Extract<Item, { from: 'dazl' }>, 'n' | 'from' | 'text'> = {}) =>
    change(old => onScreen({ ...old, items: [...old.items, { n: (old.items.at(-1)?.n ?? 0) + 1, from: 'dazl' as const, text, ...extra }].slice(-KEPT_ITEMS) })), [change])
  const heard = useCallback((text: string) =>
    change(old => onScreen({ ...old, items: [...old.items, { n: (old.items.at(-1)?.n ?? 0) + 1, from: 'you' as const, text }].slice(-KEPT_ITEMS) })), [change])

  const [key, setKey] = useState<string | null>(null)
  const [offer, setOffer] = useState('')
  const [example, setExample] = useState('')
  const [profile, setProfile] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [fromSite, setFromSite] = useState(false)
  const [text, setText] = useState('')
  // Spoken words join what is already in the box, for the person to read and send.
  const voice = useVoice(useCallback((words: string) => {
    setText(current => (current.trim() ? `${current.trimEnd()} ${words}` : words).slice(0, TALK_MESSAGE_MAX))
    document.getElementById('app-search-query')?.focus()
  }, []))
  const [busy, setBusy] = useState(false)
  const working = useRef(false)
  const [refused, setRefused] = useState<StartRefusal | null>(null)
  // A start whose outcome is unknown stops further starts from this page until Leads has been checked, as the search box did.
  const [unconfirmed, setUnconfirmed] = useState(false)
  const [billing, setBilling] = useState(false)
  const [interest, setInterest] = useState<PlanInterestState | null>(null)

  useEffect(() => {
    let live = true
    void fetch('/api/usage').then(r => r.ok ? r.json() : null).then(j => {
      if (live && j) { setBilling(j.billing_available === true); setInterest(planInterestState(j)) }
    }).catch(() => {})
    void fetch('/api/workspace', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(j => {
      const tenant = j?.current?.tenant_id, actor = j?.you?.id
      if (!live || typeof tenant !== 'string' || typeof actor !== 'string') return
      const k = storeKey(tenant, actor)
      const saved = restore(k)
      if (saved) { cRef.current = saved; setC(saved) }
      setKey(k)
    }).catch(() => {})
    return () => { live = false }
  }, [])
  // A workspace switched in another tab leaves everything this page read (the offer, the thread, the plan) belonging to
  // the workspace it was in, and a search started from it would carry that offer into the new one, where the search
  // route saves it. So the page loads again, as a switch in its own tab does, and reads all of it for the new workspace.
  useEffect(() => {
    if (!key) return
    let live = true
    const check = () => {
      if (document.visibilityState !== 'visible') return
      void fetch('/api/workspace', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(j => {
        const tenant = j?.current?.tenant_id, actor = j?.you?.id
        if (!live || typeof tenant !== 'string' || typeof actor !== 'string' || storeKey(tenant, actor) === key) return
        live = false
        reload()
      }).catch(() => {})
    }
    window.addEventListener('focus', check); document.addEventListener('visibilitychange', check)
    return () => { live = false; window.removeEventListener('focus', check); document.removeEventListener('visibilitychange', check) }
  }, [key])
  useEffect(() => {
    if (!key) return
    try { sessionStorage.setItem(key, JSON.stringify(c)) } catch { /* storage full or disabled: the thread lasts this page */ }
  }, [key, c])

  useEffect(() => {
    if (profile !== 'loading') return
    let live = true
    void fetch('/api/settings/profile', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(saved => {
      if (!live) return
      if (typeof saved?.sells !== 'string') { setProfile('failed'); return }
      const sells = saved.sells.trim()
      let intro = ''
      try { intro = takeIntroduction(sessionStorage) } catch { /* storage disabled */ }
      // A visitor's introduction from the public page is said here by a new seller; a returning workspace never takes it.
      // A website address is left for the setup page, which reads sites.
      if (sells.length < 3 && intro) {
        if ('url' in sellerInput(intro)) { try { saveIntroduction(sessionStorage, intro) } catch { /* storage disabled */ } setFromSite(true) }
        else setText(current => current || intro)
      }
      const previous = saved.buyer?.request ?? saved.buyer?.summary
      if (typeof previous === 'string' && previous.trim().length >= 3 && previous.length <= 120) setExample(previous.trim())
      setOffer(sells)
      setProfile('ready')
    }).catch(() => { if (live) setProfile('failed') })
    return () => { live = false }
  }, [profile])
  // A request another page handed over (the leads page's widen action) is put in the box for the person to send.
  useEffect(() => {
    try {
      const draft = takeSearchDraft(sessionStorage)
      if (draft) queueMicrotask(() => setText(current => current || draft))
    } catch { /* storage disabled */ }
  }, [])
  // A refusal's next step can leave this page (Settings, Leads, linking Google): what is in the box, or else what was said,
  // is offered again there.
  useEffect(() => {
    if (!refused) return
    const last = [...cRef.current.items].reverse().find(i => i.from === 'you')?.text ?? ''
    try { saveSearchDraft(sessionStorage, text.trim() || last) } catch { /* storage disabled */ }
  }, [refused, text])

  const startSearch = useCallback(async (query: string, stated: string | null): Promise<Started> => {
    const sells = stated ?? offer
    if (sells.length < 3) {
      change(old => ({ ...old, search: { query, job: null, ended: true, companies: false, more: false } }))
      say(ASK_SELLS)
      return 'asked'
    }
    const unknown = (): Started => { setUnconfirmed(true); say(UNCONFIRMED_START, { links: [{ href: '/app/leads', label: 'Check Leads' }] }); return 'stopped' }
    let r: Response, j: Record<string, unknown> | null
    try { r = await post('/api/scan', { offer: sells, query }, 60000); j = await readJson(r) } catch { return unknown() }
    const job = typeof j?.job_id === 'string' && JOB.test(j.job_id) ? j.job_id : null
    if (r.ok && job) {
      // The search route saved a newly stated offer to the profile; the box shows it from now on.
      if (stated) setOffer(stated)
      change(old => ({ ...old, search: { query, job, ended: false, companies: false, more: false }, pending: null, leads: [], focus: null, draft: null }))
      say(searching(query), { links: [{ href: leadsHref(job), label: 'Open on Leads' }] })
      return 'started'
    }
    if (r.ok || !j || (r.status >= 500 && !j.error)) return unknown()
    const running = cRef.current.search
    if (j.error === 'scan_active' && running?.job && !running.ended) {
      change(old => ({ ...old, pending: { query, sells: stated } }))
      say(queued(query))
      return 'asked'
    }
    setRefused(startRefusal(r.status, j, billing))
    say(NOT_STARTED)
    return 'stopped'
  }, [offer, billing, change, say])

  const explain = useCallback((lead: TalkLead) => {
    const at = cRef.current.leads.findIndex(l => l.id === lead.id)
    if (at >= 0) change(old => ({ ...old, focus: at + 1 }))
    say(explainLead(lead), lead.source ? { links: [{ href: lead.source.url, label: `Open ${lead.source.host}` }] } : {})
  }, [change, say])

  const writeTo = useCallback(async (lead: TalkLead) => {
    const at = cRef.current.leads.findIndex(l => l.id === lead.id)
    // The draft on screen until now is no longer the one "send it" means, whether or not this one is written.
    change(old => ({ ...old, focus: at >= 0 ? at + 1 : old.focus, draft: null }))
    if (!lead.draft.ok) { say(cannotDraft(lead, lead.draft.reason)); return }
    try {
      const r = await post('/api/outreach', { lead_id: lead.id })
      const j = await readJson(r)
      const again = r.status === 409 && j?.code === 'already_drafted'
      if (!r.ok && !again) {
        say(plainError(j) ?? DRAFT_FAILED, typeof j?.fix_href === 'string' && j.fix_href.startsWith('/app/') ? { links: [{ href: j.fix_href, label: 'Fix it' }] } : {})
        return
      }
      const read = await readMessages(again ? `lead_id=${encodeURIComponent(lead.id)}` : `message_id=${encodeURIComponent(String(j?.id ?? ''))}`)
      const m = read?.messages.find(x => again ? x.status === 'draft' || x.status === 'approved' : x.id === j?.id)
      const draft = m ? asDraft(m) : null
      if (!draft) { say(again ? 'You already wrote to them. Outreach shows that email.' : DRAFT_FAILED, { links: [{ href: '/app/outreach', label: 'Open Outreach' }] }); return }
      change(old => ({ ...old, draft }))
      say(again ? alreadyDrafted(draft.to) : draftShown(draft.to), { draft, links: [{ href: outreachHref(draft.id), label: 'Change the words on Outreach' }] })
    } catch { say(DRAFT_FAILED) }
  }, [change, say])

  // "send it": the draft on screen, approved and sent with the words the person saw. A changed draft is shown again
  // instead of sent, and a send whose outcome is unknown is never retried here.
  const send = useCallback(async () => {
    const shown = cRef.current.draft
    if (!shown) { say(NO_DRAFT); return }
    const fail = (j: Record<string, unknown> | null) => say(plainError(j) ?? SEND_FAILED, { links: [{ href: outreachHref(shown.id), label: 'Open on Outreach' }] })
    let read: Awaited<ReturnType<typeof readMessages>>
    try { read = await readMessages(`message_id=${encodeURIComponent(shown.id)}`) } catch { fail(null); return }
    const m = read?.messages.find(x => x.id === shown.id)
    if (!read || !m) { fail(null); return }
    if (m.status === 'sent') { change(old => ({ ...old, draft: null })); say(sentTo(shown.to)); return }
    const now = asDraft(m)
    if (!now || (m.status !== 'draft' && m.status !== 'approved')) { fail(null); return }
    if (now.rev !== shown.rev || now.subject !== shown.subject || now.body !== shown.body || now.footer !== (shown.footer ?? null)) {
      change(old => ({ ...old, draft: now }))
      say(draftChanged(now.to), { draft: now, links: [{ href: outreachHref(now.id), label: 'Change the words on Outreach' }] })
      return
    }
    if (!read.mailbox) { say(NO_MAILBOX, { links: [{ href: '/app/settings', label: 'Open Settings' }, { href: outreachHref(shown.id), label: 'Open on Outreach' }] }); return }
    try {
      if (m.status === 'draft') {
        const a = await post(`/api/outreach/${encodeURIComponent(shown.id)}`, { action: 'approve', words_rev: shown.rev })
        const aj = await readJson(a)
        if (!a.ok || aj?.ok !== true) { fail(aj); return }
      }
    } catch { fail(null); return }
    try {
      const s = await post(`/api/outreach/${encodeURIComponent(shown.id)}`, { action: 'send', words_rev: shown.rev })
      const sj = await readJson(s)
      change(old => ({ ...old, draft: null }))
      if (s.ok && sj?.result === 'sent') say(sentTo(shown.to))
      else if (s.ok && sj?.result === 'uncertain') say(SEND_UNCERTAIN, { links: [{ href: outreachHref(shown.id), label: 'Open on Outreach' }] })
      else fail(sj)
    } catch {
      change(old => ({ ...old, draft: null }))
      say(SEND_UNCERTAIN, { links: [{ href: outreachHref(shown.id), label: 'Open on Outreach' }] })
    }
  }, [change, say])

  const run = useCallback(async (message: string): Promise<Started | void> => {
    const now = cRef.current
    const draftOpen = now.draft !== null
    let r: Response | null = null, j: Record<string, unknown> | null = null
    try {
      r = await post('/api/talk', {
        message, search: now.pending?.query ?? now.search?.query ?? null,
        leads: now.leads.map(l => l.company.replace(/\s+/g, ' ').trim().slice(0, TALK_COMPANY_MAX)), focus: now.focus, draft: draftOpen,
      }, 60000)
      j = await readJson(r)
    } catch { /* no answer reads as no model below */ }
    const turn = r?.ok && j?.turn && typeof j.turn === 'object' ? j.turn as Record<string, unknown> : null
    if (!turn) {
      const code = typeof j?.error === 'string' ? j.error : 'unavailable'
      // When no model could read it, a first message from a seller whose offer is saved is the search itself, as Home's
      // search box was before the conversation.
      if (!READ_REFUSALS.has(code) && !now.search && offer.length >= 3 && message.length >= 3) return startSearch(message, null)
      say(talkTrouble(code), code === 'no_model' ? { links: [{ href: '/app/settings', label: 'Open Settings' }] } : {})
      return
    }
    const lead = typeof turn.lead === 'number' ? now.leads[turn.lead - 1] : undefined
    if (turn.do === 'search' && typeof turn.query === 'string') return startSearch(turn.query, typeof turn.sells === 'string' ? turn.sells : null)
    if ((turn.do === 'explain' || turn.do === 'draft') && !lead) say(now.leads.length ? NOT_ON_LIST : NO_LEADS_YET)
    else if (turn.do === 'explain' && lead) explain(lead)
    else if (turn.do === 'draft' && lead) await writeTo(lead)
    else if (turn.do === 'send') {
      const lastSaid = [...now.items].reverse().find(i => i.from === 'dazl')
      const shown = now.draft
      if (!shown) say(NO_DRAFT)
      else if (turn.confirmed === true && lastSaid?.from === 'dazl' && lastSaid.draft?.id === shown.id && lastSaid.draft.rev === shown.rev) await send()
      else say(confirmSend(shown.to), { draft: shown, links: [{ href: outreachHref(shown.id), label: 'Change the words on Outreach' }] })
    }
    else if (turn.do === 'say' && typeof turn.text === 'string') say(turn.text)
    else say(talkTrouble('unreadable'))
  }, [offer, startSearch, explain, writeTo, send, say])

  const ready = profile === 'ready'
  const newSeller = ready && offer.length < 3
  const greeting: Item | null = newSeller ? { n: 0, from: 'dazl', text: GREETING_NEW, links: [{ href: WELCOME_HREF, label: START_FROM_SITE }] } : null
  // One action at a time: a second message or button waits until the first has answered.
  const act = useCallback(async (line: string, f: () => Promise<void> | void) => {
    if (working.current) return
    working.current = true
    setBusy(true); setRefused(null)
    // The greeting a new seller answered stays above their answer.
    if (newSeller && !cRef.current.items.length) say(GREETING_NEW, { links: [{ href: WELCOME_HREF, label: START_FROM_SITE }] })
    heard(line)
    try { await f() } finally { working.current = false; setBusy(false) }
  }, [heard, say, newSeller])

  function submit(e: React.FormEvent) {
    e.preventDefault()
    const message = text.replace(/\s+/g, ' ').trim()
    if (!message || profile !== 'ready' || working.current || unconfirmed) return
    setText('')
    void act(message, async () => { if (await run(message) === 'stopped') setText(current => current || message) })
  }

  // The search's progress, read every few seconds while it runs: the first listed companies, then each lead as research
  // backs it, then one line when it ends. Reads only; the status read also wakes a queued search, as Leads' does.
  const job = c.search && !c.search.ended ? c.search.job : null
  const startRef = useRef(startSearch)
  useEffect(() => { startRef.current = startSearch }, [startSearch])
  useEffect(() => {
    if (!job) return
    let live = true, timer: ReturnType<typeof setTimeout> | undefined
    // The change asked for while this search ran starts once it has ended.
    const next = () => {
      const p = cRef.current.pending
      if (!p) return
      change(old => ({ ...old, pending: null }))
      void startRef.current(p.query, p.sells)
    }
    const tick = async () => {
      try {
        const s = await fetch(`/api/scan/status?job_id=${job}`, { cache: 'no-store' })
        if (!live) return
        if (s.status === 404) { change(old => old.search?.job === job ? { ...old, search: { ...old.search, ended: true } } : old); say(LOST_SEARCH); next(); return }
        const status = s.ok ? String((await readJson(s))?.status ?? '') : ''
        if (!live) return
        if (!cRef.current.search?.companies) {
          const cr = await fetch(`/api/scan/companies?job_id=${job}&offset=0`, { cache: 'no-store' })
          const cj = cr.ok ? await readJson(cr) : null
          const list = cj?.list as { total?: number; more?: boolean; places?: string[]; release?: string } | null | undefined
          const rows = Array.isArray(cj?.companies) ? (cj.companies as Parameters<typeof talkCompany>[0][]) : []
          if (live && list && rows.length && cRef.current.search?.job === job) {
            change(old => old.search ? { ...old, search: { ...old.search, companies: true } } : old)
            const credit = typeof cj?.attribution === 'string' && typeof list.release === 'string' ? { by: cj.attribution, release: list.release } : undefined
            say(companiesFound(Number(list.total) || rows.length, list.more === true, Array.isArray(list.places) ? list.places.slice(0, 3) : []), { companies: rows.slice(0, COMPANIES_SHOWN).map(talkCompany), credit })
          }
        }
        const lr = await fetch(`/api/leads?job_id=${job}`, { cache: 'no-store' })
        const lj = lr.ok ? await readJson(lr) : null
        if (!live || cRef.current.search?.job !== job) return
        // A leads read that did not answer says nothing about the search: it is read again, never taken as no leads.
        if (!Array.isArray(lj?.leads)) throw new Error('leads not read')
        const rows = Array.isArray(lj?.leads) ? lj.leads as (Parameters<typeof talkLead>[0] & { quarantined_at?: number | null; review_reason?: string | null })[] : []
        const shown = new Set(cRef.current.leads.map(l => l.id))
        const fresh = rows.filter(l => l.quarantined_at == null && !l.review_reason && l.company?.trim() && !shown.has(l.id)).map(talkLead)
        const room = TALK_LEADS_MAX - shown.size
        const add = fresh.slice(0, Math.max(0, room))
        if (add.length) {
          const first = shown.size + 1
          change(old => ({ ...old, leads: [...old.leads, ...add] }))
          say(leadsFound(first === 1, add.length), { leads: add, first })
        }
        if (fresh.length > add.length && !cRef.current.search?.more) {
          change(old => old.search ? { ...old, search: { ...old.search, more: true } } : old)
          say(MORE_ON_LEADS, { links: [{ href: leadsHref(job), label: 'Open on Leads' }] })
        }
        if (status === 'done' || status === 'failed') {
          const toLook = rows.filter(l => l.quarantined_at == null && !!l.review_reason).length
          change(old => old.search ? { ...old, search: { ...old.search, ended: true } } : old)
          say([searchEnded(status, cRef.current.leads.length), toLook ? toCheck(toLook) : ''].filter(Boolean).join(' '), { links: [{ href: leadsHref(job), label: 'Open on Leads' }] })
          next()
          return
        }
      } catch { /* a missed read is read again on the next tick */ }
      if (live) timer = setTimeout(() => void tick(), POLL_MS)
    }
    void tick()
    return () => { live = false; if (timer) clearTimeout(timer) }
  }, [job, change, say])

  const items: Item[] = greeting && !c.items.length ? [greeting] : c.items
  const logEnd = useRef<HTMLLIElement>(null)
  const last = c.items.at(-1)?.n
  useEffect(() => { if (last) logEnd.current?.scrollIntoView({ block: 'nearest' }) }, [last])
  const focusField = (field: 'offer' | 'query') => { if (field === 'offer') open(SELLS_SETTINGS_HREF); else document.getElementById('app-search-query')?.focus() }

  return (
    <section className="goal-entry talk mb-10" aria-labelledby="app-search-heading">
      <h1 id="app-search-heading" className="text-3xl sm:text-4xl font-bold tracking-tight mb-4"><label htmlFor="app-search-query">Who do you want to <span>reach?</span></label></h1>
      <p id="search-hint" className="search-hint">Find potential customers and see the evidence behind each match.</p>
      {items.length > 0 && <ol className="talk-log" role="log" aria-live="polite" aria-label="Conversation with dazl" data-testid="talk-log">
        {items.map(i => <li key={i.n} className={`talk-${i.from}`} ref={i.n === last ? logEnd : undefined}>
          <span className="sr-only">{i.from === 'you' ? 'You: ' : 'dazl: '}</span>
          <p>{i.text}</p>
          {i.from === 'dazl' && i.companies && <ul className="talk-companies">
            {i.companies.map((co, k) => <li key={k}>
              <strong>{co.website ? <a href={co.website} target="_blank" rel="noopener noreferrer">{co.name}</a> : co.name}</strong>
              {co.place && <span> · {co.place}</span>}
              <span className="talk-meta">{[co.phone, co.email].filter(Boolean).join(' · ') || 'No phone or email listed'}</span>
            </li>)}
          </ul>}
          {i.from === 'dazl' && i.credit && <p className="talk-meta">Business listings: <a href="https://docs.overturemaps.org/attribution/" target="_blank" rel="noopener noreferrer">{i.credit.by}</a>, release {i.credit.release}. Includes data from Meta, Microsoft and Foursquare, merged and filtered by dazl. Area boundaries © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>.</p>}
          {i.from === 'dazl' && i.leads && <ol className="talk-leads" start={i.first}>
            {i.leads.map(l => <li key={l.id}>
              <strong>{l.company}</strong>
              {l.why && <span className="talk-why">{l.why}</span>}
              <span className="talk-meta">{[l.date, l.contact ?? 'No contact found yet', l.source ? l.source.host : 'No source page'].join(' · ')}</span>
              <span className="talk-acts">
                <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => void act('Why this one?', () => explain(l))}>Why this one?</button>
                <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => void act(`Write to ${l.company}`, () => writeTo(l))}>Write to them</button>
              </span>
            </li>)}
          </ol>}
          {i.from === 'dazl' && i.draft && <div className="talk-draft">
            <p className="talk-meta">To {i.draft.to}</p>
            <p><strong>{i.draft.subject}</strong></p>
            <p className="talk-body">{i.draft.body}</p>
            {i.draft.footer && <><p className="talk-meta">Added when it is sent:</p><p className="talk-body">{i.draft.footer}</p></>}
            {c.draft?.id === i.draft.id && c.draft.rev === i.draft.rev &&
              <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => void act('Send it', send)}>Send it</button>}
          </div>}
          {i.from === 'dazl' && i.links && <p className="talk-links">{i.links.map(x =>
            <a key={x.href + x.label} href={x.href} {...(/^https?:/.test(x.href) ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>{x.label}</a>)}</p>}
        </li>)}
        {busy && <li className="talk-dazl" role="status"><p className="talk-meta">Working on it…</p></li>}
      </ol>}
      {fromSite && <p className="text-sm mb-3"><a className="underline underline-offset-2" href={WELCOME_HREF}>Read the website you entered</a></p>}
      <form id="new-search" onSubmit={submit} className="w-full" data-testid="app-search-start">
        <div className="search-scene">
          <div className="search-composer">
            <Icon name="search" className="composer-icon" />
            <textarea id="app-search-query" aria-describedby="search-hint" className="field w-full" rows={3} required maxLength={TALK_MESSAGE_MAX} value={text}
              onChange={e => setText(e.target.value)}
              placeholder={newSeller ? 'What you sell, and who you want to reach' : example ? 'Try “' + example + '”' : 'Who’s a good fit? Add a role, location or buying signal.'}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  e.currentTarget.form?.requestSubmit()
                }
              }} />
            <div className="search-actions mt-3 flex flex-wrap items-center gap-3">
              {ready && !newSeller && <a className="search-offer" href={SELLS_SETTINGS_HREF} title={offer}>
                <Icon name="sliders" /><span><span className="sr-only">Edit what you sell. </span><span aria-hidden="true">Selling · </span>{offerLabel(offer)}</span>
              </a>}
              {text.length >= 480 && <small aria-live="polite">{TALK_MESSAGE_MAX - text.length} left</small>}
              {voice.state !== 'none' && <button type="button" className="talk-mic" data-listening={voice.state === 'listening' || undefined}
                disabled={busy && voice.state !== 'listening'} title={VOICE_NOTE} onClick={voice.toggle}>
                <span className="sr-only">{voice.state === 'listening' ? VOICE_STOP : VOICE_START}</span>
                <Icon name="mic" />
              </button>}
              {unconfirmed ? <Link prefetch={false} className="btn-primary" href="/app/leads">Check Leads</Link> :
                <button className="btn-primary" disabled={busy || !ready} aria-keyshortcuts="Enter" aria-busy={busy} title={busy ? 'Working on it' : 'Send'}>
                  <span className="sr-only">{busy ? 'Working on it' : 'Send'}</span>
                  <Icon name="arrow" />
                </button>}
              {profile === 'failed' && <p className="text-sm" role="alert">Could not load what you sell. <button type="button" className="underline underline-offset-2" onClick={() => setProfile('loading')}>Try again</button></p>}
            </div>
          </div>
        </div>
      </form>
      {(voice.state === 'listening' || voice.trouble) && <p className="text-sm mt-2" role="status" data-testid="voice-status">{voice.state === 'listening' ? VOICE_LISTENING : voice.trouble}</p>}
      {/* Outside the form: the notice's password step is a form of its own, and a button in here must not send again. */}
      {refused?.notice === 'trial' && <div className="mt-3" data-testid="trial-refusal"><TrialRefusalNotice reason={refused.reason} billing={billing} planInterest={interest} onPlanInterest={setInterest} /></div>}
      {refused?.notice === 'text' && <div className="mt-2" data-testid="search-refused">
        <p role="alert" className="text-sm">{refused.text}</p>
        {refused.action && ('href' in refused.action
          ? <a className="btn-ghost btn-sm mt-2 inline-flex" href={refused.action.href}>{refused.action.label}</a>
          : <button type="button" className="btn-ghost btn-sm mt-2" onClick={() => focusField(refused.action && 'focus' in refused.action ? refused.action.focus : 'query')}>{refused.action.label}</button>)}
        <PlanInterestBox show={offersPlanInterest(refused.text, billing)} state={interest} reason={refused.reason} onChange={setInterest} />
      </div>}
    </section>
  )
}
