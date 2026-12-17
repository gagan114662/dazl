import assert from 'node:assert/strict'
import test from 'node:test'
import type { DiscoveredLead } from '../lib/discover/agent.ts'
import { enrichLeads } from '../lib/discover/enrich.ts'
import { sseEvents, sseResponse } from './helpers/claude-sse.ts'

const lead: DiscoveredLead = {
  company: 'Cedar Dental', domain: 'cedar.example', signal: 'Hiring', signal_date: null,
  evidence_url: 'https://cedar.example/jobs', evidence_quote: null, person: null, title: null,
  person_source_url: null, linkedin_url: null, email: null, email_source_url: null,
  confidence: 'high', why: '',
}
const team = 'https://cedar.example/team'
const registry = 'https://registry.example/cedar'
const name = 'Dana Ruiz'
const title = 'Practice Manager'
const email = 'dana@cedar.example'
const personText = 'Dana Ruiz, Practice Manager at Cedar Dental.'
const page = (url: string, data: string) => ({
  type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_fixture',
  content: { type: 'web_fetch_result', url, content: { source: { type: 'text', data } } },
})
async function lookup(overrides = {}, sources = [page(team, `${personText} ${email}`)], original = lead) {
  const fetch: typeof globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).hostname, 'api.anthropic.com')
    assert.equal(JSON.parse(String(init?.body)).model, 'claude-haiku-5-5')
    return sseResponse(sseEvents({
      id: 'msg_fixture', model: 'claude-haiku-5-5', stop_reason: 'end_turn',
      content: [...sources, { type: 'text', text: JSON.stringify({
        domain: lead.domain, person: name, title, person_source_url: team,
        email, email_source_url: team, ...overrides,
      }) }],
      usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 1 } },
    }))
  }
  const result = await enrichLeads([original], {}, { apiKey: 'fixture-only', fetch })
  assert.equal(result.accountingUncertain, false)
  return { ...result.leads[0], enriched: result.enriched }
}

test('S3 keeps a named local manager and their own-site address with separate public sources', async () => {
  const result = await lookup({ person_source_url: registry }, [page(registry, personText), page(team, `${personText} ${email}`)])
  assert.deepEqual([result.person, result.title, result.person_source_url, result.email, result.email_source_url],
    [name, title, registry, email, team])
})

for (const [label, proposal, sources] of [
  ['a role inbox', { email: 'office@cedar.example' }, [page(team, `${personText} office@cedar.example`)]],
  ['a group mailbox', { email: 'founders@cedar.example' }, [page(team, `${personText} founders@cedar.example`)]],
  ['an off-domain consumer mailbox', { email: 'dana@gmail.com' }, [page(team, `${personText} dana@gmail.com`)]],
  ['an off-domain address not beside the name', { email: 'dana@other.example' }, [page(team, `${personText} ${'Our clinic serves the whole valley. '.repeat(10)}dana@other.example`)]],
  ['an address at the company domain on a registry, not beside the name', { email_source_url: registry }, [page(team, personText), page(registry, `${personText} ${'Listed under dental clinics in the region. '.repeat(10)}${email}`)]],
  ['an address missing from the fetched page', {}, [page(team, personText)]],
  ['a different person’s address', {}, [page(team, `${personText}\n\nAnother Person: ${email}`)]],
] as const) {
  test(`S3 refuses ${label} while keeping the proven name`, async () => {
    const result = await lookup(proposal, [...sources])
    assert.deepEqual([result.person, result.email, result.email_source_url], [name, null, null])
  })
}

// Owner decisions after this file was written: 7193565d (an address on another business domain counts when the company's own
// page prints it right beside the person's name; never a consumer mailbox) and a385ee53 (a named person's address at the
// company's own domain counts on another page when it stands right beside their name and carries it).
for (const [label, proposal, sources, address, source] of [
  ['an off-domain business address printed beside the name on the company\'s own page', { email: 'dana@other.example' }, [page(team, `${personText} dana@other.example`)], 'dana@other.example', team],
  ['an own-domain address printed beside the name on a registry', { email_source_url: registry }, [page(team, personText), page(registry, `${personText} ${email}`)], email, registry],
] as const) {
  test(`S3 keeps ${label}`, async () => {
    const result = await lookup(proposal, [...sources])
    assert.deepEqual([result.person, result.email, result.email_source_url], [name, address, source])
  })
}

test('S3 does not attach an address for another person to the existing buyer', async () => {
  const result = await lookup({}, undefined, { ...lead, person: 'Morgan Lee', title, person_source_url: team })
  assert.deepEqual([result.person, result.email], ['Morgan Lee', null])
})

test('S3 does not accept a proposed domain from a same-name person at an unrelated business', async () => {
  const result = await lookup({}, [page(team, `Dana Ruiz, Practice Manager at Fir Dental. ${email}`)], {
    ...lead, domain: null, evidence_url: 'https://news.example/clinic',
  })
  assert.deepEqual([result.person, result.email], [null, null])
})

test('S3 needs the registry to tie the person to this business in the same entry', async () => {
  const result = await lookup({ person_source_url: registry }, [
    page(registry, 'Cedar Dental: Taylor Kay, Dentist.\n\nFir Dental: Dana Ruiz, Practice Manager.'),
    page(team, `${personText} ${email}`),
  ])
  // Owner decision 2026-12-11: the registry entry still ties nobody to this business, so no role is taken from it. The company's
  // own team page prints this person's name and own-name address, which makes a contact with the role left blank.
  assert.deepEqual([result.person, result.title, result.email], [name, null, email])
  const noOwnSite = await lookup({ person_source_url: registry, email_source_url: registry }, [
    page(registry, `Cedar Dental: Taylor Kay, Dentist.\n\nFir Dental: Dana Ruiz, Practice Manager. ${email}`),
  ])
  assert.deepEqual([noOwnSite.person, noOwnSite.email], [null, null], 'a registry alone never ties the person or the address')
})

test('S3 reads a long single-line team page and keeps only the matching person’s address', async () => {
  const teamLine = [
    'About our team. '.repeat(150),
    'Avery Chen, Dentist: avery@cedar.example.',
    'Taylor Kay, Dentist: taylor@cedar.example.',
    'Dana Ruiz, Practice Manager: DANA@CEDAR.EXAMPLE.',
    'Morgan Lee, Dentist: morgan@cedar.example.',
    'Robin Shah, Owner: robin@cedar.example.',
  ].join(' ')
  assert.ok(teamLine.length > 2_000)
  const sources = [page(team, teamLine)]
  const kept = await lookup({ email: 'Dana@Cedar.example' }, sources)
  assert.deepEqual([kept.person, kept.title, kept.email], [name, title, email])
  const neighbour = await lookup({ email: 'morgan@cedar.example' }, sources)
  assert.deepEqual([neighbour.person, neighbour.email], [name, null])
})

test('S3 refuses the only published address when the neighboring dentist owns it', async () => {
  const neighboringAddress = 'morgan@cedar.example'
  const result = await lookup({ email: neighboringAddress }, [
    page(team, 'Dana Ruiz, Practice Manager. Morgan Lee, Dentist: ' + neighboringAddress),
  ])
  assert.deepEqual([result.person, result.email, result.email_source_url], [name, null, null])
})

for (const mailbox of ['drruiz', 'dr.ruiz']) {
  test(`S3 keeps a named dentist's published ${mailbox} address`, async () => {
    const address = `${mailbox}@cedar.example`
    const result = await lookup({ title: 'Dentist', email: address }, [
      page(team, `Dana Ruiz, Dentist at Cedar Dental. ${address}`),
    ])
    assert.deepEqual([result.person, result.email, result.email_source_url], [name, address, team])
  })
}

test('S3 refuses a same-surname dentist mailbox for a practice manager', async () => {
  const address = 'drruiz@cedar.example'
  const result = await lookup({ email: address }, [
    page(team, `Dana Ruiz, Practice Manager. Dr. Luis Ruiz, Dentist: ${address}`),
  ])
  assert.deepEqual([result.person, result.email, result.email_source_url], [name, null, null])
})

test('S3 keeps a published name-matched mailbox with a numeric suffix', async () => {
  const address = 'dana.ruiz2@cedar.example'
  const result = await lookup({ email: address }, [page(team, `${personText} ${address}`)])
  assert.deepEqual([result.person, result.email, result.email_source_url], [name, address, team])
})

test('S3 counts a verified email added to a buyer who was already named', async () => {
  const result = await lookup({}, undefined, { ...lead, person: name, title, person_source_url: team })
  assert.equal(result.email, email)
  assert.equal(result.enriched, 1)
})

test('#2251 a first-name mailbox printed under a teammate with the same first name is not the buyer’s', async () => {
  const result = await lookup({}, [page(team, 'Dana Ruiz, Practice Manager. Dana Lee, Accountant: dana@cedar.example')])
  assert.deepEqual([result.person, result.email, result.email_source_url], [name, null, null])
})

test('#2251 a same-name coworker with a separate address does not block the directly attributed buyer', async () => {
  const result = await lookup({}, [page(team, 'Dana Lee, Accountant: dana.lee@cedar.example. Dana Ruiz, Practice Manager: dana@cedar.example')])
  assert.deepEqual([result.person, result.email, result.email_source_url], [name, email, team])
})
