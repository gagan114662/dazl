'use client'
import { useCallback, useEffect, useRef, useState } from 'react'

// The "Push to CRM" control for one lead (#365). One push at a time: the button is disabled while a push is on its way,
// so a double click sends one request. Every outcome keeps a way forward:
//   done         what the CRM confirmed (created, updated, already there). "Push again" goes to that same record by the
//                id dazl stored for it. It may fill empty fields and refresh dazl's evidence on a record it created.
//   failed       nothing was created: the CRM's reason and "Try again"
//   unknown      "Result unknown, check your CRM": the CRM may or may not have the record. "Look it up, then push" asks
//                the server, which looks the record up first and creates it only when it is not there; or the person
//                says what they found ("It is in my CRM" / "It is not there")
//   lost         no answer came back from dazl itself: the push may have gone through. Only a read-only check is
//                offered, never a second push
//   webhook_unknown  check the original endpoint; no native claim exists to resolve and no retry is offered
// `initial` is what the server recorded for this lead's last push (GET /api/crm?leads=), so the result is on the card
// after a reload too. It is applied until the person uses the control.
//   in_progress  another push of this lead is on its way: rechecked a few times (read-only status, nothing is sent),
//                then "Check again"
type LegacyLink = { provider: 'hubspot' | 'pipedrive'; external_id: string }
type View = { kind: 'idle' | 'pushing' | 'done' | 'failed' | 'unknown' | 'lost' | 'webhook_unknown' | 'in_progress' | 'checking'; text?: string; again?: boolean }
  | { kind: 'confirm_link'; link: LegacyLink; text?: string }
export type CrmStanding = { state: string; text: string }
const UNKNOWN = 'Result unknown, check your CRM.'
const unknownText = (t: string) => /check your crm/i.test(t) ? t : `${UNKNOWN} ${t}`.trim()
const LOST = `${UNKNOWN} No answer came back, so the push may have gone through.`
const fromStanding = (s: CrmStanding): View =>
  s.state === 'done' ? { kind: 'done', text: s.text, again: true }
    : s.state === 'unknown' ? { kind: 'unknown', text: unknownText(s.text) }
      : s.state === 'in_progress' ? { kind: 'in_progress', text: s.text }
        : { kind: 'idle', text: s.text || undefined }
const RECHECKS = 5, RECHECK_MS = 3000
const post = async (body: unknown) => {
  const r = await fetch('/api/crm', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
  return { r, j: r ? await r.json().catch(() => ({})) as Record<string, unknown> : {} }
}

export function CrmPush({ leadId, initial }: { leadId: string; initial?: CrmStanding }) {
  const [view, setView] = useState<View>(initial ? fromStanding(initial) : { kind: 'idle' })
  const busy = useRef(false)
  const touched = useRef(false)
  // the recorded result can arrive after the card is drawn; it never replaces what the person has just done
  const seen = useRef(initial ? `${initial.state}:${initial.text}` : '')
  useEffect(() => {
    const now = initial ? `${initial.state}:${initial.text}` : ''
    if (!initial || touched.current || seen.current === now) return
    seen.current = now; setView(fromStanding(initial))
  }, [initial])
  const rechecks = useRef(0)
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])
  const show = useCallback((v: View) => { if (alive.current) setView(v) }, [])

  async function push(confirm_link?: LegacyLink & { account_id: string }) {
    if (busy.current) return
    busy.current = true; touched.current = true; show({ kind: 'pushing' })
    try {
      const { r, j } = await post({ action: 'push', lead_id: leadId, confirm_link })
      // no answer at all is not a failure: the request may have reached dazl and the CRM. Ask where it stands
      // (read-only) instead of offering a second push.
      if (!r) return await standing({ kind: 'lost', text: LOST })
      if (r.ok) return show({ kind: 'done', text: String(j.message || 'Pushed to CRM'), again: typeof j.result === 'string' && j.result !== 'sent' })
      const text = typeof j.error === 'string' ? j.error : 'Push failed'
      if (j.outcome === 'confirm_link' && (j.provider === 'hubspot' || j.provider === 'pipedrive') && typeof j.external_id === 'string') {
        return show({ kind: 'confirm_link', link: { provider: j.provider, external_id: j.external_id } })
      }
      if (j.outcome === 'link_mismatch' && view.kind === 'confirm_link') return show({ ...view, text })
      if (j.outcome === 'unknown') return show(j.resolution === 'webhook_endpoint' ? { kind: 'webhook_unknown', text } : { kind: 'unknown', text: unknownText(text) })
      if (j.outcome === 'in_progress') { rechecks.current = 0; show({ kind: 'in_progress', text }); return }
      // a server error that names no outcome does not say nothing was created
      if (r.status >= 500 && j.outcome !== 'failed') return await standing({ kind: 'lost', text: LOST })
      show({ kind: 'failed', text })
    } finally { busy.current = false }
  }
  // Read-only: where the server says this lead's push stands. `otherwise` is shown when that cannot be read either.
  const standing = useCallback(async (otherwise: View) => {
    const { r, j } = await post({ action: 'status', lead_id: leadId })
    if (!r?.ok) return show(otherwise)
    if (j.tracked === false) return show({ kind: 'webhook_unknown', text: 'No answer came back, so the lead may or may not have reached your webhook.' })
    if (j.state === 'done') return show({ kind: 'done', text: typeof j.text === 'string' && j.text ? j.text : j.external_id ? `In your CRM (record ${String(j.external_id)})` : 'In your CRM', again: true })
    if (j.state === 'unknown') return show({ kind: 'unknown', text: unknownText(typeof j.text === 'string' ? j.text : '') })
    if (j.state === 'none') return show({ kind: 'idle', text: typeof j.text === 'string' && j.text ? j.text : 'The earlier push did not create a record. You can push again.' })
    show({ kind: 'in_progress', text: 'Still being pushed.' })
  }, [leadId, show])
  // Read-only: asks where the push stands; never claims or sends.
  const check = useCallback(async () => {
    if (busy.current) return
    const was = view
    busy.current = true; touched.current = true; show({ kind: 'checking', text: view.text })
    try { await standing(was.kind === 'lost' ? was : { kind: 'in_progress', text: 'Could not check just now.' }) } finally { busy.current = false }
  }, [view, show, standing])
  // a bounded recheck while another push is on its way
  useEffect(() => {
    if (view.kind !== 'in_progress' || rechecks.current >= RECHECKS) return
    const t = setTimeout(() => { rechecks.current += 1; void check() }, RECHECK_MS)
    return () => clearTimeout(t)
  }, [check, view.kind])
  async function resolve(created: boolean) {
    if (busy.current) return
    busy.current = true; touched.current = true
    try {
      const { r, j } = await post({ action: 'resolve', lead_id: leadId, created })
      if (!r?.ok) return show({ kind: 'unknown', text: typeof j.error === 'string' ? j.error : 'Could not record that' })
      show(created ? { kind: 'done', text: 'Recorded: it is in your CRM', again: true } : { kind: 'idle', text: 'Recorded: it is not there. You can push again.' })
    } finally { busy.current = false }
  }

  const btn = 'font-mono text-xs uppercase border border-black px-2 py-1 ml-2 hover:bg-black hover:text-white disabled:opacity-50 disabled:cursor-not-allowed'
  const note = (t?: string) => t ? <span className="text-gray-500 text-xs ml-2" role="status">{t}</span> : null
  switch (view.kind) {
    case 'idle': return <span data-testid="crm-push">{note(view.text)}<button onClick={() => void push()} className={btn}>Push to CRM</button></span>
    case 'pushing': return <span data-testid="crm-push"><button disabled aria-busy="true" className={btn}>Pushing…</button></span>
    case 'done': return <span data-testid="crm-push" data-state="done" className="inline-flex flex-wrap items-center gap-y-1">{note(view.text)}{view.again && <button onClick={() => void push()} className={btn} title="Refreshes dazl’s evidence and fills empty fields on the saved CRM record. It leaves salesperson text and populated contact fields alone.">Push again</button>}</span>
    case 'confirm_link': return <form data-testid="crm-push" data-state="confirm-link" className="mt-2 space-y-2 text-xs" onSubmit={e => {
      e.preventDefault()
      const account_id = String(new FormData(e.currentTarget).get('account_id') ?? '').trim()
      void push({ ...view.link, account_id })
    }}>
      <p>To refresh evidence for record {view.link.external_id}, enter the {view.link.provider === 'hubspot' ? 'HubSpot' : 'Pipedrive'} account ID you used for the first push.</p>
      <label className="inline-flex flex-wrap items-center gap-2">Original CRM account ID <input className="border border-black px-2 py-1" name="account_id" inputMode="numeric" pattern="[0-9]{1,20}" autoComplete="off" required /></label>
      <button type="submit" className={btn}>Confirm and refresh</button>
      {note(view.text)}
    </form>
    case 'failed': return <span data-testid="crm-push">{note(view.text)}<button onClick={() => void push()} className={btn}>Try again</button></span>
    case 'webhook_unknown': return <span data-testid="crm-push">{note(view.text)}<br /><span className="text-gray-500 text-xs ml-2">Check whether the original webhook endpoint received this lead before sending it again. If it redirected, update the webhook URL in Settings to its final address. Dazl cannot confirm delivery for this webhook.</span></span>
    case 'unknown': return <span data-testid="crm-push" data-state="unknown">{note(view.text)}<button onClick={() => void push()} className={btn} title="Dazl looks for this contact in your CRM first, and creates it only if it is not there.">Look it up, then push</button> <button onClick={() => void resolve(true)} className="underline text-xs ml-1">It is in my CRM</button> <button onClick={() => void resolve(false)} className="underline text-xs ml-1">It is not there</button></span>
    case 'lost': return <span data-testid="crm-push" data-state="unknown">{note(view.text)}<button onClick={() => void check()} className={btn}>Check again</button></span>
    case 'in_progress': return <span data-testid="crm-push">{note(view.text)}<button onClick={() => { rechecks.current = RECHECKS; void check() }} className={btn}>Check again</button></span>
    case 'checking': return <span data-testid="crm-push">{note(view.text)}<button disabled aria-busy="true" className={btn}>Checking…</button></span>
  }
}
