'use client'
import { useEffect, useRef, useState } from 'react'

// The workspace's own files (#2591 row 7, lib/files/store.ts). Settings shows this panel only when DAZL_FILES_ENABLED=1.
interface FileInfo { id: string; name: string; kind: string; size: number; created_at: number }
interface Space { files: FileInfo[]; used_bytes: number; max_bytes: number; max_file_bytes: number }

const ACCEPT = '.csv,.tsv,.xlsx,.docx,.pdf,.txt,.md'
const size = (n: number) => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n === 0 ? '0 KB' : `${Math.max(1, Math.round(n / 1024))} KB`
const day = (s: number) => new Date(s * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

// null when the list could not be read
const readSpace = (): Promise<Space | null> => fetch('/api/files').then(r => r.ok ? r.json() : null)
  .then((j: unknown) => j && Array.isArray((j as Space).files) ? j as Space : null, () => null)

export default function FilesPanel({ canChange }: { canChange: boolean }) {
  const [space, setSpace] = useState<Space | null>(null)
  const [failed, setFailed] = useState(false)
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const picker = useRef<HTMLInputElement>(null)

  const show = (s: Space | null) => { if (s) { setSpace(s); setFailed(false) } else setFailed(true) }
  const load = async () => show(await readSpace())
  useEffect(() => { void readSpace().then(show) }, [])

  async function upload(file: File) {
    setBusy(true); setMsg('')
    const r = await fetch('/api/files', { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) }, body: file }).catch(() => null)
    const j = r ? await r.json().catch(() => ({})) : {}
    if (picker.current) picker.current.value = ''
    // The list is read again before the message, so "Uploaded" never shows beside a list without the file.
    if (r?.ok) await load()
    setBusy(false)
    setMsg(r?.ok ? `Uploaded ${j.file.name}.` : j.error || 'Could not upload that file. Try again.')
  }

  async function remove(f: FileInfo) {
    if (!window.confirm(`Delete ${f.name}? It cannot be brought back.`)) return
    setBusy(true); setMsg('')
    const r = await fetch(`/api/files/${f.id}`, { method: 'DELETE', headers: { 'content-type': 'application/json' } }).catch(() => null)
    if (r?.ok) await load()
    setBusy(false)
    setMsg(r?.ok ? `Deleted ${f.name}.` : 'Could not delete that file. Try again.')
  }

  if (failed) return <div className="card p-6 mb-4"><h2 className="font-semibold mb-1">Files</h2><p className="text-sm" role="alert" data-testid="files-unread">Could not load your files just now. Refresh to try again.</p></div>
  if (!space) return null
  return (
    <div className="card p-6 mb-4" data-testid="files-panel">
      <h2 className="font-semibold mb-1">Files</h2>
      <p className="text-[#555] text-sm mb-3">Spreadsheets and documents you keep in dazl. Only members of this workspace can open them, and dazl does not send or share them.</p>
      {space.files.length === 0
        ? <p className="text-sm text-[#555] mb-3" data-testid="files-empty">No files yet.</p>
        : <ul className="text-sm divide-y divide-[var(--line)] mb-3" data-testid="files-list">
          {space.files.map(f => (
            <li key={f.id} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0">
                <a className="font-medium underline underline-offset-2" href={`/api/files/${f.id}`} download={f.name}>{f.name}</a><br />
                <span className="text-[#555]">{f.kind.toUpperCase()}, {size(f.size)}, added {day(f.created_at)}</span>
              </span>
              {canChange && <button className="underline underline-offset-2 shrink-0 min-h-11" disabled={busy} onClick={() => void remove(f)}>Delete</button>}
            </li>
          ))}
        </ul>}
      <p className="text-sm text-[#555] mb-3" data-testid="files-usage">{size(space.used_bytes)} of {size(space.max_bytes)} used. Each file can be up to {size(space.max_file_bytes)}: CSV, TSV, Excel (.xlsx), Word (.docx), PDF, text or Markdown.</p>
      {canChange && <>
        <input ref={picker} type="file" accept={ACCEPT} className="hidden" aria-hidden="true" tabIndex={-1} data-testid="files-input"
          onChange={e => { const f = e.target.files?.[0]; if (f) void upload(f) }} />
        <button className="btn-primary" disabled={busy} onClick={() => picker.current?.click()}>{busy ? 'Working...' : 'Upload a file'}</button>
      </>}
      {msg && <p role="status" className="text-sm text-[#555] mt-3">{msg}</p>}
    </div>
  )
}
