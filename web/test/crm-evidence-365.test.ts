import { test } from 'node:test'
import assert from 'node:assert/strict'
import { syncLead, type CrmLead, type PriorPush } from '../lib/crm/index.ts'

const initial = {
  id: 'release-lead', company: 'SQLite', name: '', contact: null,
  signal: 'SQLite Release 3.50.0 On 2025-05-29', source_url: 'https://sqlite.org/releaselog/3_50_0.html',
}
const newer = {
  ...initial, signal: 'SQLite Release 3.50.1 On 2025-06-06', source_url: 'https://sqlite.org/releaselog/3_50_1.html',
}

for (const provider of ['hubspot', 'pipedrive'] as const) {
  test(`#365 ${provider}: a second push updates only the dazl note on the original contact`, async () => {
    const hubspot = provider === 'hubspot'
    const contacts = new Map<string, Record<string, unknown>>()
    const notes = new Map<string, { contactId: string; body: string }>()
    const people = hubspot ? '/crm/v3/objects/contacts' : '/v1/persons'
    const activities = hubspot ? '/crm/v3/objects/notes' : '/v1/notes'
    const contactReply = (id: string, fields: Record<string, unknown>) => Response.json(hubspot
      ? { id, properties: fields, archived: false } : { success: true, data: { id: Number(id), ...fields, active_flag: true } })
    const hsNote = (id: string, body: string) => ({ id, properties: { hs_note_body: body } })
    const pdNotes = (contactId: string) => Array.from(notes, ([id, n]) => ({ id: Number(id), person_id: Number(n.contactId), content: n.body }))
      .filter(n => n.person_id === Number(contactId))
    let next = 60
    let noteWrites = 0
    let unreadable = false
    const transport: typeof fetch = async (target, options) => {
      const url = new URL(String(target)), method = options?.method ?? 'GET'
      const { pathname } = url
      assert.equal(url.origin, hubspot ? 'https://api.hubapi.com' : 'https://api.pipedrive.com')
      const body = options?.body ? JSON.parse(String(options.body)) : null
      if (pathname === people && method === 'POST') {
        const id = String(++next), fields = hubspot ? body.properties : body
        contacts.set(id, fields)
        return contactReply(id, fields)
      }
      if (pathname.startsWith(`${people}/`) && method === 'GET') {
        const id = pathname.slice(people.length + 1), fields = contacts.get(id)
        assert.ok(fields)
        return contactReply(id, fields)
      }
      if (hubspot && pathname.includes('/associations/notes')) {
        assert.equal(method, 'GET')
        if (unreadable) return new Response(null, { status: 503 })
        const id = pathname.split('/')[5]
        return Response.json({ results: pdNotes(id).map(n => ({ toObjectId: n.id })) })
      }
      if (hubspot && pathname === `${activities}/batch/read`) {
        assert.equal(method, 'POST')
        return Response.json({ status: 'COMPLETE', results: body.inputs.map(({ id }: { id: string }) => hsNote(id, notes.get(id)!.body)) })
      }
      if (!hubspot && pathname === activities && method === 'GET') {
        if (unreadable) return new Response(null, { status: 503 })
        return Response.json({ success: true, data: pdNotes(url.searchParams.get('person_id')!), additional_data: { pagination: { more_items_in_collection: false } } })
      }
      if (pathname === activities && method === 'POST') {
        const id = String(++next)
        const contactId = hubspot ? body.associations[0].to.id : String(body.person_id)
        if (hubspot) assert.equal(body.associations[0].types[0].associationTypeId, 202)
        assert.ok(contacts.has(contactId))
        const content = hubspot ? body.properties.hs_note_body : body.content
        notes.set(id, { contactId, body: content })
        noteWrites++
        return Response.json(hubspot ? hsNote(id, content) : { success: true, data: { id: Number(id), person_id: Number(contactId), content } })
      }
      if (pathname.startsWith(`${activities}/`) && method === (hubspot ? 'PATCH' : 'PUT')) {
        const id = pathname.slice(activities.length + 1), note = notes.get(id)
        assert.ok(note, 'only a note already attached to this contact is updated')
        note.body = hubspot ? body.properties.hs_note_body : body.content
        noteWrites++
        return Response.json(hubspot ? hsNote(id, note.body) : { success: true, data: { id: Number(id), person_id: Number(note.contactId), content: note.body } })
      }
      assert.fail(`Unexpected CRM call: ${method} ${pathname}`)
    }
    let pending = false
    const push = (lead: CrmLead, prior: PriorPush) => syncLead({ provider, key: 'dummy' }, lead,
      prior.state === 'none' ? prior : { ...prior, evidencePending: pending }, transport,
      { checkpoint: (_, state) => { if (state.evidencePending !== undefined) pending = state.evidencePending } })
    const first = await push(initial, { state: 'none' })
    assert.equal(first.result, 'created')
    assert.ok(first.externalId)
    const prior: PriorPush = { state: 'done', externalId: first.externalId, created: true, ageSeconds: 1 }
    const found = [...notes.entries()]
    assert.equal(found.length, 1, 'first push publishes evidence with the contact')
    const [noteId, note] = found[0]
    assert.equal(note.contactId, first.externalId)
    assert.ok(note.body.includes(initial.signal) && note.body.includes(initial.source_url))

    const edited = { ...contacts.get(first.externalId), ...(hubspot ? { company: 'Reviewed account', firstname: 'Reviewed account' } : { name: 'Reviewed account' }) }
    contacts.set(first.externalId, edited)
    notes.set('99', { contactId: first.externalId, body: '<p>Sales review: keep as entered.</p>' })
    const appended = '<p>Review at the next account meeting.</p>'
    note.body += appended
    const sourceChanged = { ...initial, source_url: newer.source_url }
    const second = await push(sourceChanged, prior)
    assert.deepEqual([second.result, second.externalId, contacts.size], ['updated', first.externalId, 1])
    assert.ok(notes.get(noteId)?.body.includes(newer.source_url))
    assert.ok(!notes.get(noteId)?.body.includes(initial.source_url))
    assert.ok(notes.get(noteId)?.body.endsWith(appended), 'the salesperson’s addition to the same note stays put')

    assert.equal((await push(newer, prior)).result, 'updated', 'the signal alone can change')
    assert.ok(notes.get(noteId)?.body.includes(newer.signal))
    assert.deepEqual(contacts.get(first.externalId), edited)
    assert.equal(notes.size, 2)
    assert.deepEqual(notes.get('99'), { contactId: first.externalId, body: '<p>Sales review: keep as entered.</p>' })
    assert.equal((await push(newer, prior)).result, 'already')
    assert.equal(noteWrites, 3, 'an unchanged replay does not add or rewrite a note')

    unreadable = true
    await assert.rejects(() => push(initial, prior), { keep: true, externalId: first.externalId })
    assert.deepEqual([contacts.size, notes.size, noteWrites], [1, 2, 3], 'an unreadable note list does not authorize another write')

    unreadable = false
    const editedEvidence = note.body.replace(newer.signal, 'Sales confirmed a different release')
    note.body = editedEvidence
    await assert.rejects(() => push(newer, prior), /was edited in the CRM/)
    assert.deepEqual([note.body, noteWrites], [editedEvidence, 3], 'an intact label is not proof of the evidence under it')
    console.log(`${provider}: one contact, same ID, one refreshed dazl note, no change to the salesperson’s contact fields or note`)
  })
}
