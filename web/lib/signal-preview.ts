import { compileTargeting, describePlan, planConditions, type PlanNode } from './scan/targeting.ts'

// Remove only the generated prefix. Keep identifiers that the customer typed and the parser's time limits.
function wording(node: PlanNode, labels: ReadonlyMap<string, string>): string {
  if (node.op === 'cond') {
    const c = node.cond
    if (c.clock_conflict) return `${c.text} (unclear timing, specify which event starts the time limit)`
    const anchor = c.relative_to && labels.get(c.relative_to)
    if (c.relative_to && !anchor) return `${c.text} (unclear timing, name the earlier event)`
    const cond = anchor ? { ...c, relative_to: `“${anchor}”` } : c
    return describePlan({ op: 'cond', cond }).slice(c.id.length + 1)
  }
  if (node.op === 'not') return `NOT ${wording(node.of, labels)}`
  return `(${node.of.map(child => wording(child, labels)).join(node.op === 'and' ? ' AND ' : ' OR ')})`
}

// A local reading aid only. Never substitute its output for the user's profile or start a search.
export function previewSignals(value: string) {
  const lines = value.split(/\r?\n/).map((text, index) => ({ text: text.trim(), line: index + 1 })).filter(row => row.text)
  if (lines.length > 20) return [{ line: 0, message: 'Check up to 20 signals at a time. No lines were checked.' }]
  return lines.map(({ text, line }) => {
    if (text.length > 200) return { line, message: 'Too long to check. Try a shorter sentence.' }
    const plan = compileTargeting(text)
    if (!plan.root) return { line, message: 'No clear search condition found. Try a short English phrase with one specific event. Keep any exclusions.' }
    const labels = new Map(planConditions(plan.root).map(({ cond }) => [cond.id, cond.text] as const))
    const reading = wording(plan.root, labels)
    const caution = plan.ambiguities.length || plan.unproven.length ? ' This may be incomplete. Rephrase and check again.' : ''
    return { line, message: reading + caution }
  })
}
