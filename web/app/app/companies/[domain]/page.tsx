import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { connection } from 'next/server'
import { getDb } from '@/lib/db/client'
import { publicSourceUrl } from '@/lib/outreach/provenance'
import { personBasis } from '@/lib/people/lead-person'
import { readCompanyDeal } from '@/lib/scan/company-deal'
import { listUpcomingRenewals, readCompanyRenewal } from '@/lib/scan/company-renewal'
import { readSavedCompany } from '@/lib/scan/saved-company'
import { interactiveScanDb, requireUser } from '@/lib/scan/service'
import { readCompanyInquiries } from '@/lib/signals/first-party'
import { fpTypeLabel } from '@/lib/signals/first-party-labels'
import { can } from '@/lib/workspaces'
import { plainResearchText } from '../../leads/plain-research-text'
import { DealForm } from './deal-form'
import { RenewalForm } from './renewal-form'

export default async function CompanyPage({ params }: { params: Promise<{ domain: string }> }) {
  await connection()
  const user = await requireUser()
  if (!user) redirect('/sign-in')
  const { domain } = await params
  const scanDb = interactiveScanDb()
  const workspaceDb = await getDb()
  const { tenantId } = user
  const [saved, renewalDate] = await Promise.all([
    readSavedCompany(scanDb, tenantId, domain),
    readCompanyRenewal(workspaceDb, tenantId, domain),
  ])
  if (!saved.length && !renewalDate) notFound()
  const [deal, upcoming, { company, inquiries, leads }] = await Promise.all([
    saved.length ? readCompanyDeal(scanDb, tenantId, domain) : null,
    listUpcomingRenewals(workspaceDb, tenantId),
    readCompanyInquiries(workspaceDb, tenantId, domain, saved),
  ])

  return (
    <section className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
      <Link className="inline-flex min-h-11 items-center underline" href="/app/leads">Back to Leads</Link>
      <h1 className="mt-3 break-words text-3xl font-semibold">{company ?? leads[0]?.company ?? domain}</h1>
      {!!inquiries.length && (
        <section aria-labelledby="incoming-inquiries">
          <h2 id="incoming-inquiries" className="mb-2 mt-7 text-lg font-semibold">Incoming inquiries</h2>
          <p className="mb-2 text-sm text-[var(--ink-2)]">Submitted with consent. Buying need and outreach consent are not verified.</p>
          <ul className="card divide-y divide-[var(--line)]">
            {inquiries.map(inquiry => {
              const source = publicSourceUrl(inquiry.source_url)
              return <li key={inquiry.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-4 py-3 text-sm">
                {inquiry.lead ? <Link className="font-medium underline" href={leadHref(inquiry.lead)}>{fpTypeLabel(inquiry.value)}</Link>
                  : <span className="font-medium">{fpTypeLabel(inquiry.value)}</span>}
                <time dateTime={inquiry.source_date}>{inquiry.source_date}</time>
                {source && <a className="underline" href={source} target="_blank" rel="noopener noreferrer nofollow">Source page</a>}
              </li>
            })}
          </ul>
        </section>
      )}
      {!!leads.length && (<>
        <CompanyLeadList title="Saved leads" leads={leads.filter(lead => !lead.holdReason)} />
        <CompanyLeadList title="Needs your review" leads={leads.filter(lead => lead.holdState === 'review')} />
        <CompanyLeadList title="Research only" leads={leads.filter(lead => lead.holdState === 'research')} />
        <h2 className="mb-2 mt-7 text-lg font-semibold">Deal</h2>
        <div className="card space-y-4 p-4">
          {can(user.role, 'operate') ? <DealForm key={`${tenantId}:${domain}`} deal={deal} domain={domain} tenantId={tenantId} /> : deal ? (
            <dl className="grid gap-2 text-sm sm:grid-cols-3">
              <div><dt>Amount</dt><dd className="font-medium">{deal.amount} {deal.currency}</dd></div>
              <div><dt>Stage</dt><dd className="break-words font-medium">{deal.stage}</dd></div>
              <div><dt>Expected close date</dt><dd className="font-medium"><time dateTime={deal.expectedClose}>{deal.expectedClose}</time></dd></div>
            </dl>
          ) : <p className="text-sm">No deal recorded.</p>}
          {!!deal?.history.length && (
            <div className="border-t border-[var(--line)] pt-3">
              <h3 className="mb-1 text-sm font-semibold">Stage history (UTC)</h3>
              <ol className="list-inside list-decimal space-y-1 text-sm">
                {deal.history.map(({ stage, at }, index) => (
                  <li className="break-words" key={index}>{stage} · <time dateTime={at}>{at.slice(0, 10)}</time></li>
                ))}
              </ol>
            </div>
          )}
        </div>
      </>)}
      <h2 className="mb-2 mt-7 text-lg font-semibold">Customer renewal</h2>
      <div className="card p-4">
        {can(user.role, 'operate') ? (
          <RenewalForm key={`${tenantId}:${domain}`} domain={domain} tenantId={tenantId} renewalDate={renewalDate} />
        ) : renewalDate ? (
          <p className="text-sm">Renewal date: <time dateTime={renewalDate}>{renewalDate}</time></p>
        ) : <p className="text-sm">No renewal recorded.</p>}
      </div>
      <section aria-labelledby="upcoming-renewals">
        <h2 id="upcoming-renewals" className="mb-2 mt-7 text-lg font-semibold">Workspace renewals due in the next 90 days</h2>
        {upcoming.length ? (
          <ul className="card divide-y divide-[var(--line)]">
            {upcoming.map(({ company_domain, renewal_date }) => (
              <li key={company_domain} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2 text-sm">
                <Link className="inline-flex min-h-11 items-center break-all underline" href={'/app/companies/' + encodeURIComponent(company_domain)}>{company_domain}</Link>
                <time dateTime={renewal_date}>{renewal_date}</time>
              </li>
            ))}
          </ul>
        ) : <p className="card p-4 text-sm">No renewals due in the next 90 days.</p>}
      </section>
    </section>
  )
}

function leadHref({ id, jobId }: { id: string; jobId: string }) {
  return '/app/leads?job_id=' + encodeURIComponent(jobId) + '&lead=' + encodeURIComponent(id)
}

function CompanyLeadList({ title, leads }: { title: string; leads: readonly Awaited<ReturnType<typeof readSavedCompany>>[number][] }) {
  if (!leads.length) return null
  return (
    <>
      <h2 className="mb-2 mt-7 text-lg font-semibold">{title}</h2>
      <ul className="card divide-y divide-[var(--line)]">
        {leads.map(lead => {
          const personSource = publicSourceUrl(lead.person?.source ?? null)
          return (
            <li key={lead.id} className="space-y-2 p-4">
              <Link className="break-words font-medium underline" href={leadHref(lead)}>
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
