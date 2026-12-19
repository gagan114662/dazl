import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileTargeting, evaluatePlan, planConditions } from '../lib/scan/targeting.ts'
import { requestedHiringRoles } from '../lib/scan/hiring-role-match.ts'
import { salesHiringRequired } from '../lib/scan/sales-hiring-required.ts'
import { firstSearchBrief, welcomeQuery } from '../lib/welcome.ts'

const read = {
  sells: 'Training', source: '', summary: 'Independent firms', who: ['Independent firms'],
  where: [], industries: [], sizes: [], signals: ['Hiring nurses'], exclude: ['firms hiring SDRs', 'firms hiring AEs'],
}

test('#2240 a reviewed exclusion never requests a posting or counts as positive evidence', () => {
  const brief = firstSearchBrief(read, welcomeQuery(read)!)!
  const plan = compileTargeting(brief, JSON.stringify(read))
  assert.deepEqual(planConditions(plan.root).map(({cond, negated}) => [cond.role, negated]), [
    ['nurses', false], ['SDRs', true], ['AEs', true],
  ])
  assert.deepEqual(requestedHiringRoles(brief, JSON.stringify(read)).map(r => r.term), ['nurses'])
  assert.equal(salesHiringRequired(brief, JSON.stringify(read)), false)
  assert.ok(plan.explicit)
  const yes = { truth: 'pass' as const, reason: 'verified posting' }
  assert.equal(evaluatePlan(plan, { C1: yes, C2: yes, C3: yes }).truth, 'fail')
  assert.equal(evaluatePlan(plan, { C1: yes }).truth, 'unknown', 'absence of a posting does not prove an exclusion')
})

test('#2257 clear local hiring signals and negations follow the same plan as English', () => {
  for (const [positive, negative] of [
    ['hiring SDRs', 'not hiring SDRs'],
    ['Wir stellen SDRs ein', 'Wir stellen keine SDRs ein'],
    ['Nous recrutons des SDR', 'Nous ne recrutons pas de SDR'],
    ['Buscamos SDRs', 'No contratamos SDRs'],
  ]) {
    for (const [phrase, expected] of [[positive, false], [negative, true]] as const) {
      const draft = { ...read, signals: [phrase], exclude: [] }
      const brief = firstSearchBrief(draft, welcomeQuery(draft)!)!
      assert.ok(brief.endsWith(phrase), 'preserve what was reviewed')
      for (const input of [brief, firstSearchBrief(draft, phrase)!]) {
        const plan = compileTargeting(input, JSON.stringify(draft))
        const conditions = planConditions(plan.root)
        assert.equal(conditions.length, 1, input)
        assert.equal(conditions[0].cond.kind, 'hiring')
        assert.equal(conditions[0].negated, expected)
        assert.equal(conditions[0].cond.within_days, 90)
        assert.equal(plan.unproven.length, 0)
        assert.equal(evaluatePlan(plan, {}).truth, 'unknown')
        if (expected) {
          assert.deepEqual(requestedHiringRoles(input, JSON.stringify(draft)), [])
          assert.equal(salesHiringRequired(input, JSON.stringify(draft)), false)
          assert.equal(evaluatePlan(plan, { C1: { truth: 'pass', reason: 'active vacancy' } }).truth, 'fail')
        } else {
          assert.equal(requestedHiringRoles(input)[0]?.normalized, 'sdr')
          assert.equal(salesHiringRequired(input, null), true)
        }
      }
    }
  }
})
