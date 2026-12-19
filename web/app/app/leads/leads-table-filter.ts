// Only the table's display projection is searchable. In particular, never look
// through raw enrichment facts, which can contain refused or suppressed contacts.
type Prospect = {
  c: { company: string }
  person: { name: string; title: string } | null
  contact?: { email: string | null; lines: readonly { number: string }[] }
}

export type ListFilters = { query: string; channel: 'all' | 'contact' | 'email' | 'phone' }
export const allProspects: ListFilters = { query: '', channel: 'all' }

// #1601: each pill is named for what filterProspects counts under its key. A lead reached only on LinkedIn is ready
// to contact without a published email or a company phone, so it is in All and in neither of the others.
export const contactFilters = [['all', 'All'], ['contact', 'Email or phone'], ['email', 'Email'], ['phone', 'Phone']] as const satisfies readonly (readonly [ListFilters['channel'], string])[]

function fold(text: string) {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim().replace(/\s+/g, ' ')
}

export function filterProspects<T extends Prospect>(ordered: readonly T[], { query, channel }: ListFilters) {
  const text = fold(query)
  const digits = /^[+().\d\s-]+$/.test(text) ? text.replace(/\D/g, '') : ''
  // Count leads matching the search before applying the channel. A lead with
  // both an email and two phones is still one lead in the Email or phone pill.
  const counts = { all: 0, contact: 0, email: 0, phone: 0 }
  const rows = ordered.filter(({ c, person, contact }) => {
    if (text && !fold(c.company).includes(text) &&
        !(person && (fold(person.name).includes(text) || fold(person.title).includes(text))) &&
        !(contact?.email && fold(contact.email).includes(text)) &&
        !(digits && contact?.lines.some(line => line.number.replace(/\D/g, '').includes(digits)))) return false

    const email = !!contact?.email
    const phone = !!contact?.lines.length
    counts.all++
    if (email || phone) counts.contact++
    if (email) counts.email++
    if (phone) counts.phone++
    return channel === 'all' || (channel === 'contact' ? email || phone : channel === 'email' ? email : phone)
  })
  return { counts, rows }
}
