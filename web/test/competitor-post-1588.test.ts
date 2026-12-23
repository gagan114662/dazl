import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { verifiedCompetitorPost } from '../lib/linkedin-tasks/competitor-posts.ts'

const raw = readFileSync(new URL('./fixtures/linkedin-post-public-20260417.json', import.meta.url), 'utf8')
const post = JSON.parse(raw) as { '@id': string; author: { url: string } }
const target = post.author.url.replace('uk.linkedin.com', 'www.linkedin.com')

test('#1588 accepts only a confirmed author’s dated post within 30 days', () => {
  assert.deepEqual(verifiedCompetitorPost(post['@id'], [raw], [target], Date.parse('2026-04-18T10:20:24.959Z')), {
    url: post['@id'], published_at: '2026-04-17T10:20:24.959Z',
  })
  assert.equal(verifiedCompetitorPost(post['@id'], [raw], [target], Date.parse('2026-05-18T10:20:24.959Z')), null)
  assert.equal(verifiedCompetitorPost(post['@id'], [raw], [target], Date.parse('2026-04-16T10:20:24.959Z')), null)
  assert.equal(verifiedCompetitorPost(post['@id'], [raw], [], Date.parse('2026-04-18T10:20:24.959Z')), null)
})
