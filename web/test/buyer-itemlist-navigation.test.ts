import assert from 'node:assert/strict'
import test from 'node:test'
import type { CheckedLead } from '../lib/discover/check.ts'
import { buyerJobLinks, buyerNavigationLinks, htmlToText } from '../lib/scan/fetch-page.ts'
import { promptLedger, researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { seenPage } from '../lib/search/hermes-search.ts'

const employer = 'Northwind Studios'
const directory = 'https://board.example/company/northwind-studios'
const job = 'https://board.example/job/team-coordinator-northwind-studios-123'
const next = 'https://board.example/job/studio-manager-northwind-studios-456'
const title = 'Team Coordinator'
const item = (url: string, name = title) => ({ '@type': 'ListItem', url, name })
const list = (...items: unknown[]) => JSON.stringify({ '@type': 'ItemList', itemListElement: items })
const block = list(item(job), item(next, 'Studio Manager'))
const html = `<title>${employer} careers</title>
  <p>${title} at ${employer} 2 positions</p><p>Studio Manager at ${employer}</p>
  <script type="application/ld+json">${block}</script>`
const listing = seenPage(directory, {
  ...htmlToText(html), navigation_links: buyerNavigationLinks(html, directory), retrievedAt: 1,
})
const links = (page = listing, patterns: RegExp[] = [], company = employer) =>
  promptLedger([page], page.url, [], null, patterns, company)[0].navigation_links

test('a board can suggest a few same-host posting details without adding automatic crawl targets', () => {
  assert.deepEqual(listing.navigation_links, [])
  assert.deepEqual(links(), [job, next])
  assert.deepEqual(links(listing, [/studio manager/i]), [next])
  assert.deepEqual(links(listing, [/unrelated/i]), [])
  const team = 'https://board.example/team'
  const page = { ...listing, navigation_links: [team] }
  assert.deepEqual(links(page), [team, job, next])
  assert.deepEqual(links(page, [/coordinator/i]), [job, team])
  assert.deepEqual(page.navigation_links, [team])
  const crowded = { ...listing, navigation_links: Array.from({ length: 24 }, (_, i) => team + '/' + i) }
  const short = promptLedger([crowded], team, [], null, [], employer)[0].navigation_links
  assert.equal(short?.length, 8)
  assert.deepEqual(short?.slice(5, 7), [job, next])
  assert.equal(seenPage(directory, { ...htmlToText(html), retrievedAt: 1 }).job_links, undefined)
})

test('never use the listing alone to associate another employer, title or host with the buyer', () => {
  assert.deepEqual(links(listing, [], 'Elsewhere'), [])
  assert.deepEqual(links(listing, [], 'Northwind'), [])
  assert.deepEqual(links(listing, [], 'Studios'), [])
  assert.deepEqual(links({ ...listing, title: 'Other careers' }), [])
  assert.deepEqual(links({ ...listing, title: employer + ' International careers' }), [])
  assert.deepEqual(links({ ...listing, text: title + ' at ' + employer + ' International' }), [])
  assert.deepEqual(links({ ...listing, text: 'Northwind Studios. Team Coordinator at Elsewhere.' }), [])
  assert.deepEqual(links({ ...listing, url: 'https://other.example/company' }), [])
  for (const url of [job.replace('northwind', 'elsewhere'), job.replace('coordinator', 'designer'),
    job.replace('studios-', 'studios-international-'), job.replace('/job/', '/job/assistant-')]) {
    assert.deepEqual(links({ ...listing, job_links: [{ url, title }] }), [])
  }
})

test('job navigation accepts only literal bounded ItemList detail URLs', () => {
  const unsafe = [
    job.replace('https:', 'http:'), job.replace('board.', 'other.'), job.replace('board.', 'user@board.'),
    job.replace('example/', 'example:8443/'), job + '?redirect=elsewhere', job + '#apply',
    job.replace('/job/', '/job/../job/'), job + '%2Fapply', job + '/apply', '/job/relative',
    'https://board.example/jobs/', 'https://board.example/help', 'javascript:void(0)',
  ]
  assert.deepEqual(buyerJobLinks([
    'invalid ItemList', block.replace('ItemList', 'BreadcrumbList'),
    list(null, { ...item(job), '@type': 'Thing' }, ...unsafe.map(url => item(url))),
  ], directory), [])
  const many = list(item(job), item(job), ...Array.from({ length: 30 }, (_, index) => item(job + index)))
  assert.deepEqual(buyerJobLinks([many], directory).map(x => x.url), [job, job + '0', job + '1'])
})

test('initial and later listings show the same links without reading or dating an unrequested detail', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }))
  const homepage = 'https://northwind.example/'
  for (const initial of [true, false]) {
    const reads: string[] = []
    const seed = { company: employer, evidence_url: initial ? directory : homepage, signal: title,
      proof: 'listed', confidence: 'medium', why: 'Check a vacancy.' } as CheckedLead
    const prompts: string[] = []
    const result = await researchBuyer(seed, { roles: [], location: '', offer: null }, {
      initialEvidence: initial ? [listing] : [{ url: homepage, text: employer, title: employer, page_age: null }],
      read: async url => { reads.push(url); return url === directory ? listing : null },
      ask: async prompt => {
        prompts.push(prompt)
        if (!initial && prompts.length === 1) return { action: 'read', url: directory }
        return null
      },
      mx: async () => false, search: async () => [], publish: async () => {},
    })
    assert.deepEqual(reads, initial ? [] : [directory])
    assert.ok(prompts.at(-1)?.includes(JSON.stringify([job, next])))
    assert.equal(result.date_on_page ?? false, false)
    assert.notEqual(result.proof, 'confirmed')
  }
})

test('one original public posting paired with its application link can be inspected without following the form', () => {
  const id = 'b9ce7240-a208-4fff-882c-cb9ad3c4774e'
  const board = 'https://public.example/jobs/12345-team-coordinator'
  for (const [host, form] of [['jobs.lever.co','apply'], ['jobs.ashbyhq.com','application']]) {
    const detail = 'https://' + host + '/northwind/' + id
    const link = (url:string) => '<a href="' + url + '">Source</a>'
    const apply = link(detail + '/' + form)
    const publicLink = link(detail)
    const html = apply + publicLink + apply
    const shown = buyerNavigationLinks(html, board)
    assert.deepEqual(shown, [detail])
    assert.deepEqual(buyerNavigationLinks(html, directory), [])
    for (const invalid of [apply, publicLink, apply + link(detail + '?other=1'), apply + link(detail + '#a'),
      apply + link(detail.replace('northwind','unrelated')), apply + link(detail.replace('https://','https://me@')),
      apply + link(detail.replace('northwind', 'p/../northwind')), apply + link(detail.replace(host,host+'.example')),
      html + link(detail.replace('northwind','unrelated')), '<script>' + html + '</script>',
      '<!--' + html + '-->', apply + link(detail.replace('northwind','/northwind')),
    ]) assert.deepEqual(buyerNavigationLinks(invalid,board),[])
  }
})
