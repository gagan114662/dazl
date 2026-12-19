// Each slot is a complete release so a wrong selection cannot hide behind an absent port file.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ops = fileURLToPath(new URL('../../ops/', import.meta.url))
const { vectors } = JSON.parse(readFileSync(join(ops, 'prod/caddy-live-port-vectors.json'), 'utf8')) as {
  vectors: { name: string; text: string; port: number | null }[]
}
const root = mkdtempSync(join(tmpdir(), 'backup-live-'))
test.after(() => rmSync(root, { recursive: true, force: true }))
const release = (port: number) => join(root, 'dazl-' + port.toString(16).padStart(8, '0') + '-prod')
for (const port of [3104, 3105, 3181]) {
  for (const file of ['web/scripts/backup/create-backup.ts', 'ops/backup/run-backup.sh']) {
    const path = join(release(port), file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '')
  }
  writeFileSync(join(root, port + '.conf'), 'DAZL_RELEASE=' + release(port) + '\n')
}

function resolve(text: string, site?: string) {
  const caddy = join(root, 'Caddyfile')
  writeFileSync(caddy, text)
  return spawnSync('bash', [join(ops, 'backup/live-release.sh')], {
    encoding: 'utf8', timeout: 5000,
    env: { NODE_ENV: 'test', PATH: process.env.PATH, HOME: root, LIVE_CADDYFILE: caddy, LIVE_PORTCONF_DIR: root, LIVE_CADDY_SITE: site },
  })
}

for (const { name, text, port } of vectors) {
  test('#1080 #825 backup resolver agrees with the deploy on ' + name, () => {
    const run = resolve(text)
    if (port === null) {
      assert.equal(run.status, 1, run.stdout)
      assert.equal(run.stdout, '')
      assert.match(run.stderr, /names no reverse_proxy/)
    } else {
      assert.equal(run.status, 0, run.stderr)
      assert.equal(run.stdout, release(port) + '\n')
    }
  })
}

test('#1080 #825 an alternate site name is literal and a live 31xx slot outside the pair is valid', () => {
  const text = 'opsXexample {\n reverse_proxy localhost:3104\n}\nops.example {\n reverse_proxy localhost:3181\n}\n'
  const run = resolve(text, 'ops.example')
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout, release(3181) + '\n')
})
