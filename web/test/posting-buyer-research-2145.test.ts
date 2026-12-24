import assert from 'node:assert/strict'
import test from 'node:test'
import type { SeenPage } from '../lib/discover/agent.ts'
import type { CheckedLead } from '../lib/discover/check.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

// Fictional employer. The posting proves the vacancy and the day. A different
// page may prove a person or a mailbox, never a replacement date for the event.
const day = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10)
const company = 'Clearbrook Design'
const domain = 'clearbrookdesign.example', home = 'https://' + domain + '/', team = home + 'team'
const posting = 'https://vacancies.example/jobs/213/design-coordinator'
const signal = company + ' is hiring a design coordinator in Kingston.'
const person = 'Dana Ruiz', title = 'Managing Director', address = 'dana.ruiz@' + domain
const contact = person + ', ' + title + ' ' + address
const context = { location: 'Kingston', offer: 'Training', roles: [title] }

test.beforeEach(t => {
  // checkLead can ask for posting metadata. No live site or mailbox is contacted.
  assert.ok('mock' in t)
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }))
})

async function run(options: {
  named: boolean; homeText?: string; teamText?: string; discovery?: boolean; proposedEmail?: string
  undated?: boolean; rival?: boolean; untrustedLink?: boolean; emailSource?: string
}) {
  const quote = options.undated ? signal : 'Posted ' + day + '. ' + signal
  const board: SeenPage = { url: posting, title: 'Design coordinator vacancy', page_age: null,
    text: quote + (options.named ? ' ' + person + ', ' + title + ' at ' + company + '.' : '') }
  const site: SeenPage = { url: home, title: company, page_age: null,
    text: options.homeText ?? company + ' has a studio in Kingston.',
    navigation_links: options.teamText ? [options.untrustedLink ? 'https://another.example/team' : team] : [] }
  const staff: SeenPage = { url: team, title: company + ' team', page_age: null, text: options.teamText ?? null }
  const seed = { company, domain: null, person: null, title: null, email: null, signal,
    evidence_url: posting, proof: 'listed', confidence: 'medium' } as CheckedLead
  const record = {
    domain: options.discovery ? null : domain, evidence_url: posting, signal, evidence_quote: signal,
    signal_date: options.undated ? null : day, competitive_relation: options.rival ? 'same_category' : 'end_buyer',
    status: 'not_publicly_found', ...(options.named ? { person, title, person_source_url: posting } : {}),
    ...(options.proposedEmail ? { email: options.proposedEmail, email_source_url: options.emailSource ?? posting } : {}),
  }
  const reads: string[] = [], queries: string[][] = [], prompts: string[] = []
  const result = await researchBuyer(seed, context, {
    initialEvidence: options.discovery ? [] : [site],
    read: async url => { reads.push(url); return [board, site, staff].find(p => p.url === url) ?? null },
    search: async q => {
      queries.push(q)
      return q.includes('"' + company + '" Kingston') ? [{ ...site, text: null }] : []
    },
    ask: async prompt => {
      prompts.push(prompt)
      if (!options.named && prompt.includes(address) && prompt.includes(person) && prompt.includes(home)) {
        return { action: 'finish', record: { ...record, domain, person, title, person_source_url: home, email: address, email_source_url: home } }
      }
      return { action: 'finish', record }
    },
    mx: async () => true, publish: () => {},
  })
  return { result, reads, queries, prompts }
}

test('#2145 #2251 an employer website already read for a dated posting can lead to the named buyer’s printed mailbox', async () => {
  const { result, reads, queries, prompts } = await run({ named: true, teamText: company + '. ' + contact })
  assert.equal(result.proof, 'confirmed')
  assert.equal(result.date, day)
  assert.equal(result.person, person)
  assert.equal(result.title, title)
  assert.equal(result.email, address)
  assert.equal(result.email_source_url, team)
  assert.equal(result.person_source_url, posting)
  assert.equal(result.evidence_url, posting)
  assert.equal(result.evidence_quote, signal)
  assert.deepEqual(reads, [posting, team])
  assert.equal(prompts.length, 1)
  assert.deepEqual(queries, [], 'a verified route needs no profile search')
})

test('#2145 an employer discovered from a dated board posting can publish its buyer on the homepage alone', async () => {
  const { result, reads, queries, prompts } = await run({ named: false, discovery: true, homeText: company + ' in Kingston. ' + contact })
  assert.equal(result.proof, 'confirmed')
  assert.equal(result.date, day)
  assert.equal(result.domain, domain)
  assert.deepEqual(reads, [posting, home])
  assert.equal(result.person, person)
  assert.equal(result.email, address)
  assert.equal(result.email_source_url, home)
  assert.equal(result.evidence_url, posting)
  assert.equal(result.evidence_quote, signal)
  assert.equal(queries.length, 1)
  assert.equal(prompts.length, 2)
})

test('#2251 a posting name never borrows a shared address or a colleague’s mailbox from the employer', async () => {
  for (const text of [
    person + ', ' + title + ' team@' + domain,
    'Daniel Ruiz, Partner ' + address,
    person + ', ' + title + '. Send your resume to recruitment@' + domain,
    person + ', ' + title + ' dana.ruiz@another.example',
    contact + ' or ruiz.dana@' + domain,
  ]) {
    const { result, reads, prompts } = await run({ named: true, teamText: company + '. ' + text })
    assert.equal(result.person, person)
    assert.equal(result.date, day)
    assert.ok(reads.includes(team))
    assert.equal(result.email ?? null, null, text)
    assert.equal(result.likely_email ?? null, null, 'do not infer an address from this extra lookup')
    assert.equal(prompts.length, 1)
  }
})

test('#2145 the named buyer pass skips unrelated sites, rejected addresses and postings without proven dates', async () => {
  for (const option of [{ untrustedLink: true }, { undated: true }, { proposedEmail: 'other@' + domain }, { rival: true }]) {
    const { reads, result } = await run({ named: true, teamText: company + '. ' + contact, ...option })
    assert.deepEqual(reads, [posting])
    assert.equal(result.email ?? null, null)
    if ('undated' in option) assert.equal(result.date ?? null, null)
    if ('rival' in option) assert.notEqual(result.proof, 'confirmed')
  }
})

test('#2145 a generic mailbox, an unrelated role or another domain does not spend another research turn', async () => {
  for (const text of [person + ', ' + title + ' info@' + domain, person + ', Illustrator ' + address, person + ', ' + title + ' dana.ruiz@another.example']) {
    const { result, reads, prompts } = await run({ named: false, discovery: true, homeText: company + ' in Kingston. ' + text })
    assert.deepEqual(reads, [posting, home])
    assert.equal(prompts.length, 1)
    assert.equal(result.person ?? null, null)
    assert.equal(result.email ?? null, null)
    assert.equal(result.date, day)
  }
})

test('#2251 a job application or press contact never becomes a recovered sales mailbox', async () => {
  for (const prefix of ['Send your CV to ', 'For press inquiries contact ']) {
    const text = company + '. ' + prefix + contact
    const { result } = await run({ named: true, teamText: text })
    assert.equal(result.person, person)
    assert.equal(result.email ?? null, null)
    assert.equal(result.likely_email ?? null, null)
    assert.equal(result.date, day)
    const explicit = await run({ named: true, homeText: text, proposedEmail: address, emailSource: home })
    assert.equal(explicit.result.person, person)
    assert.equal(explicit.result.email ?? null, null)
    assert.equal(explicit.result.likely_email ?? null, null, 'an MX record cannot change the stated purpose')
    const homepage = await run({ named: false, discovery: true, homeText: text })
    assert.equal(homepage.prompts.length, 1)
    assert.equal(homepage.result.email ?? null, null)
  }
})
