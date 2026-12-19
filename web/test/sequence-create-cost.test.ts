import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Route wiring regression: sequence creation already supplies editable templates.
// A click without explicit AI intent must never invoke the optional paid rewrite.
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
test('sequence create route is template-only, with no AI draft call or import', () => {
  const route = read('app/api/outreach/sequences/route.ts')
  assert.doesNotMatch(route, /draftSequenceSteps|llmStepText|providers|provider\.complete/)
  const create = route.slice(route.indexOf("if (b?.action === 'create'"), route.indexOf("if (b?.action === 'resume'"))
  assert.match(create, /createSequence\(db,user.tenantId,b.message_id/)
  assert.match(create, /return NextResponse.json\(\{ id, linkedin_steps \}\)/)
  // #1039: the one awaited call writes the two manual LinkedIn steps to the workspace's own store. Nothing else may wait.
  assert.deepEqual(create.match(/await \w+/g), ['await createLinkedinSteps'])
  const steps = read('lib/outreach/linkedin-steps.ts')
  assert.doesNotMatch(steps, /fetch\(|providers|provider\.complete|llmStepText|draftSequenceSteps/)
})
test('sequence create button clearly says templates, not a paid AI rewrite', () => {
  const client = read('app/app/outreach/outreach-client.tsx')
  assert.match(client, />Create 3-step sequence \(templates\)<\/button>/)
  assert.match(client, /without an AI call or provider charge/)
})
