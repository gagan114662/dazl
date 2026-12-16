import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'

const workflow = readFileSync(new URL('../workflows/offhost-uptime.yml', import.meta.url), 'utf8')
const ping = workflow.split('  ping:\n')[1].split('\n  deep:')[0].split('        run: |\n')[1].replace(/^ {10}/gm, '')
const sha = 'a'.repeat(40)
const green = JSON.stringify({ ok: true, commit: sha })
const red = JSON.stringify({ ok: false, commit: sha })

test('#2253 off-host ping requires one healthy JSON response from a successful request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'offhost-ping-'))
  try {
    writeFileSync(join(dir, 'curl'), '#!/bin/sh\nprintf "%s" "$FIXTURE_BODY" > health.json\nprintf "200"\nexit "$FIXTURE_EXIT"\n', { mode: 0o755 })
    writeFileSync(join(dir, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const run = (body, code = 0) => spawnSync('bash', ['-c', ping], {
      cwd: dir, encoding: 'utf8', timeout: 3000,
      env: { PATH: dir + delimiter + process.env.PATH, FIXTURE_BODY: body, FIXTURE_EXIT: String(code),
        HEALTH_URL: 'https://fixture.invalid', GITHUB_REPOSITORY: 'example/repo' },
    })
    const good = run(green)
    assert.equal(good.status, 0, good.stdout + good.stderr)
    assert.match(good.stdout, /production is up/)
    for (const [body, code] of [[red, 0], [`<html>${green}</html>`, 0], [`${red}\n${green}`, 0],
      [`${green}\n${green}`, 0], [`${green}\n${red}`, 0], [JSON.stringify({ ok: true, commit: 'g'.repeat(40) }), 0],
      [JSON.stringify({ ok: 'true', commit: sha }), 0], [JSON.stringify({ ok: true, commit: sha + '\n' }), 0], [green, 28]]) {
      const bad = run(body, code)
      assert.equal(bad.status, 1, bad.stdout + bad.stderr)
      assert.doesNotMatch(bad.stdout, /production is up/)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
