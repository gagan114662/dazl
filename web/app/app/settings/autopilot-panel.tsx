'use client'
import { useEffect, useState } from 'react'
import { AUTOPILOT_BETA_TEXT } from '@/lib/beta'
import { acknowledged, postJson } from '../request-state'
import { actionFailure } from '../action-failure'

interface St { enabled: boolean; paused: boolean; pause_reason: string | null; consent_current: boolean; daily_cap: number }
interface Info { available: boolean; unavailable_text?: string; state: St; consent: { version: string; text: string[] }; warmup: number; max_daily: number; audit: { action: string; detail: string | null; created_at: number }[] }
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isStringOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string'
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
function isInfo(v: unknown): v is Info {
  if (!isObject(v) || typeof v.available !== 'boolean' || (v.unavailable_text !== undefined && typeof v.unavailable_text !== 'string')
    || !isObject(v.state) || !isObject(v.consent) || !Array.isArray(v.audit)) return false
  const s = v.state, c = v.consent
  return typeof s.enabled === 'boolean' && typeof s.paused === 'boolean' && isStringOrNull(s.pause_reason)
    && typeof s.consent_current === 'boolean' && isNumber(s.daily_cap) && typeof c.version === 'string'
    && Array.isArray(c.text) && c.text.every(t => typeof t === 'string') && isNumber(v.warmup) && isNumber(v.max_daily)
    && v.audit.every(a => isObject(a) && typeof a.action === 'string' && isStringOrNull(a.detail) && isNumber(a.created_at))
}

const KEYS = ['business_published', 'relevant_to_role', 'responsible_sender']
const LABELS = ['The addresses I target are published by the business for business use.', 'My emails are relevant to the recipient\'s role.', 'I am the sender and responsible for these emails.']

async function fetchAutopilot(): Promise<Info | null> {
  const next: unknown = await fetch('/api/outreach/autopilot').then(r => r.ok ? r.json() : null).catch(() => null)
  return isInfo(next) ? next : null
}

export default function AutopilotPanel() {
  const [i, setI] = useState<Info | null>(null)
  const [ack, setAck] = useState<boolean[]>([false, false, false])
  const [cap, setCap] = useState(20)
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { void fetchAutopilot().then(next => { if (next) setI(next) }) }, [])
  async function act(body: object) {
    if (busy) return
    setBusy(true); setMsg('')
    try {
      await postJson('/api/outreach/autopilot', body, acknowledged)
      const next = await fetchAutopilot()
      if (next) setI(next)
      else setMsg('The autopilot setting changed, but the panel could not refresh. Reload Settings to see it.')
    } catch (e) {
      setMsg(actionFailure('the autopilot setting changed', e))
    } finally { setBusy(false) }
  }
  if (!i) return null
  const s = i.state
  // #1620: not available and nothing stored: no Autopilot card at all, so Settings does not advertise a feature that is off.
  if (!i.available && !s.enabled) return null
  // Not available (the beta): nothing to turn on, resume or set. An account that had it on is not running; it can clear its stored setting.
  if (!i.available) return (
    <div className="card p-6 mb-4" data-testid="autopilot-unavailable">
      <h2 className="font-semibold mb-1">Autopilot (email)</h2>
      <p className="text-[#555] text-sm">{i.unavailable_text ?? AUTOPILOT_BETA_TEXT}</p>
      {s.enabled && <p className="text-sm text-[#555] mt-2">Your earlier autopilot setting is not running: nothing is sent without your click. <button className="underline underline-offset-2" disabled={busy} onClick={() => act({ action: 'disable' })}>Clear that setting</button></p>}
      {msg && <p role="status" className="text-sm text-[#555] mt-2">{msg}</p>}
    </div>
  )
  return (
    <div className="card p-6 mb-4">
      <h2 className="font-semibold mb-1">Autopilot (email)</h2>
      <p className="text-[#555] text-sm mb-3">dazl emails leads that passed its checks for you from your own Gmail, within daily limits. Off by default. Your first {i.warmup} sends still need your approval. Calls and social messages are not part of this.</p>
      {s.enabled ? (
        <div className="text-sm space-y-3">
          <div>{s.paused ? `Paused${s.pause_reason ? ` (${s.pause_reason.replace(/_/g, ' ')})` : ''}` : 'On'}. Up to {s.daily_cap} emails a day, one per company per week.</div>
          <div className="flex gap-4">
            {s.paused ? <button className="underline underline-offset-2" disabled={busy} onClick={() => act({ action: 'resume' })}>Resume</button> : <button className="btn-primary" disabled={busy} onClick={() => act({ action: 'pause' })}>Pause now</button>}
            <button className="underline underline-offset-2" disabled={busy} onClick={() => act({ action: 'disable' })}>Turn off</button>
          </div>
          <p className="text-xs text-[#555]">A first email confirmed sent can start an automatic 3-step follow-up sequence, but only after you accept that policy. You can review, accept or turn it off any time under Cold sequences on the <a className="underline underline-offset-2" href="/app/outreach">Outreach page</a>.</p>
        </div>
      ) : (
        <div className="text-sm space-y-2">
          <ul className="list-disc pl-5 text-[#555]">{i.consent.text.map((t, k) => <li key={k}>{t}</li>)}</ul>
          {KEYS.map((k, n) => <label key={k} className="flex gap-2 items-start"><input type="checkbox" checked={ack[n]} onChange={e => setAck(ack.map((v, m) => (m === n ? e.target.checked : v)))} /><span>{LABELS[n]}</span></label>)}
          <label className="flex gap-2 items-center">Daily limit <input className="field w-20" type="number" min={1} max={i.max_daily} value={cap} onChange={e => setCap(Number(e.target.value))} /></label>
          <button disabled={busy || !ack.every(Boolean)} onClick={() => act({ action: 'enable', version: i.consent.version, attestations: KEYS, daily_cap: cap })} className="btn-primary disabled:opacity-40">Turn on autopilot</button>
        </div>
      )}
      {msg && <p role="status" className="text-sm text-[#555] mt-2">{msg}</p>}
      {i.audit.length > 0 && <details className="mt-3 text-sm"><summary className="cursor-pointer text-[#555]">Activity ({i.audit.length})</summary><ul className="mt-2 text-xs text-[#555] space-y-1">{i.audit.map((a, n) => <li key={n}>{new Date(a.created_at * 1000).toLocaleString()}: {a.action.replace(/_/g, ' ')}{a.detail ? ` (${a.detail})` : ''}</li>)}</ul></details>}
    </div>
  )
}
