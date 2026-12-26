import assert from 'node:assert/strict'
import test from 'node:test'
import { atsPostingRef, atsRecord, atsRecordUrl } from '../lib/sources/ats-posting.ts'

// Anonymized replay of two public Ashby records: the board's job URLs encode its space, and each listing has its own date.
const slug = 'Example%20Research'
const id = 'a0136724-891a-44e1-9e03-8c907b742d6c'
const siblingId = 'c6580884-d6eb-4670-a77f-294dde8ae68d'
const url = `https://jobs.ashbyhq.com/${slug}/${id}`
const withoutId = { jobUrl: url, title: 'Target role', isListed: true, publishedAt: '2026-12-08T20:12:08.156+00:00' }
const target = { id, ...withoutId }
const sibling = { id: siblingId, jobUrl: `https://jobs.ashbyhq.com/${slug}/${siblingId}`, title: 'Other role', isListed: true, publishedAt: '2026-11-20T22:01:46.073+00:00' }

test('#2738 a spaced Ashby slug addresses its board and keeps the selected posting’s published day', () => {
  const ref = atsPostingRef(`${url}/application?utm_source=careers`)
  assert.ok(ref)
  assert.equal(atsRecordUrl(ref), `https://api.ashbyhq.com/posting-api/job-board/${slug}`)
  const record = atsRecord({ jobs: [sibling, target] }, ref)
  assert.ok(record && record !== 'missing')
  assert.deepEqual([record.org, record.title, record.posted], ['Example Research', 'Target role', '2026-12-08'])
})

test('#2738 a spaced Ashby slug still needs a matching listed record', () => {
  const ref = atsPostingRef(url)
  assert.ok(ref)
  const matchingUrl = atsRecord({ jobs: [withoutId] }, ref)
  assert.ok(matchingUrl && matchingUrl !== 'missing')
  assert.equal(matchingUrl.title, target.title)
  for (const job of [
    { ...withoutId, jobUrl: url.replace(slug, 'Other%20Research') },
    { ...withoutId, jobUrl: url.replace('jobs.ashbyhq.com', 'jobs.ashbyhq.com.example.test') },
    { ...target, id: siblingId },
    { ...target, isListed: false },
  ]) assert.equal(atsRecord({ jobs: [job] }, ref), 'missing')
  assert.equal(atsRecord({ jobs: [{ ...target, isListed: undefined }] }, ref), null)
})

test('#2738 only an embedded space in a valid Ashby board path extends the posting grammar', () => {
  for (const malformed of [
    '%20Research', 'Example%20', 'Example%2520Research', 'Example%2FResearch', 'Example%5CResearch',
    'Example%09Research', 'Example%00Research', 'Example%3FResearch', 'Example%2', `${slug}/`,
  ]) assert.equal(atsPostingRef(`https://jobs.ashbyhq.com/${malformed}/${id}`), null, malformed)
  for (const invalid of [
    url.replace('jobs.ashbyhq.com', 'jobs.ashbyhq.com.example.test'),
    url.replace('https://', 'http://'),
    url.replace('https://', 'https://user@'),
    url.replace('jobs.ashbyhq.com', 'jobs.ashbyhq.com:444'),
    url.replace('/' + id, '/another-posting'),
    `${url}/apply`,
    `https://jobs.lever.co/${slug}/${id}`,
    `https://boards.greenhouse.io/${slug}/jobs/1234567`,
  ]) assert.equal(atsPostingRef(invalid), null, invalid)
})
