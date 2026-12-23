import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { verifiedCompetitorPost } from '../lib/linkedin-tasks/competitor-posts.ts'

const raw = readFileSync(new URL('./fixtures/linkedin-post-synthetic.json', import.meta.url), 'utf8')
const post = JSON.parse(raw) as { '@id': string; author: { url: string } }
const target = post.author.url.replace('uk.linkedin.com', 'www.linkedin.com') + '/'

test('#1588 accepts only a confirmed author’s dated post within 30 days', () => {
  assert.deepEqual(verifiedCompetitorPost(post['@id'], [raw], [target], Date.parse('2026-04-18T10:20:24.959Z')), {
    url: post['@id'], published_at: '2026-04-17T10:20:24.959Z', competitor: target,
  })
  assert.equal(verifiedCompetitorPost(post['@id'], [raw], [target], Date.parse('2026-05-18T10:20:24.959Z')), null)
  assert.equal(verifiedCompetitorPost(post['@id'], [raw], [target], Date.parse('2026-04-16T10:20:24.959Z')), null)
  assert.equal(verifiedCompetitorPost(post['@id'], [raw], [], Date.parse('2026-04-18T10:20:24.959Z')), null)
  assert.equal(verifiedCompetitorPost(post['@id'], [raw], ['https://www.linkedin.com/in/another-author/'], Date.parse('2026-04-18T10:20:24.959Z')), null)
})

// A company page's post as dazl's reader got it in production (anonymised): its JSON-LD names the author without a link, so only
// the post's own address can say whose it is.
const read = JSON.parse(readFileSync(new URL('./fixtures/lead-dates-2250/funding-post.json', import.meta.url), 'utf8')) as { url: string; blocks: string[] }
const author = new URL(read.url).pathname.split('/')[2].split('_')[0]

test('#1588 a company page’s post whose author has no link is its page’s when the post address names that page', () => {
  const day = Date.parse('2026-05-06T00:00:00Z')
  assert.deepEqual(verifiedCompetitorPost(read.url, read.blocks, [`https://www.linkedin.com/company/${author}/`], day), {
    url: read.url, published_at: '2026-05-04T19:45:40.275Z', competitor: `https://www.linkedin.com/company/${author}/`,
  })
  assert.equal(verifiedCompetitorPost(read.url, read.blocks, [`https://www.linkedin.com/in/${author}/`], day), null, 'a company author is never a person target')
  assert.equal(verifiedCompetitorPost(read.url, read.blocks, ['https://www.linkedin.com/company/another-page/'], day), null)
  // Review of #1588: an address that names the target but is not the post the page describes proves nothing.
  assert.equal(verifiedCompetitorPost(`https://www.linkedin.com/posts/${author}_another-topic-activity-7400000000000000002-AbCd`, read.blocks, [`https://www.linkedin.com/company/${author}/`], day), null, 'the page is another post')
  const byPerson = read.blocks.map(b => { const v = JSON.parse(b) as { author: object }; return JSON.stringify({ ...v, author: { ...v.author, '@type': 'Person' } }) })
  assert.equal(verifiedCompetitorPost(read.url, byPerson, [`https://www.linkedin.com/company/${author}/`], day), null, 'a person author is never a company target')
})
