import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

for (const outcome of ['reported uncertainty', 'exception', 'budget refusal', 'provider rejection', 'model refusal', 'second_pass_refused', 'people_pass_refused', 'second_pass_refusal', 'bare status', 'later provider rejection', 'private write']) {
  test(`#2249 discovery benchmark stops dispatching on ${outcome}`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'discover-bench-test-'))
    try {
      const stub = join(dir, 'fixture.mjs')
      const loader = join(dir, 'loader.mjs')
      const keyFixture = join(dir, 'fixture-key.mjs')
      const prompts = join(dir, 'prompts.json')
      const output = join(dir, 'output')
      const privateOutput = join(dir, 'private')
      const spendGuard = new URL('../lib/llm/spend-guard.ts', import.meta.url)
      writeFileSync(stub, `
        import { renameSync } from 'node:fs'
        import { SpendRefused } from ${JSON.stringify(spendGuard.href)}
        export async function runDiscovery({ query }) {
          process.stderr.write('fixture-attempt ' + query + '\\n')
          const target = query === 'uncertain'
          const outcome = ${JSON.stringify(outcome)}
          if (target && outcome === 'private write') renameSync(${JSON.stringify(privateOutput)}, ${JSON.stringify(privateOutput + '-moved')})
          if (target && outcome === 'exception') throw new Error('private fixture detail')
          if (target && outcome === 'budget refusal') throw new SpendRefused('private fixture detail')
          if (target && outcome === 'provider rejection') throw { status: 400, error: { error: { type: 'billing_error', message: 'private fixture detail' } } }
          if (target && outcome === 'bare status') throw { status: 401 }
          const cut_short = target && outcome.includes('_pass_') ? [outcome] : []
          const uncertain = target && outcome === 'reported uncertainty'
          const stop = uncertain ? 'accounting_uncertain' : target && outcome === 'model refusal' ? 'refusal' : 'end_turn'
          return { leads: [], cut_short, providerRefused: target && outcome === 'later provider rejection', usd: target ? 0.09 : 0.12, stop, accountingUncertain: uncertain,
            model: 'fixture', searches: 0, requests: 1, passes: 1, enriched: 0, note: null }
        }
      `)
      writeFileSync(loader, `
        export function resolve(specifier, context, next) {
          if (specifier === '../lib/discover/run.ts' && context.parentURL?.endsWith('/scripts/discover-bench.mts')) {
            return { url: new URL('./fixture.mjs', import.meta.url).href, shortCircuit: true }
          }
          return next(specifier, context)
        }
      `)
      // The network fence first clears provider credentials. The stub needs only a synthetic key for CLI preflight.
      writeFileSync(keyFixture, "process.env.DISCOVER_ANTHROPIC_KEY = 'offline_fixture'\n")
      writeFileSync(prompts, JSON.stringify({ cases: ['settled', 'uncertain', 'unstarted'].map(id => ({ id, query: id })) }))
      const run = spawnSync(process.execPath, ['--no-warnings', '--import', './test/helpers/net-fence.ts', '--import', keyFixture, '--loader', loader,
        'scripts/discover-bench.mts', '--prompts', prompts, '--out', output, '--private-out', privateOutput],
      { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 20_000 })
      assert.ifError(run.error)
      assert.equal(run.status, 1, run.stdout + run.stderr)
      assert.deepEqual(run.stderr.match(/fixture-attempt \w+/g), ['fixture-attempt settled', 'fixture-attempt uncertain'])
      assert.match(run.stdout, /2\/3 prompts attempted/)
      if (outcome === 'private write') {
        assert.match(run.stdout, /Private results could not be saved/)
        assert.match(run.stdout, /US\$0\.21 total/)
        assert.equal(readFileSync(join(output, readdirSync(output)[0]), 'utf8'), run.stdout)
        assert.ok(!(run.stdout + run.stderr).includes(privateOutput))
        return
      }
      const charged = outcome === 'later provider rejection' || outcome === 'model refusal' || outcome.includes('_pass_')
      const unknown = outcome === 'reported uncertainty' || outcome === 'exception' || outcome === 'bare status'
      if (unknown) {
        assert.match(run.stdout, /total cost unknown \(US\$0\.12 recorded\)/)
        assert.match(run.stdout, /uncertain\s+accounting_uncertain.*\s\?\s/)
      } else {
        assert.match(run.stdout, charged ? /US\$0\.21 total/ : /US\$0\.12 total/)
        assert.match(run.stdout, /A refusal stopped the benchmark/)
        assert.doesNotMatch(run.stdout, /Reconcile the unknown cost/)
      }
      assert.doesNotMatch(run.stdout + run.stderr, /private fixture detail/)
      assert.equal(readFileSync(join(output, readdirSync(output)[0]), 'utf8'), run.stdout)
      const saved = JSON.parse(readFileSync(join(privateOutput, readdirSync(privateOutput)[0]), 'utf8'))
      assert.equal(saved.settled.usage.usd, 0.12)
      assert.equal(saved.uncertain.usage.usd, unknown ? null : charged ? 0.09 : 0)
      assert.equal(saved.unstarted, undefined)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
