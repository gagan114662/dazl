'use client'
import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import { panelError } from './panel-error'

type CrmConnection = { configured: boolean; provider: string | null }
// Keep the last status on a transient read failure. An unreadable credential has an explicit repair path.
async function readCrm(): Promise<CrmConnection | 'unreadable' | null> {
  const response = await fetch('/api/crm').catch(() => null)
  const body = await response?.json().catch(() => null)
  if (response?.status === 503 && body?.code === 'crm_credential_unreadable') return 'unreadable'
  return response?.ok && body ? body as CrmConnection : null
}

export default function CrmPanel({ canReconnect }: { canReconnect: boolean }) {
  const router = useRouter()
  const [cfg, setCfg] = useState<CrmConnection | 'unreadable' | null>(null)
  const [provider, setProvider] = useState('hubspot')
  const [secret, setSecret] = useState('')
  const [reconnecting, setReconnecting] = useState(false)
  const [msg, setMsg] = useState('')
  // the connection is read from the server when the panel opens and again after each save or disconnect; the state is
  // set from the answer when it arrives
  useEffect(() => {
    let live = true
    void readCrm().then(j => { if (live && j) setCfg(j) })
    return () => { live = false }
  }, [])
  async function act(body: Record<string, unknown>) {
    const r = await fetch('/api/crm', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const j = await r.json().catch(() => ({}))
    setMsg(r.ok ? (body.action === 'disconnect' ? 'Disconnected.' : 'Saved.') : panelError(j.error, 'Something went wrong'))
    if (r.ok) {
      setReconnecting(false)
      router.refresh()
    }
    setSecret('')
    void readCrm().then(j => { if (j) setCfg(j) })
  }
  if (!cfg) return null
  const unreadable = cfg === 'unreadable'
  return (
    <div className="card p-6 mb-4">
      <h2 className="font-semibold mb-1">CRM</h2>
      <p className="text-[#555] text-sm mb-3">Push leads to your CRM with one click from the Leads page. Your key is stored encrypted and never shown again.</p>
      {unreadable && <p role="status" className="text-sm mb-3">The saved CRM connection could not be read.</p>}
      {unreadable && !canReconnect ? null : cfg !== 'unreadable' && cfg.configured && !reconnecting ? (
        <div className="text-sm space-y-2">
          <div>Connected: <span className="font-medium">{cfg.provider === 'webhook' ? 'Generic webhook' : cfg.provider === 'hubspot' ? 'HubSpot' : 'Pipedrive'}</span></div>
          <div className="flex flex-wrap gap-3">
            {canReconnect && <button type="button" className="btn-ghost min-h-11" onClick={() => {
              if (cfg.provider) setProvider(cfg.provider)
              setMsg('')
              setReconnecting(true)
            }}>Reconnect CRM</button>}
            <button type="button" className="underline underline-offset-2 min-h-11" onClick={() => act({ action: 'disconnect' })}>Disconnect</button>
          </div>
        </div>
      ) : (
        <div className="text-sm space-y-2">
          <div className="flex gap-4">
            <label className="flex items-center gap-2 min-h-11 min-w-11"><input type="radio" name="crm" checked={provider === 'hubspot'} onChange={() => setProvider('hubspot')} /> HubSpot</label>
            <label className="flex items-center gap-2 min-h-11 min-w-11"><input type="radio" name="crm" checked={provider === 'pipedrive'} onChange={() => setProvider('pipedrive')} /> Pipedrive</label>
            <label className="flex items-center gap-2 min-h-11 min-w-11"><input type="radio" name="crm" checked={provider === 'webhook'} onChange={() => setProvider('webhook')} /> Webhook</label>
          </div>
          {provider === 'webhook' ? (
            <input className="field w-full" type="url" placeholder="https://your-endpoint.example/dazl" value={secret} onChange={e => setSecret(e.target.value)} />
          ) : (
            <>
              <input className="field w-full" type="password" placeholder={provider === 'hubspot' ? 'HubSpot access token' : 'Pipedrive API token'} aria-label={provider === 'hubspot' ? 'HubSpot access token' : 'Pipedrive API token'} aria-describedby={provider === 'hubspot' ? 'crm-hubspot-help' : undefined} value={secret} onChange={e => setSecret(e.target.value)} />
              {provider === 'hubspot' && <p id="crm-hubspot-help" className="text-[#555] text-sm mt-2">In HubSpot, create a service key under Settings &gt; Development &gt; Keys &gt; Service Keys (on older accounts, a private app) with these scopes: crm.objects.contacts.read, crm.objects.contacts.write, crm.objects.companies.read, crm.objects.companies.write. Paste its token here.</p>}
            </>
          )}
          <button className="btn-primary" disabled={!secret.trim()} onClick={() => act(provider === 'webhook' ? { action: 'save', provider, url: secret.trim() } : { action: 'save', provider, key: secret.trim() })}>{reconnecting || unreadable ? 'Save connection' : 'Connect'}</button>
          {reconnecting && <button type="button" className="btn-ghost min-h-11" onClick={() => { setSecret(''); setReconnecting(false) }}>Cancel</button>}
        </div>
      )}
      {msg && <p className="text-sm text-[#555] mt-2">{msg}</p>}
    </div>
  )
}
