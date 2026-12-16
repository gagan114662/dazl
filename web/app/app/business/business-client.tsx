'use client'
// #1043: "Your business". Reads the stored business profile, Memory and Competitors (the same records every search and
// draft reads), shows them as sections with where each item came from, and edits them in place: the profile with the
// form below, Memory and Competitors with their own Settings editors. This is where the business profile is edited
// now that Home has no setup steps (GetFoolish/dazl-qa#6); a search is typed on the home page's form.
import { useCallback, useEffect, useState } from 'react'
import { businessSections, profilePayload, type BrainMemory, type BrainProfile, type BrainSection, type Source } from '@/lib/business-brain'
import type { Icp } from '@/lib/scan/icp'
import { siteReadAddress, siteReadFill } from '@/lib/business-site-read'
import { previewSignals } from '@/lib/signal-preview'
import MemoryPanel from '../settings/memory-panel'
import CompetitorsPanel from '../settings/competitors-panel'

type Load = { profile: BrainProfile | null; memory: BrainMemory | null; competitors: string[] | null; failed: string[] }
const getJson = async (u: string) => { const r = await fetch(u); if (!r.ok) throw new Error(String(r.status)); return r.json() }
function SignalPreview({ value }: { value: string }) {
  const [rows, setRows] = useState<ReturnType<typeof previewSignals> | null>(null)
  if (!value.trim()) return null
  return <div className="mb-3 text-sm">
    <button className="btn-ghost btn-sm" type="button" onClick={() => setRows(previewSignals(value))}>Check signal wording</button>
    <div role="status" className="break-words">
      {rows && <>
        <p className="mt-2">These are the conditions Dazl recognized. Check for missing locations, dates and exclusions before saving. This check does not save or run a search.</p>
        <ul className="mt-1 space-y-1">{rows.map(row => <li key={row.line}>
          {row.line > 0 && <strong>Line {row.line} · </strong>}{row.message}
        </li>)}</ul>
      </>}
    </div>
  </div>
}

const lines = (v: string) => v.split('\n').map(x => x.trim()).filter(Boolean)

function SourceTag({ s }: { s: Source }) {
  if (s.kind === 'site') {
    let page = s.url
    try { const u = new URL(s.url); page = u.hostname + (u.pathname === '/' ? '' : u.pathname) } catch { /* shown as stored */ }
    return <a className="text-xs underline text-[#555] break-all" href={s.url} target="_blank" rel="noopener noreferrer" data-testid="source">from your site: {page}</a>
  }
  return <span className="text-xs text-[#555]" data-testid="source">{s.kind === 'profile' ? 'saved in your profile' : s.kind === 'memory' ? 'saved in Memory' : 'saved in Competitors'}</span>
}

function ProfileEditor({ profile, onSaved }: { profile: BrainProfile | null; onSaved: () => void }) {
  const b: Icp = profile?.buyer ?? { summary: '', who: [], industries: [], sizes: [], where: [], signals: [], exclude: [] }
  const [f, setF] = useState({ business_name: profile?.business_name ?? '', sells: profile?.sells ?? '', website: profile?.website ?? '', summary: b.summary, who: b.who.join('\n'), industries: b.industries.join('\n'), sizes: b.sizes.join('\n'), where: b.where.join('\n'), signals: b.signals.join('\n'), exclude: b.exclude.join('\n') })
  const [msg, setMsg] = useState(''); const [busy, setBusy] = useState(false); const [ok, setOk] = useState(false)
  const [reading, setReading] = useState(false); const [readMsg, setReadMsg] = useState(''); const [readOk, setReadOk] = useState(false)
  // Read from my website: fills this form from the site in the Website field. Nothing is saved until Save is pressed.
  async function readSite() {
    setReadMsg(''); setMsg('')
    const address = siteReadAddress(f.website)
    if ('error' in address) { setReadOk(false); setReadMsg(address.error); return }
    setReading(true)
    const r = await fetch('/api/scan/icp-from-url', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: address.url }) }).catch(() => null)
    const j = await r?.json().catch(() => null)
    setReading(false)
    // filled into the form as it is now, so anything typed while the site was being read is kept where the site says nothing
    const status = r?.status ?? 0
    setF(now => siteReadFill(now, status, j).form)
    const done = siteReadFill(f, status, j)
    setReadOk(done.ok); setReadMsg(done.message)
  }
  const input = 'w-full border border-black/15 rounded-lg px-3 py-2 text-sm bg-white'
  async function save() {
    setMsg('')
    const out = profilePayload(profile, { ...f, who: lines(f.who), industries: lines(f.industries), sizes: lines(f.sizes), where: lines(f.where), signals: lines(f.signals), exclude: lines(f.exclude) })
    if ('error' in out) { setOk(false); setMsg(out.error); return }
    setBusy(true)
    const r = await fetch('/api/settings/profile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(out.body) }).catch(() => null)
    setBusy(false)
    const j = await r?.json().catch(() => null)
    if (r?.ok) {
      // R7: the route keeps at most a set number per list; say so when it kept fewer than were typed
      const sent = (out.body.buyer ?? null) as Record<string, unknown> | null, kept = (j?.buyer ?? null) as Record<string, unknown> | null
      const cut = sent && kept ? (['who', 'industries', 'sizes', 'where', 'signals', 'exclude'] as const).filter(k => Array.isArray(sent[k]) && Array.isArray(kept[k]) && (kept[k] as unknown[]).length < (sent[k] as unknown[]).length) : []
      setOk(true); setMsg(cut.length ? `Saved, but only the first entries of ${cut.join(', ')} were kept (dazl keeps a limited number per list).` : 'Saved. Your next searches and drafts use it.'); onSaved()
    } else { setOk(false); setMsg(j?.error ?? 'Could not save. Try again.') }
  }
  const row = (k: keyof typeof f, label: string, multi = false) => (
    <label className="block text-xs text-[#555] mb-2">{label}{multi ? ' (one per line)' : ''}
      {multi ? <textarea className={`${input} mt-1`} rows={2} value={f[k]} onChange={e => setF({ ...f, [k]: e.target.value })} />
        : <input className={`${input} mt-1`} value={f[k]} onChange={e => setF({ ...f, [k]: e.target.value })} />}
    </label>)
  return (
    <div className="mt-3 border-t border-black/10 pt-3" data-testid="profile-editor">
      {row('business_name', 'Company')}{row('website', 'Website (https://...)')}
      <div className="mb-3">
        <button type="button" className="btn-ghost btn-sm" disabled={reading || busy} onClick={() => void readSite()} data-testid="read-site">{reading ? 'Reading your site...' : 'Read from my website'}</button>
        <span className="text-xs text-[#555] ml-2">Fills the fields below from your site. You can change anything before you save.</span>
        {readMsg && <p className="text-sm mt-2" role={readOk ? 'status' : 'alert'} data-testid="read-site-result">{readMsg}</p>}
      </div>
      {row('sells', 'What you sell')}{row('summary', 'Who you sell to')}
      {row('who', 'Buyer roles', true)}{row('industries', 'Industries', true)}{row('sizes', 'Company sizes', true)}{row('where', 'Where', true)}
      {row('signals', 'Buying signals', true)}
      <SignalPreview key={f.signals} value={f.signals} />
      {row('exclude', 'Not a fit', true)}
      <button type="button" className="btn-primary btn-sm" disabled={busy || reading} onClick={() => void save()}>{busy ? 'Saving...' : 'Save'}</button>
      {msg && <p className="text-sm mt-2" role={ok ? 'status' : 'alert'}>{msg}</p>}
    </div>)
}

// One editor open at a time (#1043 council): two profile editors each holding a copy of the profile would let the
// second save undo the first. Closing an editor reloads the page's data; reopening rebuilds the form from it.
function Section({ s, data, onSaved, open, setOpen }: { s: BrainSection; data: Load; onSaved: () => void; open: boolean; setOpen: (v: boolean) => void }) {
  // a section whose own source failed to load never claims "dazl did not find this"
  // every source this section draws on that failed to load: said above what did load, and the section never claims
  // "dazl did not find this" while any of its sources is unread
  const names = { profile: 'your profile', memory: 'Memory', competitors: 'Competitors' } as const
  const failedKey = { profile: 'profile', memory: 'Memory', competitors: 'Competitors' } as const
  const unreadList = s.reads.filter(r => data.failed.includes(failedKey[r])).map(r => names[r])
  const unread = unreadList.length ? unreadList.join(' and ') : null
  // no editor at all while any source this section reads did not load: the Memory and Competitors editors fall back to
  // blank on a failed read, and saving that would wipe what is stored
  const own = { profile: 'profile', memory: 'Memory', competitors: 'Competitors' }[s.edit]
  const editable = !data.failed.includes(own)   // each editor writes only its own source
  return (
    <section className="card p-5 mb-4" aria-labelledby={`h-${s.id}`} data-testid={`section-${s.id}`}>
      <div className="flex items-start justify-between gap-3">
        <h2 id={`h-${s.id}`} className="font-semibold">{s.title}</h2>
        {/* a profile that did not load is never edited from a blank form (saving it would overwrite what is stored) */}
        {!editable ? <span className="text-xs text-[#555] shrink-0" data-testid="edit-unavailable">Refresh to edit</span>
          : <button type="button" className="btn-ghost btn-sm shrink-0" aria-expanded={open} aria-controls={`edit-${s.id}`} aria-label={`${open ? 'Done editing' : 'Edit'} ${s.title}`} onClick={() => { if (open) onSaved(); setOpen(!open) }}>{open ? 'Done' : 'Edit'}</button>}
      </div>
      {unread && <p className="text-sm mt-2" role="alert" data-testid="unread">Could not load {unread}. Refresh to retry; nothing here is known to be empty.</p>}
      {unread ? (s.items.length > 0 && <ul className="mt-2 space-y-2">{s.items.map((it, i) => (
          <li key={i} className="text-sm min-w-0" data-testid="item">{it.label && <span className="text-[#555]">{it.label}: </span>}<span className="break-words">{it.text}</span><div><SourceTag s={it.source} /></div></li>))}</ul>)
        : s.items.length === 0 ? <p className="text-sm text-[#555] mt-2" data-testid="empty">dazl did not find this. {s.edit === 'profile' ? 'Add it with Edit.' : `Add it with Edit (saved in ${s.edit === 'memory' ? 'Memory' : 'Competitors'}).`}</p>
        : <ul className="mt-2 space-y-2">{s.items.map((it, i) => (
          <li key={i} className="text-sm min-w-0" data-testid="item">
            {it.label && <span className="text-[#555]">{it.label}: </span>}<span className="break-words">{it.text}</span>
            <div><SourceTag s={it.source} /></div>
          </li>))}</ul>}
      {open && editable && (s.edit === 'profile' ? <div id={`edit-${s.id}`}><ProfileEditor profile={data.profile} onSaved={onSaved} /></div>
        : <div id={`edit-${s.id}`} className="mt-3 border-t border-black/10 pt-3">{s.edit === 'memory' ? <MemoryPanel /> : <CompetitorsPanel />}</div>)}
    </section>)
}

export default function BusinessClient() {
  const [data, setData] = useState<Load | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const load = useCallback(async () => {
    const failed: string[] = []
    const [p, m, c] = await Promise.all([
      getJson('/api/settings/profile').then(j => { if (!j || typeof j !== 'object' || Array.isArray(j) || !('business_name' in j) || !('buyer' in j)) throw new Error('shape'); return j }).catch(() => { failed.push('profile'); return null }),
      // memory: null = nothing saved yet (a new workspace), not a failure
      getJson('/api/settings/memory').then(j => { if (!j || typeof j !== 'object' || !('memory' in j) || typeof j.memory !== 'object' || Array.isArray(j.memory) || (j.memory !== null && (!Array.isArray(j.memory.exclusions) || !Array.isArray(j.memory.objections)))) throw new Error('shape'); return j.memory }).catch(() => { failed.push('Memory'); return null }),
      getJson('/api/settings/competitors').then(j => { if (!Array.isArray(j?.competitors)) throw new Error('shape'); return j.competitors }).catch(() => { failed.push('Competitors'); return null }),
    ])
    setData({ profile: p, memory: m, competitors: c, failed })
    if (failed.length) setOpenId(null)   // no editor reopens by itself after a failed read
  }, [])
  useEffect(() => { queueMicrotask(() => void load()) }, [load])
  if (!data) return <div className="p-8 max-w-2xl"><p className="text-sm text-[#555]">Loading what dazl knows about your business...</p></div>
  const sections = businessSections(data.profile, data.memory, data.competitors)
  const hasSite = sections.some(x => x.items.some(i => i.source.kind === 'site'))
  return (
    <div className="p-4 sm:p-8 max-w-2xl">
      <h1 className="text-2xl font-semibold mb-1">Your business</h1>
      <p className="text-sm text-[#555] mb-5">What dazl knows about your business. Every search and draft starts from it; change anything that is wrong. {hasSite ? 'Items from your website link to the page they came from.' : 'dazl has not read your website yet, so nothing here links back to a page on it.'}</p>
      {data.failed.length > 0 && <p className="text-sm mb-4" role="alert" data-testid="load-failed">Could not load your {data.failed.join(', ')}. Those sections may be incomplete; refresh to retry.</p>}
      {sections.map(s => <Section key={s.id} s={s} data={data} onSaved={() => void load()} open={openId === s.id} setOpen={v => setOpenId(v ? s.id : null)} />)}
    </div>)
}
