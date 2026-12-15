import { compileTargeting, describePlan } from './scan/targeting.ts'

// A local reading aid only. Never substitute its output for the user's profile or start a search.
export function previewSignals(value: string) {
  const lines = value.split(/\r?\n/).map((text, index) => ({ text: text.trim(), line: index + 1 })).filter(row => row.text)
  if (lines.length > 20) return [{ line: 0, message: 'Check up to 20 signals at a time. No lines were checked.' }]
  return lines.map(({ text, line }) => {
    if (text.length > 200) return { line, message: 'Too long to check. Try a shorter sentence.' }
    const plan = compileTargeting(text)
    if (!plan.root) return { line, message: 'No clear search condition found. Try a short English phrase with one specific event. Keep any exclusions.' }
    const reading = describePlan(plan.root)
    const caution = plan.ambiguities.length || plan.unproven.length ? ' This may be incomplete. Rephrase and check again.' : ''
    return { line, message: reading + caution }
  })
}
