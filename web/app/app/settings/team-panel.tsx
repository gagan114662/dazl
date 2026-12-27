'use client'
import { useEffect, useState } from 'react'
import { panelError } from './panel-error'
import { acknowledged, HttpError, record, requestJson } from '../request-state'
import { actionFailure } from '../action-failure'
import { WORKSPACE_SWITCHED_KEY } from '@/lib/search-entry'

type Role = 'owner' | 'admin' | 'operator' | 'viewer'
interface Workspace { tenant_id: string; name: string; kind: string; role: Role }
interface Member { member_id: string; email: string; name: string | null; role: Role }
interface Invite { id: string; email: string; role: Role; expires_at: number }

const ROLES: Role[] = ['viewer', 'operator', 'admin', 'owner']
const ROLE_HELP: Record<Role, string> = { viewer: 'read and export leads', operator: 'run scans and send messages', admin: 'manage keys, connectors and members', owner: 'manage billing and workspace owners' }
const ROLE_LABEL: Record<Role, string> = { viewer: 'Viewer', operator: 'Scan and send', admin: 'Admin', owner: 'Owner' }
const ERRORS: Record<string, string> = { last_owner: 'A workspace needs at least one owner.', only_workspace: 'That is their only workspace, so it cannot be left or removed.', forbidden: 'Your role cannot do that.', already_member: 'Already a member.', too_many_invites: 'Too many pending invitations.', not_found: 'Not found.' }
const rank = (r: Role) => ROLES.indexOf(r)

type WorkspaceInfo = { current: { tenant_id: string; role: Role }; you: { id: string }; workspaces: Workspace[] }
const getJson = (path: string) => fetch(path).then(r => r.ok ? r.json() : null).catch(() => null)
async function fetchTeam(): Promise<{ ws: WorkspaceInfo | null; members: Member[]; invites: Invite[] }> {
  const ws: WorkspaceInfo | null = await getJson('/api/workspace')
  if (!ws) return { ws, members: [], invites: [] }
  const members = (await getJson('/api/workspace/members'))?.members ?? []
  const invites = rank(ws.current.role) >= rank('admin') ? (await getJson('/api/workspace/invitations'))?.invitations ?? [] : []
  return { ws, members, invites }
}

export default function TeamPanel() {
  const [ws, setWs] = useState<WorkspaceInfo | null>(null)
  const [members, setMembers] = useState<Member[]>([])
  const [invites, setInvites] = useState<Invite[]>([])
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<Role>('operator')
  const [link, setLink] = useState('')
  const [msg, setMsg] = useState<{ area: 'invite' | 'switch' | 'team'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  function load() {
    void fetchTeam().then(t => { setWs(t.ws); setMembers(t.members); setInvites(t.invites) })
  }
  useEffect(load, [])

  async function send(path: string, method: string, body: unknown) {
    if (busy) return null
    const area = path === '/api/workspace/switch' ? 'switch' : path === '/api/workspace/invitations' && method === 'POST' ? 'invite' : 'team'
    const outcome = area === 'switch' ? 'the workspace switched' : area === 'invite' ? 'the invitation was created' : 'the team change went through'
    setBusy(true); setMsg(null)
    try {
      return await requestJson(path, (v): v is { ok: true } | { link: string } => area === 'invite'
        ? record(v) && typeof v.link === 'string' && v.link.length > 0 : acknowledged(v),
      { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    } catch (e) {
      const fallback = actionFailure(outcome, e)
      setMsg({ area, text: panelError(e instanceof HttpError && fallback === e.message ? e.message : undefined, fallback, ERRORS) })
      return null
    } finally { setBusy(false) }
  }
  async function switchTo(tenant_id: string) {
    if (await send('/api/workspace/switch', 'POST', { tenant_id })) {
      try { localStorage.setItem(WORKSPACE_SWITCHED_KEY, crypto.randomUUID()) } catch { /* Other tabs can still recheck the session on return. */ }
      window.location.reload()
    }
  }
  async function invite() {
    const j = await send('/api/workspace/invitations', 'POST', { email, role })
    if (j && 'link' in j) { setLink(j.link); setEmail(current => current === email ? '' : current); load() }
  }
  const notice = (area: NonNullable<typeof msg>['area']) => msg?.text && msg.area === area
    ? <p role="alert" className="text-sm text-dazl-alert mt-2">{msg.text}</p> : null

  if (!ws) return null
  const mine = ws.current.role, admin = rank(mine) >= rank('admin'), owner = mine === 'owner'
  const current = ws.workspaces.find(w => w.tenant_id === ws.current.tenant_id)
  const place = current?.kind === 'personal' && current.tenant_id === ws.you.id ? 'your own workspace' : current?.name || 'this workspace'
  return (
    <div className="card p-6 mb-4">
      <h2 className="font-semibold mb-1">Team</h2>
      <p className="text-[#555] text-sm mb-3">In {place} you can {ROLE_HELP[mine]}.</p>
      {ws.workspaces.length > 1 && (
        <div className="text-sm mb-4">
          <label htmlFor="team-workspace" className="block text-xs text-gray-500 mb-1">Workspace</label>
          <select id="team-workspace" className="field" value={ws.current.tenant_id} disabled={busy} onChange={e => void switchTo(e.target.value)}>
            {ws.workspaces.map(w => <option key={w.tenant_id} value={w.tenant_id}>{(w.tenant_id === ws.you.id ? 'Your workspace' : w.name || 'Workspace')} ({ROLE_LABEL[w.role]})</option>)}
          </select>
          {notice('switch')}
        </div>
      )}
      <ul className="text-sm divide-y divide-[var(--line)] mb-3">
        {members.map(m => (
          <li key={m.member_id} className="flex items-center justify-between gap-3 py-2">
            <span className="truncate">{m.email}{m.member_id === ws.you.id ? ' (you)' : ''}</span>
            <span className="flex items-center gap-3 shrink-0">
              {admin && m.member_id !== ws.you.id && (owner || m.role !== 'owner') ? (
                <select className="field" aria-label={`Role for ${m.email}`} value={m.role} disabled={busy} onChange={async e => { if (await send('/api/workspace/members', 'PATCH', { member_id: m.member_id, role: e.target.value })) load() }}>
                  {ROLES.filter(r => owner || r !== 'owner').map(r => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
                </select>
              ) : <span className="text-[#555]">{ROLE_LABEL[m.role]}</span>}
              {admin && m.member_id !== ws.you.id && (owner || m.role !== 'owner') && <button className="underline underline-offset-2 whitespace-nowrap" disabled={busy} onClick={async () => { if (await send('/api/workspace/members', 'DELETE', { member_id: m.member_id })) load() }}>Remove</button>}
            </span>
          </li>
        ))}
      </ul>
      {admin && (
        <div className="text-sm space-y-2">
          <div className="flex flex-wrap gap-2">
            <input className="field flex-1 min-w-[12rem]" type="email" aria-label="Teammate email" placeholder="teammate@company.com" value={email} onChange={e => setEmail(e.target.value)} />
            <select className="field" aria-label="Role for the invite" value={role} onChange={e => setRole(e.target.value as Role)}>{ROLES.filter(r => owner || r !== 'owner').map(r => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select>
            <button className="btn-primary" disabled={busy || !email.trim()} onClick={() => void invite()}>Invite</button>
          </div>
          {notice('invite')}
          {link && <p className="text-[#555]">Send this one-time link to them (it works for 7 days, only for that email, and is shown only now): <code className="break-all select-all">{link}</code></p>}
          {invites.length > 0 && (
            <ul className="divide-y divide-[var(--line)]">
              {invites.map(i => <li key={i.id} className="flex justify-between gap-3 py-2"><span className="truncate">{i.email} ({ROLE_LABEL[i.role]}, pending)</span>{(owner || i.role !== 'owner') && <button className="underline underline-offset-2 whitespace-nowrap" disabled={busy} onClick={async () => { if (await send('/api/workspace/invitations', 'DELETE', { id: i.id })) load() }}>Revoke</button>}</li>)}
            </ul>
          )}
        </div>
      )}
      {!(current?.tenant_id === ws.you.id) && <button className="underline underline-offset-2 text-sm mt-3" disabled={busy} onClick={async () => { if (await send('/api/workspace/leave', 'POST', {})) window.location.reload() }}>Leave this workspace</button>}
      {notice('team')}
    </div>
  )
}
