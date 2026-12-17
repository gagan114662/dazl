type Fact = { kind: string; value: string; source_url?: string | null; source_date?: string | null }
const LABELS: Record<string, string> = {
  domain: 'Website', website: 'Website', email: 'Work email', phone: 'Phone', linkedin: 'LinkedIn',
  tech: 'Technology', tech_change: 'Website change', hiring: 'Hiring', 'hiring-role': 'Hiring',
  funding: 'Funding', employees: 'Team size', address: 'Address',
}
// Kinds shown under their own name, capitalised.
const PLAIN_KINDS = new Set(['industry'])
const plainLabel = (kind: string) => kind.charAt(0).toUpperCase() + kind.slice(1)
function sourceLink(value: string | null | undefined): string | null {
  try { const u = new URL(value ?? ''); return ['https:','http:'].includes(u.protocol) && !u.username && !u.password ? u.href : null } catch { return null }
}
// Presentation only: internal research payloads remain in storage, never in the customer detail panel.
export default function LeadFacts({ facts, requireSource = false }: { facts: Fact[]; requireSource?: boolean }) {
  const visible = facts.flatMap(fact => {
    const label = Object.hasOwn(LABELS, fact.kind) ? LABELS[fact.kind] : PLAIN_KINDS.has(fact.kind) ? plainLabel(fact.kind) : null
    if (typeof fact.value !== 'string') return []
    const value = (fact.kind === 'domain' ? fact.value.split('|')[0] : fact.value).trim()
    if (!label || !value || /^[{[]/.test(value) || /\b[a-z]+_[a-z]+_v\d+\b/i.test(value)) return []
    const source = sourceLink(fact.source_url)
    if (requireSource && !source) return []
    return [{ ...fact, label, value, source }]
  })
  if (!visible.length) return null
  return <dl className="text-xs mt-2 space-y-2" data-testid="lead-facts">{visible.map((fact, i) => <div key={i}>
    <dt className="inline font-medium">{fact.label}: </dt><dd className="inline break-words">{fact.value}{fact.source && <> · <a className="underline" href={fact.source} target="_blank" rel="noopener noreferrer nofollow">source</a></>}</dd>
  </div>)}</dl>
}
