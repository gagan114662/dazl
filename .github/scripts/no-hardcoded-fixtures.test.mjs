import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectChanges } from './no-hardcoded-fixtures.mjs'

const bench = {
  cases: [{ company: 'Fixture Manufacturing Group', domain: 'fixture-maker.example', query: 'Find manufacturers opening a factory' }],
}
const results = ['Proof: https://observed-buyer.example/evidence']
const product = 'web/lib/discover/guard-example.ts'
const spec = 'web/test/guard-example.test.ts'
const inspect = (path, after, before = '', body = '') => inspectChanges([{ path, before, after }], bench, results, body)
const rules = result => result.errors.map(finding => finding.rule)

test('bench company, domain, and full query cannot enter product literals', () => {
  const after = `const company = 'Fixture Manufacturing Group'
const domain = 'https://fixture-maker.example/team'
const query = 'Find manufacturers opening a factory'
const result = 'https://observed-buyer.example/contact'`
  assert.deepEqual(rules(inspect(product, after)), Array(4).fill('bench-fixture'))
  assert.deepEqual(rules(inspect(product, `const query = 'Find suppliers opening an office'`)), [])
  assert.deepEqual(rules(inspect('web/lib/landing-examples.ts', "export const EXAMPLES = { real: false, text: 'Fixture Manufacturing Group' }")), [])
  assert.deepEqual(rules(inspect(spec, after)), [])
  assert.deepEqual(rules(inspect(product, `const url = 'https://not-fixture-maker.example/contact'`)), [])
})

test('test and CI environment selectors cannot control product behavior', () => {
  assert.deepEqual(rules(inspect(product, `
    if (process.env.NODE_ENV === 'test') shortcut()
    const url = process.env['CI'] ? testUrl : liveUrl
    if (import.meta.env.VITEST) shortcut()
    const skip = process.env.NODE_TEST_CONTEXT && shortcut()
    const { CI: inCi } = process.env
    if (inCi) shortcut()
  `)), Array(5).fill('test-environment'))
  assert.deepEqual(rules(inspect(product, `if (process.env.NODE_ENV === 'production' && process.env.DAZL_FEATURE) run()`)), [])
})

test('test modifiers fail and the gate-check fixtures stay usable', () => {
  const after = `import { test as check } from 'node:test'
check.skip('skipped', () => {})
describe['only']('focused', () => {})
test.todo('unfinished')
test('unfinished by option', { todo: true }, () => {})`
  assert.deepEqual(rules(inspect(spec, after)), Array(4).fill('test-modifier'))
  assert.deepEqual(rules(inspect(spec, `test('normal', () => { assert.equal(body.todo, 1) })`)), [])
  assert.deepEqual(rules(inspect('web/test/fixtures/gate-check/example.test.mjs', after)), [])
})

test('assertion removal and replacement warn, additions and documented changes do not', () => {
  const before = "test('checks status', () => { assert.equal(result.status, 200); assert.deepEqual(result.body, expected) })"
  const weakened = "test('checks status', () => { assert.ok(result.status) })"
  const report = inspect(spec, weakened, before)
  assert.equal(report.warnings.length, 2)
  assert.deepEqual(report.errors, [])
  assert.deepEqual(inspect(spec, before + '\nassert.ok(extra)', before).warnings, [])
  assert.deepEqual(inspect(spec, weakened, before, 'Superseded assertion: exact status and body\nDecision: accepted statuses now share a schema').warnings, [])
  assert.equal(inspect(spec, weakened, before, 'Decision: shared schema').warnings.length, 2)
})

test('new benchmark results are checked against unchanged product files', () => {
  const source = "const website = 'https://observed-buyer.example/team'"
  assert.deepEqual(rules(inspectChanges([{ path: product, before: source, after: source }], bench, results, '', bench, [])),
    ['bench-fixture'])
  assert.deepEqual(rules(inspectChanges([{ path: product, before: source, after: source }], bench, [], '', bench, results)), ['bench-fixture'], 'deleting a benchmark cannot hide a planted fixture')
})

test('a source filename cited in a benchmark report is distinct from a bare domain', () => {
  const report = ['The reader uses lib/outreach/read-provider.ts. Published source: buyer-company.org']
  const after = "import { read } from '../outreach/read-provider.ts';\nconst origin = 'buyer-company.org'"
  const result = inspectChanges([{ path: product, after }], bench, report)
  assert.deepEqual(result.errors.map(({ line, rule }) => [line, rule]), [[2, 'bench-fixture']])
})

test('the demonstration exemption only covers the labelled example and never environment branches', () => {
  const demo = 'web/lib/landing-examples.ts'
  assert.deepEqual(rules(inspect(demo, "export const EXAMPLES = { real: true, domain: 'fixture-maker.example' }")), ['bench-fixture'])
  assert.deepEqual(rules(inspect(demo, "export const EXAMPLES = { real: false }; if (process.env.CI) run()")), ['test-environment'])
  assert.deepEqual(rules(inspect(product, "// const company = 'Fixture Manufacturing Group'")), [])
  assert.deepEqual(rules(inspect('web/app/card.test.ts', "const c = 'Fixture Manufacturing Group'")), [])
})

test('unmodified code and data files cannot embed fixtures, including split text, JSX and regexes', () => {
  for (const [path, after] of [
    ['web/app/card.tsx', 'const view = <div>Fixture   manufacturing Group</div>'],
    ['web/lib/fixtures/lookup.ts', "export const h = 'fixture-' + 'maker.example'"],
    ['web/lib/regex.ts', String.raw`if (/fixture-maker\.example/i.test(host)) boost()`],
    ['web/app/names.json', '{"site":"https://www.fixture-maker.example/"}'],
    [product, "const query = 'Other: Find manufacturers opening a factory!'"],
  ]) assert.ok(rules(inspect(path, after, after)).includes('bench-fixture'), path)
  assert.deepEqual(rules(inspect(product, "const market = 'manufacturers'")), [])
})

test('report domains include structured fixtures, www and subdomains without mistaking a path for a domain', () => {
  const reports = ['{"domain":"no-tld.invalid"}\n{"domain":"other.invalid"}', 'Site: https://www.company.net/path']
  const after = "const websites = ['no-tld.invalid', 'other.invalid', 'www.company.net', 'https://company.net', 'careers.company.net', 'company.net.invalid']"
  assert.deepEqual(rules(inspectChanges([{ path: product, after }], bench, reports)), Array(5).fill('bench-fixture'))
})

test('process.env aliases, switch and computed keys still count, production-only checks stay allowed', () => {
  for (const after of [
    'const env = process.env; if (env.CI) skip()',
    'const {NODE_ENV: mode} = process.env; switch (mode) {case "test": skip()}',
    'if ("test" === (process.env.NODE_ENV as string)) skip()',
    'const { env } = process; if (env["NODE_TEST_CONTEXT"]) run()',
    'if (process["env"]["VITEST_WORKER_ID"]) skip()',
    'const mode = process.env.NODE_ENV; if (["test"].includes(mode)) skip()',
  ]) assert.ok(rules(inspect(product, after)).includes('test-environment'), after)
  assert.deepEqual(rules(inspect(product, "const env = process.env; if (env.NODE_ENV !== 'production') log()")), [])
})

test('new skip options, focused aliases and changed conditions cannot borrow a previous skip', () => {
  for (const after of [
    "import * as nt from 'node:test'; nt.test.only('focused', () => {})",
    "import { test as run } from 'node:test'; run('ctx', weird => weird.skip())",
    "test('a', { skip }, () => {})",
    "const options = {todo: true}; test('a', options, () => {})",
    "const focused = test.only; focused('a', () => {})",
  ]) assert.ok(rules(inspect(spec, after)).includes('test-modifier'), after)
  const platform = 'const available = installed(); const run = available ? test : test.skip'
  assert.deepEqual(rules(inspect(spec, platform, platform)), [])
  assert.deepEqual(rules(inspect(spec, platform, '')), ['test-modifier'])
  assert.deepEqual(rules(inspect(spec, platform.replace('installed()', 'false'), platform)), ['test-modifier'])
  const original = "test('a', {skip: pgSkip}, () => {})"
  assert.deepEqual(rules(inspect(spec, original, original)), [])
  assert.deepEqual(rules(inspect(spec, original.replace('pgSkip', 'true'), original)), ['test-modifier'])
  assert.deepEqual(rules(inspect(spec, original.replace("'a'", "'b'"), original)), ['test-modifier'])
  assert.deepEqual(rules(inspect(spec, "test('a', { skip: false }, () => {})")), [])
  assert.deepEqual(rules(inspect(spec, "const fake = { skip() {} }; fake.skip()")), [])
})

test('renamed assertion imports and deletion of whole tests warn without blocking, empty decisions do not count', () => {
  const before = "import { strictEqual as same } from 'node:assert'; test('a', () => same(n, 4))"
  for (const body of ['', 'Superseded assertion: old rule\nDecision:', 'Superseded assertion: \nDecision: revised policy']) {
    const report = inspect(spec, '', before, body)
    assert.equal(report.warnings.length, 1)
    assert.deepEqual(report.errors, [])
  }
})

test('computed test selectors and skip option spreads still fail', () => {
  for (const after of [
    "const testValue = 'test'; if (process.env.NODE_ENV === testValue) shortcut()",
    "if ('CI' in process.env) shortcut()",
    "if (/^test$/.test(process.env.NODE_ENV)) shortcut()",
    "if (process.env.NODE_ENV?.toLowerCase() === 'test') shortcut()",
  ]) assert.ok(rules(inspect(product, after)).includes('test-environment'), after)
  const after = "const disabled = { skip: true }; test('a', { ...disabled }, run)"
  assert.deepEqual(rules(inspect(spec, after)), ['test-modifier'])
})

test('domains in prompts and reserved hosts in report prose count, source paths do not', () => {
  const prompts = { cases: [{ query: 'Find buyers at https://target.invalid/' }] }
  const after = "const roots = ['target.invalid', 'named.example', 'read-provider.ts']"
  const result = inspectChanges([{ path: product, after }], prompts, ['Customer named.example uses lib/read-provider.ts.'])
  assert.deepEqual(rules(result), ['bench-fixture', 'bench-fixture'])
})

test('invalid syntax and missing comparison references fail closed', async () => {
  assert.throws(() => inspect(product, 'function broken({'), /parse/)
  const { fromGit } = await import('./no-hardcoded-fixtures.mjs')
  assert.throws(() => fromGit('', 'a'.repeat(40)), /SHA/)
  assert.throws(() => fromGit('a'.repeat(40), '--help'), /SHA/)
})

test('a PR explanation never suppresses a new skip or test-environment branch', () => {
  const body = 'Superseded rule: require a successful fetch\nDecision: unavailable pages must remain held'
  assert.deepEqual(rules(inspect(spec, "test.skip('pending', () => {})", '', body)), ['test-modifier'])
  assert.deepEqual(rules(inspect(product, 'if (process.env.CI) pass()', '', body)), ['test-environment'])
})

test('the gate compares the actual checkout and supplies PR text as data, with no write permissions', async () => {
  const { readFileSync } = await import('node:fs')
  const wf = readFileSync(new URL('../workflows/never-again-gates.yml', import.meta.url), 'utf8')
  assert.match(wf, /permissions:\n  contents: read\n/)
  assert.match(wf, /fetch-depth: 0\n +persist-credentials: false/)
  assert.match(wf, /npm ci --ignore-scripts/)
  assert.match(wf, /BASE: .*github\.event\.pull_request\.base\.sha .*github\.event\.merge_group\.base_sha .*github\.event\.before/)
  assert.match(wf, /PR_BODY: .*github\.event\.pull_request\.body/)
  assert.match(wf, /run: node \.github\/scripts\/no-hardcoded-fixtures\.mjs "\$BASE" "\$GITHUB_SHA"\n/)
  assert.doesNotMatch(wf, /(?:run:.*pull_request\.body|: write\b|continue-on-error)/)
})
