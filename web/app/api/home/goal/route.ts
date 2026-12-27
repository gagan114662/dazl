import { type NextRequest, NextResponse } from 'next/server'
import { getDb } from '@/lib/db/client'
import { readWorkspaceGoal, writeWorkspaceGoal, type WorkspaceGoal } from '@/lib/db/workspace-goal'
import { sameOriginJson } from '@/lib/same-origin'
import { requireUser } from '@/lib/scan/service'
import { denied } from '@/lib/workspace-access'
import { can } from '@/lib/workspaces'

export async function GET() {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Sign in again to see your workspace goal.' }, { status: 401 })
  const goal = await readWorkspaceGoal(await getDb(), user.tenantId)
  return NextResponse.json({ goal, tenantId: user.tenantId, canEdit: can(user.role, 'operate') }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Sign in again to change your workspace goal.' }, { status: 401 })
  const no = denied(user, 'operate')
  if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad origin' }, { status: 403 })
  const body: { tenantId?: unknown; goal?: unknown } | null = await req.json().catch(() => null)
  if (typeof body?.tenantId !== 'string') return NextResponse.json({ error: 'Reload Home before changing the goal.' }, { status: 400 })
  if (body.tenantId !== user.tenantId) {
    return NextResponse.json({ error: 'Your active workspace changed. Reload Home before changing the goal.' }, { status: 409 })
  }
  let goal: WorkspaceGoal | null = null
  if (body.goal !== null) {
    const fields = body.goal as Partial<WorkspaceGoal> | undefined
    const description = typeof fields?.description === 'string' ? fields.description.trim() : ''
    const target = fields?.target
    const dueDate = fields?.dueDate
    if (!description || description.length > 240) {
      return NextResponse.json({ error: 'Enter a description of 1 to 240 characters.' }, { status: 400 })
    }
    if (typeof target !== 'number' || !Number.isFinite(target)) {
      return NextResponse.json({ error: 'Enter a valid target number.' }, { status: 400 })
    }
    if (typeof dueDate !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
      return NextResponse.json({ error: 'Enter a valid date.' }, { status: 400 })
    }
    const day = new Date(`${dueDate}T00:00:00Z`)
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== dueDate) {
      return NextResponse.json({ error: 'Enter a valid date.' }, { status: 400 })
    }
    goal = { description, target, dueDate }
  }
  if (!await writeWorkspaceGoal(await getDb(), user.tenantId, goal)) {
    return NextResponse.json({ error: 'This workspace is no longer available.' }, { status: 404 })
  }
  return NextResponse.json({ goal }, { headers: { 'Cache-Control': 'no-store' } })
}
