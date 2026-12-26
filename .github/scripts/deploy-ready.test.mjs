import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decide, reader, untilReady } from '../../ops/release/ready.mjs'

const sha = 'a'.repeat(40), other = 'b'.repeat(40)
const good = { sha, live: other, green: 'success', build: true, manifest: true }
const act = change => decide({ ...good, ...change }).act

test('a commit deploys only when it is green, built, new and has a check list', () => {
  assert.equal(act({}), 'go')
  assert.equal(act({ live: sha }), 'done', 'the version already live is not a failure and deploys nothing')
  assert.equal(act({ live: sha, redeploy: true }), 'go')
  assert.equal(act({ live: sha, redeploy: true, green: 'failure' }), 'stop', 'asking for it again skips no other check')
  assert.equal(act({ sha: sha.slice(0, 9) }), 'stop')
  assert.equal(act({ manifest: false }), 'stop')
  assert.equal(act({ green: 'failure' }), 'stop')
  assert.equal(act({ green: 'none' }), 'wait')
  assert.equal(act({ green: 'pending' }), 'wait')
  assert.equal(act({ build: false }), 'wait')
  assert.equal(act({ live: undefined }), 'go', 'an unreadable site is not taken for "already live"')
})

test('it waits for a build, asks again after a bad answer, and gives up without saying yes', async () => {
  const answers = [() => { throw new Error('GitHub answered 502') }, () => ({ ...good, build: false }), () => good]
  let slept = 0
  const wait = { sleep: async () => { slept++ }, log: () => {}, tries: 5 }
  assert.equal((await untilReady(async () => answers.shift()(), wait)).act, 'go')
  assert.equal(slept, 2)
  assert.equal((await untilReady(async () => ({ ...good, build: false }), wait)).act, 'stop')
  assert.equal((await untilReady(async () => { throw new Error('down') }, wait)).act, 'stop')
})

test('it reads the newest main-green status and only a finished upload of this commit', async () => {
  const answer = (assets, statuses = [{ context: 'main-green', state: 'success' }]) => reader({ sha, repo: 'o/r', manifest: 'x.json', token: 't' }, async url => {
    const body = url.endsWith('/api/health') ? { commit: other } : url.includes('/contents/') ? [{ issue: 1 }] : url.includes('/statuses') ? statuses
      : url.includes('/assets') ? assets : { id: 1 }
    return new Response(JSON.stringify(body), { status: 200 })
  })()
  const built = { name: `prod-prebuilt-${sha}.json`, state: 'uploaded' }
  assert.equal(decide(await answer([built])).act, 'go')
  assert.equal(decide(await answer([{ ...built, state: 'starter' }])).act, 'wait')
  assert.equal(decide(await answer([{ ...built, name: `prod-prebuilt-${other}.json` }])).act, 'wait')
  assert.equal(decide(await answer([built], [{ context: 'main-green', state: 'failure' }, { context: 'main-green', state: 'success' }])).act, 'stop')
})

test('GitHub not answering for the check list is asked again; a missing or broken list stops the deploy', async () => {
  const run = async lists => {
    const asked = [...lists]
    const read = reader({ sha, repo: 'o/r', manifest: 'x.json', token: 't' }, async url => {
      if (url.includes('/contents/')) { const [status, body] = asked.length > 1 ? asked.shift() : asked[0]; return new Response(body, { status }) }
      return Response.json(url.endsWith('/api/health') ? { commit: other } : url.includes('/statuses') ? [{ context: 'main-green', state: 'success' }]
        : url.includes('/assets') ? [{ name: `prod-prebuilt-${sha}.json`, state: 'uploaded' }] : { id: 1 })
    })
    let slept = 0
    const { act } = await untilReady(read, { sleep: async () => { slept++ }, log: () => {}, tries: 4 })
    return [act, slept]
  }
  assert.deepEqual(await run([[502, 'bad gateway'], [200, '[{"issue":1}]']]), ['go', 1])
  assert.deepEqual(await run([[404, '{}']]), ['stop', 0])
  assert.deepEqual(await run([[200, 'not json']]), ['stop', 0])
  assert.deepEqual(await run([[200, '[]']]), ['stop', 0])
})

test('a live commit that is not healthy, or is asked for again, goes on to the deploy', async () => {
  const run = async (status, redeploy) => decide(await reader({ sha, repo: 'o/r', manifest: 'x.json', token: 't', redeploy }, async url =>
    url.endsWith('/api/health') ? Response.json({ commit: sha, ok: status === 200 }, { status }) : Response.json(url.includes('/contents/') ? [{ issue: 1 }]
      : url.includes('/statuses') ? [{ context: 'main-green', state: 'success' }] : url.includes('/assets') ? [{ name: `prod-prebuilt-${sha}.json`, state: 'uploaded' }] : { id: 1 }))()).act
  assert.equal(await run(200), 'done')
  assert.equal(await run(503), 'go')
  assert.equal(await run(200, true), 'go')
})

test('the deploy job cannot start without it', () => {
  const wf = readFileSync(new URL('../workflows/prod-deploy.yml', import.meta.url), 'utf8')
  assert.match(wf, /^  deploy:\n    needs: ready\n    if: needs\.ready\.outputs\.go == 'true'\n/m)
  assert.match(wf, /run: node ops\/release\/ready\.mjs\n/)
})
