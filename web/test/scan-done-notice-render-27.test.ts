// GetFoolish/dazl-qa#27 and #14: the partial-result notice, the one-line partial mark and the free-search refusal notice,
// RENDERED from the component files the pages mount and checked in the HTML that comes out. node --test cannot strip
// .tsx, so the tests run in a child process with the repo's tsx loader plus the app's @/ paths (the #1726 pattern).
// The states and what each must show are at the top of test/helpers/scan-done-notice-runtime.mts.
// Not a browser: a human look at the live pages is still owed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('#27 the partial-result notice, the partial mark and the refusal notice render for the states that should show them, and not for the others', () => {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', '--loader', './test/helpers/app-tsx-loader.mjs', '--test-reporter=tap', '--test', './test/helpers/scan-done-notice-runtime.mts'],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120000 })
  assert.equal(r.error, undefined)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /# pass 8\b/, r.stdout)
  assert.match(r.stdout, /# fail 0\b/, r.stdout)
})

// The rendered components are only proof if they are what the pages mount: each page imports them from that one file.
test('#14 every screen that shows a scan mounts those components', () => {
  const src = (p: string) => readFileSync(new URL(`../app/app/${p}`, import.meta.url), 'utf8')
  const leads = src('leads/leads-client.tsx')
  assert.match(leads, /import \{ PartialMark, ScanDoneNotice \} from '\.\/scan-done-notice'/)
  assert.match(leads, /status === 'done' && doneNote && \(!zeroResultScan \|\| visibleLeads\.length > 0\) && <ScanDoneNotice notice=\{doneNote\} \/>/, 'the open scan')
  assert.match(leads, /\{!pending && <PartialMark cause=\{run\.partial\}/, 'a past scan card')
  assert.match(src('campaigns/campaigns-client.tsx'), /<PartialMark cause=\{c\.run\?\.partial\} \/>/, 'a Campaigns card')
  assert.match(src('campaigns/[id]/campaign-view.tsx'), /<PartialMark cause=\{scanOutcome\(/, "a campaign's page")
  assert.equal(src('journey.tsx').match(/<PartialMark cause=\{j\.partial\} \/>/g)?.length, 2, 'Home, both layouts')
  const first = src('first-run.tsx')
  assert.match(first, /note: doneNotice\(j\)/, 'the first-run screen reads it from the same status')
  assert.match(first, /first\?\.status === 'done' && first\.note && .*<ScanDoneNotice notice=\{first\.note\} \/>/)
})
