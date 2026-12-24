'use client'
import { useEffect, useState } from 'react'

// #2591 row 6: the LinkedIn draft for a lead whose named buyer's own profile the search found (lib/outreach/linkedin-draft.ts).
// The customer edits, copies and sends the words from their own LinkedIn account; dazl sends, posts and connects nothing.
type Draft = { name: string; profile: string; note: string; message: string; note_max: number }

function CopyBox({ label, value, onChange, max }: { label: string; value: string; onChange: (v: string) => void; max?: number }) {
  const [status, setStatus] = useState('')
  async function copy() {
    try { await navigator.clipboard.writeText(value); setStatus('Copied. Nothing was sent.') }
    catch { setStatus('Select the text and copy it yourself. Nothing was sent.') }
  }
  const over = max !== undefined && value.length > max
  // Tall enough to show the whole draft before anyone copies it: each line, wrapped at about 70 characters (the card's width at
  // this text size), plus one spare row.
  const rows = Math.min(20, Math.max(3, value.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 70)), 1)))
  return <div className="space-y-1">
    <label className="block font-semibold">{label}
      <textarea className="mt-1 w-full border border-[var(--line)] rounded p-2 text-xs font-normal text-[#111] bg-white" rows={rows} value={value} onChange={e => onChange(e.target.value)} />
    </label>
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className="btn-ghost btn-sm" onClick={() => void copy()}>Copy</button>
      {max !== undefined && <span className={over ? 'text-[#111] font-medium' : 'text-[var(--ink-3)]'}>{value.length} of {max} characters{over ? ': LinkedIn cuts a longer note' : ''}</span>}
      <span className="text-[var(--ink-2)]" role="status">{status}</span>
    </div>
  </div>
}

export function LinkedinDraft({ leadId, onClose }: { leadId: string; onClose: () => void }) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [message, setMessage] = useState('')
  useEffect(() => {
    const ctl = new AbortController()
    void fetch(`/api/leads/${leadId}/linkedin-draft`, { signal: AbortSignal.any([ctl.signal, AbortSignal.timeout(20000)]) })
      .then(async r => {
        const j = await r.json().catch(() => null) as (Draft & { error?: string }) | null
        if (!r.ok || !j || typeof j.note !== 'string' || typeof j.message !== 'string') { setError(j?.error || 'Could not write the LinkedIn draft. Try again in a moment.'); return }
        setDraft(j); setNote(j.note); setMessage(j.message)
      })
      .catch(() => { if (!ctl.signal.aborted) setError('Could not write the LinkedIn draft. Try again in a moment.') })
    return () => ctl.abort()
  }, [leadId])
  return <section className="mt-2 border-l-2 border-black pl-3 text-xs space-y-3" aria-label="LinkedIn draft" data-testid="linkedin-draft">
    <div className="flex items-start justify-between gap-2">
      <p className="font-semibold">{draft ? `LinkedIn draft for ${draft.name}` : 'LinkedIn draft'}</p>
      <button type="button" className="underline" onClick={onClose}>Close</button>
    </div>
    {!draft && !error && <p role="status">Writing…</p>}
    {error && <p role="status">{error}</p>}
    {draft && <>
      <CopyBox label="Connection note" value={note} onChange={setNote} max={draft.note_max} />
      <CopyBox label="Message, once they accept" value={message} onChange={setMessage} />
      <p className="text-[var(--ink-2)]">Check every line before you send it. dazl sends nothing on LinkedIn: open {draft.name}&apos;s profile and send it yourself.</p>
      <a className="btn-primary btn-sm inline-flex" href={draft.profile} target="_blank" rel="noopener noreferrer nofollow">Open {draft.name}&apos;s profile</a>
    </>}
  </section>
}
