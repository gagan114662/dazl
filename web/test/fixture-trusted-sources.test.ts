import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { validateFixtureSources } from './helpers/fixture-trusted-sources.mts'
test('source validator passes literal deduplicated arguments and fails closed', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fixture-guard-'))
  try {
    const guard = path.join(root, 'guard')
    writeFileSync(guard, 'code_trust() { [ "$#" -eq 3 ] && [ "$2" = "/tmp/with space" ] && [ "$3" = "/tmp/semi;literal" ]; }\n')
    validateFixtureSources(guard, '/usr/bin:/bin', ['/tmp/with space', '/tmp/semi;literal', '/tmp/with space'])
    assert.throws(() => validateFixtureSources(guard, '/usr/bin:/bin', []), /no fixture sources/)
    writeFileSync(guard, 'code_trust() { echo refused; return 7; }\n')
    assert.throws(() => validateFixtureSources(guard, '/usr/bin:/bin', ['/tmp/tool']), /refused/)
    assert.throws(() => validateFixtureSources(path.join(root, 'missing'), '/usr/bin:/bin', ['/tmp/tool']), /fixture source trust failed/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
