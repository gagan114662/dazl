import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { connection } from 'next/server'
import { publicSourceUrl } from '@/lib/outreach/provenance'
import { personBasis } from '@/lib/people/lead-person'
import { readSavedCompany } from '@/lib/scan/saved-company'
import { interactiveScanDb, requireUser } from '@/lib/scan/service'
import { plainResearchText } from '../../leads/plain-research-text'

export default async function CompanyPage({ params }: { params: Promise<{ domain: string }> }) {
  await connection()
  const user = await requireUser()
  if (!user) redirect('/sign-in')
  const { domain } = await params
  const leads = await readSavedCompany(interactiveScanDb(), user.tenantId, domain)
  if (!leads.length) notFound()

  return (
    <section className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
      <Link className="inline-flex min-h-11 items-center underline" href="/app/leads">Back to Leads</Link>
      <h1 className="mt-3 break-words text-3xl font-semibold">{leads[0].company}</h1>
      <CompanyLeadList title="Saved leads" leads={leads.filter(lead => !lead.holdReason)} />
      <CompanyLeadList title="Needs your review" leads={leads.filter(lead => lead.holdState === 'review')} />
      <CompanyLeadList title="Research only" leads={leads.filter(lead => lead.holdState === 'research')} />
    </section>
  )
}

function CompanyLeadList({ title, leads }: { title: string; leads: Awaited<ReturnType<typeof readSavedCompany>> }) {
  if (!leads.length) return null
  return (
    <>
      <h2 className="mb-2 mt-7 text-lg font-semibold">{title}</h2>
      <ul className="card divide-y divide-[var(--line)]">
        {leads.map(lead => {
          const personSource = publicSourceUrl(lead.person?.source ?? null)
          return (
            <li key={lead.id} className="space-y-2 p-4">
              <Link className="break-words font-medium underline" href={'/app/leads?job_id=' + encodeURIComponent(lead.jobId) + '&lead=' + encodeURIComponent(lead.id)}>
                {plainResearchText(lead.signal) ?? 'Open lead'}
              </Link>
              {lead.holdNote && <p className="text-sm text-[var(--ink-2)]">{lead.holdNote}</p>}
              {lead.person && (
                <p className="text-sm">
                  {[lead.person.name, lead.person.title].filter(Boolean).join(' · ')}
                  {' '}<span className="text-[var(--ink-2)]">({personBasis(lead.person)})</span>
                  {personSource && <> · <a className="underline" href={personSource} target="_blank" rel="noopener noreferrer nofollow">Person source</a></>}
                </p>
              )}
              {lead.source && <a className="inline-block text-sm underline" href={lead.source} target="_blank" rel="noopener noreferrer nofollow">Lead source</a>}
            </li>
          )
        })}
      </ul>
    </>
  )
}
