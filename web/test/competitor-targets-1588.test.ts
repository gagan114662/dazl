import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { competitorSearchBrief, competitorTarget, competitorTargets, savedCompetitorTargets } from '../lib/linkedin-tasks/competitor-targets.ts'

const page = readFileSync(new URL('./fixtures/buyer-pages/upguard.com-about.html', import.meta.url), 'utf8')
const company = page.match(/https:\/\/(?:www\.)?linkedin\.com\/company\/[A-Za-z0-9_%.-]+\/?/i)?.[0]
const person = page.match(/https:\/\/(?:www\.)?linkedin\.com\/in\/[A-Za-z0-9_%.-]+\/?/i)?.[0]

test('#1588 accepts company and person profiles, not unrelated URLs', () => {
  assert.ok(company)
  assert.ok(person)
  const expected = (url: string) => {
    const path = new URL(url).pathname.replace(/\/$/, '').toLowerCase()
    return `https://www.linkedin.com${path}/`
  }
  assert.equal(competitorTarget(company), expected(company))
  assert.equal(competitorTarget(person), expected(person))
  assert.deepEqual(competitorTargets([company, `${company}?utm_source=share`, person]), { targets: [expected(company), expected(person)] })
  const saved = savedCompetitorTargets({ competitor_targets: [company, person] })
  assert.deepEqual(saved, [expected(company), expected(person)])
  const brief = competitorSearchBrief(saved)
  assert.ok(brief.includes(expected(company)))
  assert.ok(brief.includes(expected(person)))
  assert.ok(brief.includes('last 30 days'))
  assert.equal(competitorSearchBrief([]), '')
  assert.deepEqual(savedCompetitorTargets({ competitor_targets: [company, 'https://example.com/'] }), [])
  const source = JSON.parse(readFileSync(new URL('./fixtures/349-revnu-source.json', import.meta.url), 'utf8')) as { url: string }
  assert.equal(competitorTarget(source.url), null)
  assert.deepEqual(competitorTargets([company, source.url]), { error: 'invalid_target' })
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/qualification-semantic/nettle-real-response.json', import.meta.url), 'utf8')) as { input: { pages: { url: string }[] } }
  const post = recorded.input.pages.find(p => p.url.includes('linkedin.com/posts/'))?.url
  assert.ok(post)
  assert.equal(competitorTarget(post), null)
  const profiles = [...new Set([...page.matchAll(/https:\/\/(?:www\.)?linkedin\.com\/in\/[A-Za-z0-9_%.-]+\/?/gi)].map(m => m[0]))]
  assert.ok(profiles.length >= 5)
  assert.deepEqual(competitorTargets([company, ...profiles.slice(0, 5)]), { error: 'too_many_targets' })
})
