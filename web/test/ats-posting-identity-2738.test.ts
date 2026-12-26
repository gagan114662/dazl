import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { buyerNavigationLinks } from '../lib/scan/fetch-page.ts'
import { boardRoles } from '../lib/sources/ats-board-api.ts'
import { atsPostingRef, atsRecord } from '../lib/sources/ats-posting.ts'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/research-ats-boards.json', import.meta.url), 'utf8')) as {
  ashby: { token: string; body: { jobs: { id?: string; jobUrl: string; applyUrl: string }[] } }
}
const { token, body: { jobs: [posting, sibling] } } = fixture.ashby
const withBoard = (url: string, board: string) => url.replace(`/${token}/`, `/${board}/`)

test('#2738 a fallback posting URL must match the board without rewriting whitespace', () => {
  const detail = withBoard(posting.jobUrl, 'Expressable%20Careers')
  const ref = atsPostingRef(detail)
  assert.ok(ref)

  const jobs = [{ ...posting, id: undefined, jobUrl: detail }]
  const exact = atsRecord({ jobs }, ref)
  assert.ok(exact && exact !== 'missing')
  assert.equal(exact.posted, '2026-10-20')

  for (const board of ['Expressable  Careers', 'Expressable\tCareers']) {
    const jobUrl = withBoard(posting.jobUrl, board)
    assert.equal(atsRecord({ jobs: [{ ...jobs[0], jobUrl }] }, ref), 'missing')
  }
})

test('#2738 Ashby board inventory preserves the posting URL as supplied', () => {
  const jobUrl = withBoard(posting.jobUrl, 'Expressable  Careers')
  const urls = [jobUrl, `${jobUrl}?source=Careers `]
  const supplied = { jobs: urls.map(url => ({ ...posting, jobUrl: url })) }
  const roles = boardRoles({ ats: 'ashby', token: 'Expressable  Careers' }, supplied)
  assert.deepEqual(roles?.map(role => role.url), urls)
})

test('#2738 a directory links to Ashby only when the detail and application identify the same posting', () => {
  const detail = withBoard(posting.jobUrl, 'Expressable%20Careers')
  const listing = 'https://public.example/jobs/12345-team-coordinator'
  const links = (applyUrl: string) => `<a href="${detail}">View posting</a><a href="${applyUrl}">Apply</a>`
  assert.deepEqual(buyerNavigationLinks(links(withBoard(posting.applyUrl, 'Expressable%20Careers')), listing), [detail])
  assert.deepEqual(buyerNavigationLinks(links(withBoard(sibling.applyUrl, 'Expressable%20Careers')), listing), [])
  assert.deepEqual(buyerNavigationLinks(links(withBoard(posting.applyUrl, 'Other%20Careers')), listing), [])
})
