import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { engagementComment } from '../lib/linkedin-tasks/limits.ts'

const recorded = JSON.parse(readFileSync(new URL('./fixtures/qualification-semantic/nettle-real-response.json', import.meta.url), 'utf8')) as { input: { pages: { url: string; text: string }[] } }

test('#1588 keeps a recorded commenter’s own words as evidence', () => {
  const page = recorded.input.pages.find(p => p.url.includes('linkedin.com/posts/'))
  assert.ok(page)
  const comment = page.text.match(/Token optimization is genuinely valuable[^]*?Like Reply/)?.[0].replace(/ Like Reply$/, '')
  assert.ok(comment)
  assert.equal(engagementComment(comment), "Token optimization is genuinely valuable—most assume more data improves outputs, but you've shown AI degrades with noise. This practical insight shapes how I build systems that work without added complexity.")
  assert.equal(engagementComment(null), '')
})
