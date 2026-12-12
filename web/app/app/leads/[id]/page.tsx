import { notFound, redirect } from 'next/navigation'
import { connection } from 'next/server'
import { getDb } from '@/lib/db/client'
import { requireUser } from '@/lib/scan/service'

// A lead has its own address: /app/leads/<id> opens the lead beside the list of the search it came from. Only a lead
// of the signed-in account resolves; anything else is not found (no difference between "not yours" and "does not exist").
export default async function Lead({ params }: { params: Promise<{ id: string }> }) {
  await connection()
  const { id } = await params
  if (!/^[0-9a-f]{8,64}$/i.test(id)) notFound()
  const user = await requireUser()
  if (!user) redirect('/sign-in')
  const db = await getDb()
  const row = await db.get<{ job: string }>('SELECT l.scan_job_id AS job FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?', [id, user.tenantId])
  if (!row) notFound()
  redirect(`/app/leads?job_id=${encodeURIComponent(row.job)}&lead=${encodeURIComponent(id)}`)
}
