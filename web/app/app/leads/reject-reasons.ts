// Presets record structured account, person or event feedback that Undo resets; free text alone teaches nothing.
// Person and event feedback need a named person or dated event, respectively.
export const REJECT_PRESETS: { label: string; code: string; needs?: 'person' | 'date' }[] = [
  { label: 'Wrong industry', code: 'wrong_industry' }, { label: 'Wrong location', code: 'wrong_location' },
  { label: 'Wrong person', code: 'wrong_person', needs: 'person' }, { label: 'Wrong timing', code: 'wrong_timing', needs: 'date' },
  { label: 'Competitor', code: 'competitor' }, { label: 'Already a customer', code: 'existing_relationship' }, { label: 'Not useful', code: 'not_useful' },
]
export const presetsFor = (l: { name?: string | null; contact?: string | null; event_date?: string | null }) =>
  REJECT_PRESETS.filter(p => p.needs === 'person' ? !!(l.name?.trim() || l.contact) : p.needs === 'date' ? /^\d{4}-\d{2}-\d{2}$/.test(l.event_date ?? '') : true)
export const rejectReason = (why: string) => { const t = why.replace(/\s+/g, ' ').trim().slice(0, 120); return t ? `Rejected: ${t}` : 'Rejected' }
export const feedbackCode = (why: string) => REJECT_PRESETS.find(p => p.label === why.trim())?.code
