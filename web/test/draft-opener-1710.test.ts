// #1710, what still failed on main 22fd9c13. The opener pasted any saved line into "I saw that on <day>, ...", so a headline, a
// heading or the publisher's own "we" came out broken; a lead found by today's search (event kinds funding, expansion, launch,
// contract, other) lost its dated reason altogether when the line was a headline, because only the old kind "news" was read; a job
// board's chrome was pasted as the role; and nothing said why the dated event had anything to do with the email.
// The wordings are the shapes recorded in the issue from drafts on dazl.ai, with company, people and places replaced.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { composeDraftCopy } from '../lib/outreach/draft-copy.ts'
import { linkedinStepText } from '../lib/outreach/linkedin-steps.ts'

const lead = (over: Record<string, unknown> = {}) => ({
  name: 'Bea Ross', company: 'Cedar Studio', confidence: 85, signal: 'Moving its head office', signal_kind: 'expansion',
  event_date: '2025-10-30', event_date_proof: 'page_bound', evidence_excerpt: '', ...over,
})
const body = (over: Record<string, unknown>, offer = 'HR software (SaaS) in the UK') => composeDraftCopy(lead(over), 'Northstar', offer).body
const opener = (over: Record<string, unknown>) => body(over).split('\n\n')[1]

test('#1710 a planned-move headline on a lead from the current search keeps its dated reason', () => {
  for (const signal_kind of ['funding', 'expansion', 'launch', 'contract']) {
    assert.equal(opener({ signal_kind, evidence_excerpt: 'Cedar Studio to Move Leeds Headquarters to Riverside at the End of 2026' }), 'I saw the October 30, 2025 news about Cedar Studio.')
  }
  // With no event kind saved, the dated page is not called news.
  for (const signal_kind of [null, 'other']) {
    assert.equal(opener({ signal_kind, evidence_excerpt: 'Cedar Studio to Move Leeds Headquarters to Riverside' }), 'I saw the October 30, 2025 update about Cedar Studio.')
  }
})

test('#1710 a headline or a heading is never run on as a sentence', () => {
  for (const evidence_excerpt of [
    'Cedar Studio Opens Second Office in Leeds', 'Cedar Studio opens second office in Leeds', 'Cedar Studio Opened Its Second Office in Leeds',
    'CEDAR STUDIO OPENS SECOND OFFICE IN LEEDS', '$12M Series A for Cedar Studio', 'Newly expanded studio in Leeds', 'Cedar Studio - News - Second office opened',
    'Cedar Studio ouvre un deuxième bureau à Leeds', 'Cedar Studio | Second office opened in Leeds',
    'Cedar Studio named best small agency in Leeds', 'Cedar Studio acquired by Harbour Group', 'Leading studio opened second office',
  ]) assert.equal(opener({ evidence_excerpt }), 'I saw the October 30, 2025 news about Cedar Studio.', evidence_excerpt)
})

test("#1710 the publisher's own we, our or you never becomes the sender's", () => {
  for (const evidence_excerpt of ['We are excited to announce our new office in Leeds.', 'Cedar Studio has opened our second office in Leeds.', 'Cedar Studio opened an office near you.', 'Our team was expanded in October.']) {
    assert.equal(opener({ evidence_excerpt }), 'I saw the October 30, 2025 news about Cedar Studio.', evidence_excerpt)
  }
})

test('#1710 an ongoing event is dated by its news or posting, not "on <day>, X is ..."', () => {
  assert.equal(opener({ evidence_excerpt: 'Cedar Studio is creating around 10 new roles after securing funding to buy premises next to its York base.' }),
    'I saw the October 30, 2025 news that Cedar Studio is creating around 10 new roles after securing funding to buy premises next to its York base.')
  assert.equal(opener({ signal: 'Cedar Studio is hiring two SDRs', signal_kind: null, evidence_excerpt: 'Cedar Studio is hiring two SDRs' }),
    'I saw from the October 30, 2025 posting that Cedar Studio is hiring two SDRs.')
})

test('#1710 control: a finished statement about the company keeps its own words and day', () => {
  for (const [company, line] of [
    ['Cedar Studio', 'Cedar Studio opened a second office in Leeds'],
    ['Cedar Studio Ltd.', 'Cedar Studio recently opened a second office in Leeds'],
    ['Cedar Studio', 'Cedar Studio, a Leeds design firm, opened a second office'],
    ['Cedar Studio', 'Cedar Studio Northern Division won a three-year contract'],
    ['Cedar Studio', 'Leeds-based Cedar Studio raised £2m'],
  ]) assert.equal(opener({ company, evidence_excerpt: line }), `I saw that on October 30, 2025, ${line}.`)
  assert.equal(opener({ evidence_excerpt: 'The company raised $12 million in a Series A round' }), 'I saw that on October 30, 2025, the company raised $12 million in a Series A round.')
})

test("#1710 a job board's own text is never the role, and the company is not named twice", () => {
  const job = (evidence_excerpt: string) => opener({ signal: 'Hiring an office manager in Leeds', signal_kind: null, evidence_excerpt })
  assert.equal(job('Office Manager | Cedar Studio | Remote | Apply now'), 'I saw your job posting for Office Manager, dated October 30, 2025.')
  assert.equal(job('Office Manager - Cedar Studio'), 'I saw your job posting for Office Manager, dated October 30, 2025.')
  assert.equal(job('Office Manager at Cedar Studio'), 'I saw your job posting for Office Manager, dated October 30, 2025.')
  for (const line of ['Posted on October 30, 2025 by Employer details Cedar Studio', 'Apply now | Cedar Studio', 'Cedar Studio', '$25 hourly / 40 hours per week']) {
    assert.equal(job(line), 'I saw your job posting, dated October 30, 2025.', line)
  }
  // control: a title with its place, a slash or a contract term is the posting's own wording
  for (const role of ['Office Manager - Leeds', 'Staff Accountant/ Senior Staff Accountant', 'Office Manager (12-month contract)']) {
    assert.equal(job(role), `I saw your job posting for ${role}, dated October 30, 2025.`)
  }
})

test('#1710 the dated reason is tied to the offer without claiming a need', () => {
  const tie = /That (news|posting|update) is why I'm writing to you\./
  const tied = body({ evidence_excerpt: 'Cedar Studio opened a second office in Leeds' })
  assert.match(tied, /\n\nAt Northstar, we offer HR software \(SaaS\) in the UK\. That news is why I'm writing to you\.\n\nOpen to a quick chat\?/)
  assert.equal(tied.match(/\?/g)?.length, 1)
  assert.match(body({ signal: 'Hiring an office manager', signal_kind: null, evidence_excerpt: 'Office Manager' }), /That posting is why I'm writing to you\./)
  // The same event and an unrelated offer: the words claim no relevance, benefit or need.
  const other = body({ evidence_excerpt: 'Cedar Studio opened a second office in Leeds' }, 'Marine paint for cargo ships')
  assert.doesNotMatch(other, /need|help|perfect|ideal|exactly|pays off|useful|congrat/i)
  // No checked event, or one with no verified day: nothing to tie.
  for (const none of [{ confidence: null, evidence_excerpt: 'Cedar Studio opened a second office' }, { review_reason: 'quote_unconfirmed', evidence_excerpt: 'Cedar Studio opened a second office' },
    { event_date_proof: null, evidence_excerpt: 'Cedar Studio opened a second office' }, { evidence_excerpt: null }]) {
    assert.doesNotMatch(body(none), tie)
    assert.doesNotMatch(body(none), /October/)
  }
})

test('#1710 the LinkedIn note still reuses only the opening line', () => {
  const d = composeDraftCopy(lead({ evidence_excerpt: 'Cedar Studio opened a second office in Leeds' }), 'Northstar', 'HR software')
  assert.equal(linkedinStepText('connect', 'Bea Ross', d.body), 'Hi Bea, I saw that on October 30, 2025, Cedar Studio opened a second office in Leeds. I would be glad to connect.')
})
