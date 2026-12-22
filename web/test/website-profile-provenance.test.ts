import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import test from 'node:test'
import assert from 'node:assert/strict'
import { getJob, queryJobStep } from '../lib/scan/store-db.ts'
import {issueWebsiteApproval,issueWebsiteDraftReceipt,readQueuedWebsiteApproval,recordQueuedWebsiteApprovalStep,verifyWebsiteApproval} from '../lib/scan/website-profile-provenance.ts'
import { bothEngines } from './helpers/engines.ts'

bothEngines('#2259: an authenticated website review stays bound to its site, actor, exact job snapshot and one admission', async ({ db }) => {
  const k=Buffer.alloc(32,9), scope={tenantId:'a',actorId:'one'}, now=Date.now()
  const src=issueWebsiteDraftReceipt(k,scope,'https://fixture.example/about',now)!
  const s={query:'Find dental groups opening a new clinic',offer:'Clinic fit-out services',icpJson:JSON.stringify({research:{site:'fixture.example'},who:['practice owner']})}
  assert.equal(issueWebsiteApproval(k,{...scope,actorId:'two'},src,s,now),null)
  assert.equal(issueWebsiteApproval(k,scope,src,{...s,icpJson:'{"research":{"site":"foreign.example"}}'},now),null)
  const token=issueWebsiteApproval(k,scope,src,s,now)!
  for (const bad of [{...s,query:'different'},{...s,offer:'different'},{...s,icpJson:'{}'}])
    assert.equal(verifyWebsiteApproval(k,scope,token,bad,now),null)
  assert.equal(verifyWebsiteApproval(k,scope,src,s,now),null)
  assert.equal(verifyWebsiteApproval(k,{...scope,tenantId:'b'},token,s,now),null)
  assert.equal(verifyWebsiteApproval(k,scope,token,s,now+300001),null)
  const proof=verifyWebsiteApproval(k,scope,token,s,now)!
  const approve = (id: string, commit = true) => db.tx(function* (t) {
    yield* queryJobStep(t, scope.tenantId, { id, query: s.query, offer: s.offer, icp: s.icpJson }, Math.floor(now / 1000))
    const confirmed = yield* recordQueuedWebsiteApprovalStep(t, proof, id, now)
    if (!commit) {
      assert.equal(confirmed, true)
      throw Error('rollback')
    }
    return confirmed
  })
  await assert.rejects(approve('rolled', false), /rollback/)
  assert.equal(await getJob(db, scope.tenantId, 'rolled'), undefined)
  assert.equal(await readQueuedWebsiteApproval(db, scope.tenantId, 'rolled'), false)
  assert.equal(await approve('good'), true)
  assert.equal(await readQueuedWebsiteApproval(db, scope.tenantId, 'good'), true)
  assert.equal(await readQueuedWebsiteApproval(db, 'b', 'good'), false)
  assert.equal(await approve('dup'), false)
  assert.equal(await readQueuedWebsiteApproval(db, scope.tenantId, 'dup'), false)
  await db.run("UPDATE scan_jobs SET offer = ? WHERE id = 'good'", ['Dental equipment leasing'])
  assert.equal(await readQueuedWebsiteApproval(db, scope.tenantId, 'good'), false)
  assert.equal((await db.get<{ n: number }>('SELECT count(*) AS n FROM audit_events'))?.n, 1)
})

test('real estimate, queue and readonly status handlers exercise website-review admission',()=>{
  const cwd=fileURLToPath(new URL('..',import.meta.url))
  const env={...process.env};delete env.NODE_TEST_CONTEXT
  const out=spawnSync(process.execPath,['--experimental-strip-types','--import','./test/helpers/net-fence.ts',
    '--loader','./test/helpers/scan-route-loader.mjs','--test','--test-reporter=tap',
    './test/helpers/website-profile-provenance-runtime.mts'],{cwd,env,encoding:'utf8',timeout:60_000})
  assert.equal(out.status,0,out.stdout+out.stderr)
  assert.match(out.stdout,/# pass 1\b/)
})
