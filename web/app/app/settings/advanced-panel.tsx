'use client'
import { useEffect, useState } from 'react'
import { panelError } from './panel-error'
import { HttpError, postJson, record } from '../request-state'
import { actionFailure } from '../action-failure'
import { CHANNELS, connectorBadge, type Channel } from '@/lib/channels'
import Caveat from '@/app/app/caveat'
import LinkedinConnect, { type ConnectState } from './linkedin-connect'

interface P { platform: string; allowed: boolean; supported?: boolean; unsupported_reason?: string | null; consent: boolean; connected: boolean; enabled: boolean; last4: string | null; high_risk: boolean }
const GROUP_LABEL = { 0: 'Works without setup', 1: 'Needs your own account session', 2: 'Needs you to sign in' } as const

export default function AdvancedPanel() {
  const [st, setSt] = useState<{ available: boolean; version: string; platforms: P[]; linkedin_connect?: ConnectState | null } | null>(null)
  const [session, setSession] = useState<Record<string, string>>({})
  const [ack, setAck] = useState<Record<string, boolean>>({})
  const [msg, setMsg] = useState<{ platform: string; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)

  async function load() {
    const settings = await fetch('/api/settings/advanced').then(r => r.ok ? r.json() : null).catch(() => null)
    setLoadFailed(!settings)
    if (settings) setSt(settings)
  }
  useEffect(() => { void Promise.resolve().then(load) }, [])
  async function post(body: { action: string; platform: string; [key: string]: unknown }) {
    if (busy) return false
    setBusy(true); setMsg(null)
    try {
      const j = await postJson('/api/settings/advanced', body, (v): v is { ok: boolean } => record(v) && typeof v.ok === 'boolean' && !v.error)
      if (!j.ok) {
        setMsg({ platform: body.platform, text: 'The connector did not change. Reload Settings to see whether it is still set up.' })
        return false
      }
      await load()
      return true
    } catch (e) {
      const fallback = actionFailure('the connector changed', e)
      setMsg({ platform: body.platform, text: panelError(e instanceof HttpError && fallback === e.message ? e.message : undefined, fallback) })
      return false
    } finally { setBusy(false) }
  }
  const retry = <p role="alert" className="text-sm text-dazl-alert">Could not check connectors. <button className="underline" onClick={() => void load()}>Try again</button></p>
  if (!st) return loadFailed ? retry : null
  function PasteForm(c: Channel, p: P) {
    return (
      <form method="post" className="flex flex-col gap-2" autoComplete="off" onSubmit={async e => {
        e.preventDefault()
        const submitted = session[p.platform] ?? ''
        if (await post({ action: 'save', platform: p.platform, session: submitted })) {
          setSession(current => current[p.platform] === submitted ? { ...current, [p.platform]: '' } : current)
        }
      }}>
        <input className="field" type="password" autoComplete="off" placeholder="Paste the sign-in cookie from your spare account" value={session[p.platform] ?? ''} onChange={e => setSession({ ...session, [p.platform]: e.target.value })} />
        <button className="btn-primary w-fit" disabled={busy}>Connect {c.name}</button>
      </form>
    )
  }
  function Row(c: Channel, p: P) {
    return (
      <>
        {p.supported === false ? (
          <p className="text-[#555]">Not available yet - dazl cannot read {c.name}{p.unsupported_reason ? `: ${p.unsupported_reason}` : ''}. Connecting a session is off for it.</p>
        ) : !p.allowed ? (
          <p className="text-[#555]">Not available on dazl yet.</p>
        ) : !p.consent ? (
          <div className="flex flex-col gap-2">
            <label className="flex gap-2 items-start"><input type="checkbox" checked={!!ack[p.platform]} onChange={e => setAck({ ...ack, [p.platform]: e.target.checked })} /><span>I understand this can violate {c.name}&apos;s terms and get my account banned, and I am using a spare account, not my main one.</span></label>
            <button disabled={busy || !ack[p.platform]} onClick={() => post({ action: 'consent', platform: p.platform, accept: true, version: st!.version })} className="btn-primary w-fit disabled:opacity-40">Accept and continue</button>
          </div>
        ) : p.platform === 'linkedin' && (p.connected ? !!st!.linkedin_connect?.connected : true) ? (
          <LinkedinConnect state={st!.linkedin_connect ?? null} onChange={() => void load()} />
        ) : p.connected ? (
          <div className="flex items-center justify-between gap-3">
            <span>Session ending in {p.last4}, {p.enabled ? 'on' : 'off'}</span>
            <span className="flex gap-4">
              <button className="underline underline-offset-2" disabled={busy} onClick={() => post({ action: 'toggle', platform: p.platform, enabled: !p.enabled })}>{p.enabled ? 'Turn off' : 'Turn on'}</button>
              <button className="underline underline-offset-2" onClick={async () => { await fetch(`/api/settings/advanced?platform=${p.platform}`, { method: 'DELETE' }); void load() }}>Remove</button>
              <button className="underline underline-offset-2" disabled={busy} onClick={() => post({ action: 'revoke', platform: p.platform })}>Withdraw consent</button>
            </span>
          </div>
        ) : (
          PasteForm(c, p)
        )}
      </>
    )
  }
  return (
    <div id="connectors" className="card p-6 mb-4 scroll-mt-6">
      <h2 className="font-semibold mb-1">Connectors</h2>
      {loadFailed && retry}
      <Caveat className="text-[#555] text-sm mb-3" summary="dazl reads public web pages for free; optional signed-in sources stay off until you accept the risk notice.">dazl reads public web pages for free. Public sources need no setup or key of your own. Some use third-party services that receive the URLs or search terms. Signed-in sources are optional and stay off until you accept the risk notice and connect your own account.</Caveat>
      <Caveat className="text-[#555] text-sm mb-3" summary="Signed-in sources break most platforms' terms and can get the account you use limited or banned - use a spare account, never your main one.">Signed-in sources use your own logged-in session on a platform to find leads there. This breaks the terms of most of these platforms. They can limit or ban the account you use. Use a spare account you can afford to lose, never your main one. You accept that risk yourself; dazl cannot protect your account.</Caveat>
      <Caveat className="text-[#555] text-sm mb-4" summary="Your session is encrypted and used only for your scans; leads from pages behind a login always go to needs review.">Your session is encrypted, used only for your scans, rate limited, and logged below your scans in the lookup history. Leads from pages behind a login are never verified automatically. They go to needs review. Remove a session at any time.</Caveat>
      {([0, 1, 2] as const).map(t => {
        // LinkedIn has its own card. Only show a group heading when there are rows left here.
        const channels = CHANNELS.filter(c => c.tier === t && c.id !== 'linkedin')
        if (!channels.length) return null
        return (
          <div key={t} className="mt-5">
            <div className="text-xs font-mono uppercase tracking-wider text-[#555] mb-1">{GROUP_LABEL[t]}</div>
            {channels.map(c => {
              const p = c.platform ? st.platforms.find(x => x.platform === c.platform) : undefined
              return (
                <div key={c.id} className="border-t border-[#ddd] pt-3 mt-3 text-sm">
                  <div className="flex items-center justify-between gap-3 mb-1">
                    <span className="font-medium">{c.name}</span>
                    <span className="badge">{connectorBadge(c, p)}</span>
                  </div>
                  <p className="text-[#555] mb-2">{c.note}</p>
                  {p && Row(c, p)}
                  {msg?.text && msg.platform === p?.platform && <p role="alert" className="text-dazl-alert mt-2">{msg.text}</p>}
                </div>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
