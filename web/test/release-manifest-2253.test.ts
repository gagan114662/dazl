import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// #2253 recorded these deployed identities. Simulate a switch between responses.
const staged = '720068daccb860831ae92aaba12877cfad9f2f0e'
const deployed = 'ac87929a409691adeade86a845156c953fca0389'
const tool = fileURLToPath(new URL('../../ops/release-manifest.mjs', import.meta.url))
const asset = 'fixture/_buildManifest.js'
const bytes = 'build manifest fixture'
const healthy = { status: 200, body: { ok: true, commit: staged } }

test('#2253 release manifest ties successful live and ready responses to the same commit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-release-contract-'))
  try {
    const manifest = join(dir, 'manifest.json')
    writeFileSync(manifest, JSON.stringify({
      commit: staged, build_id: 'fixture', static: { [asset]: createHash('sha256').update(bytes).digest('hex') },
    }))
    for (const scenario of [
      { live: healthy, ready: healthy, error: null },
      { live: healthy, ready: { ...healthy, body: { ok: true, commit: deployed } }, error: /ready commit.*expected/ },
      { live: healthy, ready: { ...healthy, body: { ok: true } }, error: /ready commit.*expected/ },
      { live: { ...healthy, status: 503 }, ready: healthy, error: /not live.*503/ },
      { live: { ...healthy, body: { ok: false, commit: staged } }, ready: healthy, error: /not live.*200/ },
      { live: healthy, ready: { ...healthy, status: 503 }, error: /not ready.*503/ },
    ]) {
      const fixture = `
const { live, ready } = ${JSON.stringify(scenario)};
globalThis.fetch = async url => {
  if (url.pathname === ${JSON.stringify('/_next/static/' + asset)}) return new Response(${JSON.stringify(bytes)});
  const reply = { '/api/health/live': live, '/api/ready': ready }[url.pathname];
  if (!reply) throw Error('unexpected fixture request');
  return Response.json(reply.body, { status: reply.status });
};`
      const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(fixture),
        tool, 'check', manifest, 'http://127.0.0.1:1'], {
        env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin' },
        encoding: 'utf8', timeout: 10000,
      })
      assert.equal(result.status, scenario.error ? 1 : 0, result.stdout + result.stderr)
      const report = JSON.parse(result.stdout)
      assert.equal(report.ok, scenario.error === null)
      assert.equal(report.ready, scenario.ready.status === 200 && 'commit' in scenario.ready.body && scenario.ready.body.commit === staged)
      if (scenario.error) assert.match(result.stderr, scenario.error)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#2253 release manifest rejects an invalid input revision before probing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-release-contract-'))
  try {
    const manifest = join(dir, 'manifest.json')
    writeFileSync(manifest, JSON.stringify({ commit: null }))
    const result = spawnSync(process.execPath, [tool, 'check', manifest, 'http://127.0.0.1:1'], {
      encoding: 'utf8', timeout: 10000,
    })
    assert.equal(result.status, 2, result.stdout + result.stderr)
    assert.match(result.stderr, /manifest commit must be a full SHA/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
