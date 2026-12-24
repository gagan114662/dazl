// Two releases must never share a build ID: their build-ID files are published into one static folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import config from '../next.config.ts'

test('the build ID is the release commit, not the constant Next uses with a deploymentId', async () => {
  assert.equal(typeof config.generateBuildId, 'function')
  assert.equal((await config.generateBuildId!()) ?? undefined, config.deploymentId)
})
