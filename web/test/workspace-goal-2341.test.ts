import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { bothEngines } from './helpers/engines.ts'

const readRoute = 'GET /api/home/goal'
const writeRoute = 'POST /api/home/goal'

bothEngines(`${readRoute} and ${writeRoute} #2341 share one editable and clearable goal within a workspace`, async ({ schema }) => {
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs', './test/helpers/workspace-goal-2341-runtime.mts', ...(schema ? [schema] : [])], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr || child.stdout || child.error?.message)
})
