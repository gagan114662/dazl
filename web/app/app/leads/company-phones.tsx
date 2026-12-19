import { displayedCompanyPhones } from '@/lib/scan/displayed-company-phones'

export function CompanyPhones({ lead }: { lead: Parameters<typeof displayedCompanyPhones>[0] }) {
  const phones = displayedCompanyPhones(lead)
  if (!phones.length) return null
  return <div className="mt-2 text-xs text-[var(--ink-2)]">
    {phones.map(({ number, source, day }) => <div key={number} data-testid="company-phone" className="flex flex-wrap items-center gap-x-2">
      <span>Company main line <bdi className="font-medium text-[var(--ink)]">{number}</bdi></span>
      <a className="inline-flex items-center min-h-11 underline underline-offset-2" href={source}
        target="_blank" rel="noopener noreferrer nofollow">Source</a>
      <span>Seen <time dateTime={day}>{day}</time></span>
    </div>)}
    <p>Before calling or texting a U.S. or Canadian number, check consent and do-not-call rules.</p>
  </div>
}
