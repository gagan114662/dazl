// #2084, #2257: the grammar's and the model's reading of the signal kinds a request asks for, side by side on the saved requests in
// test/fixtures/request-reading/saved-requests.json (the benchmark's saved requests, their translations and the #2084 controls).
// The model side is the search planner's own question (lib/search/hermes-search.ts companyPlanQuestion) under the gateway's plan schema,
// answered by Claude Code on the operator's own claude.ai subscription (scripts/claude-local.mts): no API key, no tools. Its
// signal_kinds are read as a search reads them (lib/discover/request-reading.ts modelReading). A turn that fails, or a plan without
// signal_kinds, is scored as the search would run it, on the grammar's reading.
//   node --experimental-strip-types --no-warnings scripts/request-reading-compare.mts [--dry] [--json out.json]
// --dry reads with the grammar only and makes no model call.
//
// The model wins only when all three hold, decided before the first run:
//   1. it reads more cases exactly right than the grammar;
//   2. it reads at least as many of the English saved requests exactly right;
//   3. it finds a kind in no more of the controls that ask for none than the grammar does.
import { readFileSync, writeFileSync } from 'node:fs'
import { grammarReading, modelReading, REQUEST_KINDS, type RequestKind, type RequestReading } from '../lib/discover/request-reading.ts'
import { companyPlanQuestion } from '../lib/search/hermes-search.ts'
import { claudeTurn, subscriptionLogin, verifySubscription } from './claude-local.mts'

interface SavedCase { id: string; group: 'saved' | 'translated' | 'control'; lang?: string; query?: string; expect: RequestKind[] }
const root = new URL('../../', import.meta.url)
const bench = new Map((JSON.parse(readFileSync(new URL('bench/prompts.json', root), 'utf8')) as { cases: { id: string; query: string; offer: string }[] }).cases.map(c => [c.id, c]))
const saved = (JSON.parse(readFileSync(new URL('web/test/fixtures/request-reading/saved-requests.json', root), 'utf8')) as { cases: SavedCase[] }).cases
// A translation is asked with the offer of the saved request it translates (its id without the language prefix); a control has none.
const cases = saved.map(c => {
  const query = c.query ?? bench.get(c.id)?.query
  if (!query) throw new Error(`saved request ${c.id} has no query and no benchmark prompt`)
  const offer = bench.get(c.group === 'translated' ? c.id.replace(/^[a-z]{2}-/, '') : c.id)?.offer ?? null
  return { ...c, query, offer }
})

const dry = process.argv.includes('--dry')
const jsonAt = process.argv.indexOf('--json')
const kinds = (r: RequestReading) => REQUEST_KINDS.filter(k => r[k])
const exact = (r: RequestReading, expect: RequestKind[]) => REQUEST_KINDS.every(k => r[k] === expect.includes(k))
const short = (r: RequestReading) => REQUEST_KINDS.map(k => r[k] ? { hiring: 'H', new_leader: 'N', company_event: 'E', pain_post: 'P' }[k] : '-').join('')

let turn: ReturnType<typeof claudeTurn> | null = null
if (!dry) {
  const login = await subscriptionLogin()
  await verifySubscription(login.version)
  turn = claudeTurn(undefined, login.version)
  console.log(`model reading: Claude Code ${login.version} on a claude.ai ${login.plan} subscription, no API key`)
}

const failed: string[] = []
// answered: the plan's signal_kinds as the model gave them (the request's own words or null), kept in the --json report.
async function plannedReading(c: (typeof cases)[number]): Promise<{ reading: RequestReading; answered: unknown }> {
  if (!turn) return { reading: grammarReading(c.query), answered: null }
  const ask = turn
  try {
    const plan = JSON.parse(await ask('buyer_company_plan', companyPlanQuestion(c.query, c.offer), AbortSignal.timeout(180_000))) as { signal_kinds?: unknown }
    const reading = modelReading(plan.signal_kinds, c.query)
    if (reading) return { reading, answered: plan.signal_kinds }
    failed.push(`${c.id}: the plan had no signal_kinds in the asked shape`)
  } catch (error) {
    failed.push(`${c.id}: ${(error as Error).message}`)
  }
  return { reading: grammarReading(c.query), answered: null }
}

const rows: { id: string; group: string; query: string; expect: RequestKind[]; grammar: RequestReading; model: RequestReading; answered: unknown }[] = []
for (let i = 0; i < cases.length; i += 2) {
  const batch = cases.slice(i, i + 2)
  const models = await Promise.all(batch.map(plannedReading))
  batch.forEach((c, j) => rows.push({ id: c.id, group: c.group, query: c.query, expect: c.expect, grammar: grammarReading(c.query), model: models[j].reading, answered: models[j].answered }))
}

console.log('\nkinds: H hiring, N new person in a role, E company event, P public posts asking for help\n')
console.log('case | group | expected | grammar | model')
for (const r of rows) {
  const want = short({ ...Object.fromEntries(REQUEST_KINDS.map(k => [k, r.expect.includes(k)])), path: 'grammar' } as RequestReading)
  console.log(`${r.id} | ${r.group} | ${want} | ${short(r.grammar)}${exact(r.grammar, r.expect) ? '' : ' x'} | ${short(r.model)}${exact(r.model, r.expect) ? '' : ' x'}`)
}

const count = (side: 'grammar' | 'model', keep: (r: (typeof rows)[number]) => boolean = () => true) => rows.filter(keep).filter(r => exact(r[side], r.expect)).length
const englishSaved = (r: (typeof rows)[number]) => r.group === 'saved'
const noKindControl = (r: (typeof rows)[number]) => r.group === 'control' && r.expect.length === 0
const falseKinds = (side: 'grammar' | 'model') => rows.filter(noKindControl).filter(r => kinds(r[side]).length > 0).length
const summary = {
  cases: rows.length,
  exact: { grammar: count('grammar'), model: count('model') },
  by_group: Object.fromEntries(['saved', 'translated', 'control'].map(g => [g, { cases: rows.filter(r => r.group === g).length, grammar: count('grammar', r => r.group === g), model: count('model', r => r.group === g) }])),
  per_kind: Object.fromEntries(REQUEST_KINDS.map(k => [k, Object.fromEntries((['grammar', 'model'] as const).map(side => [side, {
    found: rows.filter(r => r.expect.includes(k) && r[side][k]).length,
    missed: rows.filter(r => r.expect.includes(k) && !r[side][k]).length,
    added: rows.filter(r => !r.expect.includes(k) && r[side][k]).length,
  }]))])),
  controls_asking_none_with_a_kind: { grammar: falseKinds('grammar'), model: falseKinds('model') },
  model_turns_failed: failed.length,
}
const wins = !dry && summary.exact.model > summary.exact.grammar && count('model', englishSaved) >= count('grammar', englishSaved) && falseKinds('model') <= falseKinds('grammar')
console.log(`\nexactly right: grammar ${summary.exact.grammar} of ${rows.length}, model ${summary.exact.model} of ${rows.length}`)
for (const [g, s] of Object.entries(summary.by_group)) console.log(`  ${g}: grammar ${s.grammar} of ${s.cases}, model ${s.model} of ${s.cases}`)
console.log('per kind (found / missed / added): ' + REQUEST_KINDS.map(k => `${k} grammar ${summary.per_kind[k].grammar.found}/${summary.per_kind[k].grammar.missed}/${summary.per_kind[k].grammar.added}, model ${summary.per_kind[k].model.found}/${summary.per_kind[k].model.missed}/${summary.per_kind[k].model.added}`).join('; '))
console.log(`controls that ask for no kind but were given one: grammar ${summary.controls_asking_none_with_a_kind.grammar}, model ${summary.controls_asking_none_with_a_kind.model}`)
if (failed.length) console.log(`model turns that fell back to the grammar: ${failed.length}\n  ${failed.join('\n  ')}`)
if (turn) console.log(`subscription use: ${JSON.stringify(turn.report())}`)
console.log(dry ? '\nverdict: none (dry run, no model reading)' : wins ? '\nverdict: model wins' : '\nverdict: grammar stays')
if (jsonAt > 0) writeFileSync(process.argv[jsonAt + 1], JSON.stringify({ summary, verdict: dry ? null : wins ? 'model' : 'grammar', rows }, null, 1))
