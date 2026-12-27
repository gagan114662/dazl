import assert from 'node:assert/strict'
import { register } from 'node:module'
import { setDb } from '../lib/db/client.ts'
// The issue gate discovers literal test() declarations, then checks the named results from both engines.
import { bothEngines as test } from './helpers/engines.ts'
import { setUser } from './helpers/tenant-route-db.ts'

register('./helpers/tenant-route-loader.mjs', import.meta.url)
const { NextRequest } = await import('next/server')
const { GET, POST } = await import('../app/api/outreach/inbox/route.ts')
const url = 'http://localhost/api/outreach/inbox'
const thread = 'existing-conversation'
const member = { id: 'team', business_name: 'Example workspace', actorId: 'rep-a', role: 'operator' } as const
const teammate = { ...member, actorId: 'rep-b' }
const outsider = { ...teammate, id: 'other', actorId: 'rep-c' }
const detail = (id = thread) => GET(new NextRequest(`${url}?thread_id=${encodeURIComponent(id)}`))
const change = (action: string, id = thread, origin = 'http://localhost') => POST(new NextRequest(url, {
  method: 'POST', headers: { origin, host: 'localhost', 'content-type': 'application/json' },
  body: JSON.stringify({ action, thread_id: id }),
}))

test('#2346 an Inbox claim identifies its holder to a teammate and only the holder releases it', async ({ db }) => {
  setDb(db)
  try {
    for (const [person, name] of [[member, 'Member A'], [teammate, 'Member B'], [outsider, 'Member C']] as const) {
      await db.run("INSERT INTO users (id,email,name,password_hash,salt) VALUES (?,?,?,'fixture','fixture')", [person.actorId, `${person.actorId}@example.test`, name])
      await db.run("INSERT INTO memberships (tenant_id,member_id,role,created_at) VALUES (?,?,'operator',1)", [person.id, person.actorId])
    }
    await db.run(`INSERT INTO inbound_messages (gmail_id,tenant_id,thread_id,from_email,excerpt,classification,received_at)
      VALUES ('captured-reply',?,?,'buyer@example.test','Could you send more details about the service?','other',1800000000)`, [member.id, thread])

    setUser(member)
    assert.equal((await change('claim')).status, 200, 'the signed-in member can claim an existing conversation')
    let opened = await (await detail()).json()
    assert.deepEqual(opened.claim, { name: 'Member A', mine: true })
    assert.equal(opened.can_claim, true)
    assert.equal(opened.messages[0].body, 'Could you send more details about the service?')

    setUser(teammate)
    assert.deepEqual((await (await detail()).json()).claim, { name: 'Member A', mine: false })
    assert.equal((await change('claim')).status, 409)
    assert.equal((await change('release')).status, 409)
    setUser({ ...teammate, role: 'viewer' })
    opened = await (await detail()).json()
    assert.equal(opened.can_claim, false)
    assert.deepEqual(opened.claim, { name: 'Member A', mine: false })
    assert.equal((await change('release')).status, 403)

    setUser(outsider)
    const foreign = await detail(), absent = await detail('absent-conversation')
    assert.equal(foreign.status, 404)
    assert.deepEqual(await foreign.json(), await absent.json())
    assert.equal((await change('claim')).status, 404)
    assert.equal((await change('release')).status, 404)
    await db.run(`INSERT INTO inbound_messages (gmail_id,tenant_id,thread_id,from_email,excerpt,classification,received_at)
      VALUES ('other-reply',?,?,'enquiry@example.test','When can we schedule a call?','other',1800000100)`, [outsider.id, thread])
    assert.equal((await (await detail()).json()).claim, null)
    assert.equal((await change('claim')).status, 200)
    assert.deepEqual((await (await detail()).json()).claim, { name: 'Member C', mine: true })

    setUser(member)
    assert.equal((await change('release', thread, 'https://other.example.test')).status, 400)
    assert.deepEqual((await (await detail()).json()).claim, { name: 'Member A', mine: true })
    assert.equal((await change('release')).status, 200)
    setUser(teammate)
    assert.equal((await (await detail()).json()).claim, null)
    assert.equal((await change('claim')).status, 200)
    await db.run('DELETE FROM memberships WHERE tenant_id = ? AND member_id = ?', [teammate.id, teammate.actorId])
    setUser(member)
    assert.equal((await (await detail()).json()).claim, null, 'a former member no longer holds the conversation')
  } finally { setUser(null); setDb(null) }
})
