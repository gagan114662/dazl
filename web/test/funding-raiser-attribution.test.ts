import test from 'node:test'
import assert from 'node:assert/strict'
import { affirmativeSalesHiring, quoteShowsEvent, type Stage } from '../lib/scan/sales-hiring-gate.ts'

// The requested rule for the shared funding reader: a quote proves a raise only for the company that raised it, and only for a completed
// round, whichever verb introduces it. Press-release wording with made-up companies.
const shows = (quote: string, lead: string, stage: Stage = 'series a') => quoteShowsEvent(quote, null, true, lead, stage)

test('a funding quote credits the company that raised the round, not the company that announced it', () => {
  for (const [quote, lead] of [
    ['We announced that Tarnavip has raised a $10M Series A', 'Orbelwick'],
    ['We announced Tarnavip raised a $10M Series A', 'Orbelwick'],
    ['Tarnavip announced on Monday that Orbelwick closed a $10M Series A', 'Tarnavip'],
    ['Orbelwick announced today that it has raised a $10M Series A', 'Tarnavip'],
    ['Tarnavip unveiled that Orbelwick has secured a $10M Series A', 'Tarnavip'],
    ['Orbelwick announced a partnership and raised a $10M Series A', 'Tarnavip'],
    ['Tarnavip announced that Orbelwick expanded and raised a $10M Series A', 'Tarnavip'],
    ['Tarnavip announced its investment in Orbelwick and raised a $10M Series A', 'Orbelwick'],
    ['Tarnavip announced the Orbelwick Series A', 'Tarnavip'],
    ['Tarnavip announced the $10M Series A of Orbelwick', 'Tarnavip'],
    ['Tarnavip announced a $10M Series A for Orbelwick', 'Tarnavip'],
    ['Orbelwick Announces The Tarnavip Series A', 'Orbelwick'],
    ['Tarnavip announced Orbelwick Series A', 'Tarnavip'],
    ['Hyper Bloom’s $10M Series A closed', 'Bloom'],
    ['Tarnavip announced Tuesday Orbelwick raised a $10M Series A', 'Tarnavip'],
    ['London-based Tarnavip’s $10M Series A closed', 'Orbelwick'],
    ['Tarnavip announced the Orbelwick $10M Series A', 'Tarnavip'],
    ['Tarnavip announced the ZQ Series A', 'Tarnavip'],
  ]) assert.equal(shows(quote, lead), false, `${quote} (lead ${lead})`)
  for (const quote of [
    'We announced that Orbelwick has raised a $10M Series A',
    'Tarnavip announced on Monday that Orbelwick closed a $10M Series A',
    'Orbelwick announced today that it has raised a $10M Series A',
    'Orbelwick announced its $10M Series A',
    'Orbelwick announced a partnership and raised a $10M Series A',
    'Orbelwick announced a new CEO, and has raised a $10M Series A',
    'Tarnavip announced that Orbelwick expanded and raised a $10M Series A',
    'Yesterday Orbelwick’s $10M Series A closed',
    'On Monday Orbelwick’s $10M Series A closed',
    'London-based Orbelwick’s $10M Series A closed',
    'Orbelwick announced Tuesday it raised $10 million in Series A funding',
    'Orbelwick announced March 3 it raised a $10M Series A',
    'Orbelwick announced in March it raised a $10M Series A',
    'Orbelwick announced Thursday its $10M Series A',
    'Orbelwick on Tuesday announced a $10M Series A',
    'Orbelwick on Tuesday announced it had raised a $10M Series A',
    'Orbelwick last Tuesday closed a $10M Series A',
    'Orbelwick in March closed a $10M Series A',
    'Orbelwick in Harbourtown closed a $10M Series A',
    'Orbelwick founder Ama Quelle said the company raised a $10M Series A',
    'Orbelwick co-founder Ama Quelle said the startup raised a $10M Series A',
    'Orbelwick chief Ama Quelle said the company raised a $10M Series A',
  ]) assert.equal(shows(quote, 'Orbelwick'), true, quote)
  assert.equal(shows('Tarnavip announced its investment in Orbelwick and raised a $10M Series A', 'Tarnavip'), true)
  // A name that starts with a date word is still the lead's own name.
  assert.equal(shows('March Orbelwick’s $10M Series A closed', 'March Orbelwick'), true)
})

test('a funding quote credits the company that was backed, not its investor', () => {
  for (const quote of [
    'We have backed Orbelwick in its Series A',
    'We funded Orbelwick in its Series A',
    'Tarnavip backed Orbelwick’s $10M Series A',
    'Tarnavip announced its investment in Orbelwick’s Series A',
    'Tarnavip announced its participation in Orbelwick’s Series A',
    'Tarnavip led Orbelwick’s Series A, which closed in March',
    'Tarnavip announced its investment in the Orbelwick Series A',
    'Tarnavip announced its Orbelwick Series A investment',
    'Tarnavip-backed Orbelwick raised a $10M Series A',
    'Orbelwick, a Tarnavip-backed startup, raised a $10M Series A',
    'Tarnavip, which backed Orbelwick in its Series A, raised a new $50M fund',
  ]) assert.equal(shows(quote, 'Tarnavip'), false, quote)
  assert.equal(shows('Tarnavip announced its investment in Orbelwick', 'Tarnavip', null), false)
  assert.equal(shows('Tarnavip announced its Orbelwick $10M investment', 'Tarnavip', null), false)
  assert.equal(shows('Tarnavip, which backed Orbelwick, raised a $10M Series A', 'Orbelwick'), false)
  for (const quote of [
    'We have backed Orbelwick in its Series A',
    'Tarnavip backed Orbelwick in its Series A',
    'Orbelwick, backed by Tarnavip, raised a $10M Series A',
    'Orbelwick is backed by Tarnavip in its Series A',
    'Tarnavip-backed Orbelwick raised a $10M Series A',
    'Orbelwick Closes Tarnavip-Backed $10M Series A',
  ]) assert.equal(shows(quote, 'Orbelwick'), true, quote)
  assert.equal(shows('Tarnavip, which backed Orbelwick, raised a $10M Series A', 'Tarnavip'), true)
})

test('an announced round proves funding only when it is the completed round itself', () => {
  for (const quote of [
    'Orbelwick announced its Series A fundraising target',
    'Orbelwick announced its Series A investor event',
    'Orbelwick announced its upcoming Series A',
    'Orbelwick announced its Series A, pending regulatory approval',
    'Orbelwick announced its Series A. The round has not closed.',
    'Orbelwick announced its Series A. The round is in progress.',
    'Orbelwick announced its Series A; the round is still open.',
    'Orbelwick announced its Series A. The funding round is now open to new investors.',
    'Orbelwick announced its Series A. It is expected to close in March.',
    'Orbelwick announced its Series A, though it has not closed',
    'Orbelwick announced its Series A. We hope to raise it by March.',
    'Orbelwick announced its Series A close date',
    'Orbelwick announced a potential $10M Series A',
    'Orbelwick announced a forthcoming Series A',
    'Orbelwick announced its Series A is underway',
    'Orbelwick announced its Series A has begun',
    'Orbelwick announced its Series A fundraising',
    'Orbelwick announced its target $10M Series A',
    'Orbelwick announced a Series A in the works',
    'Orbelwick announced its Series A, which remains open',
    'Orbelwick announced a Series A for later this year',
    'Orbelwick announced the initial closing of its $10M Series A',
    'Orbelwick’s $10M Series A will be announced',
    'Orbelwick announced the first close of its $5M Series A',
    'Orbelwick announced its Series A. The funding will not be used until the round closes.',
  ]) assert.equal(shows(quote, 'Orbelwick'), false, quote)
  for (const quote of [
    'Orbelwick announces $10 million Series A funding to accelerate growth',
    'Orbelwick Announces Close of $10M Series A Financing',
    'Orbelwick Announces $10M Series A Close',
    'Orbelwick announced its Series A funding close',
    'Orbelwick has announced the successful close of its Series A',
    'Orbelwick announced the final closing of its $10M Series A',
    'Orbelwick announced a $10M Series A round, led by Tarnavip, to grow its team',
    'Orbelwick announced its Series A, which closed in March',
    'Orbelwick announced its Series A. Terms were not disclosed.',
    'Orbelwick announced a new office and a $10M Series A',
    'Orbelwick announced its Series A has closed',
    'Orbelwick announced its $10M Series A was led by Tarnavip',
    'Orbelwick announced a SGD 10M Series A',
    'Orbelwick announced its Series A. Its hiring round is open.',
    'Orbelwick announced an INR 80 crore Series A',
    'Orbelwick announced a Rs 50 crore Series A',
    'Orbelwick’s $10M Series A was announced',
    'Orbelwick’s $10M Series A was announced on Tuesday',
    'Orbelwick announced its Series A. The funding will not be used for acquisitions.',
    'Pleased to announce our Series A. The funds will not be spent on acquisitions.',
  ]) assert.equal(shows(quote, 'Orbelwick'), true, quote)
})

test('a later plan for another stage does not qualify the announced round', () => {
  for (const quote of [
    'Orbelwick announced its Series A. We plan to raise a Series B next year.',
    'Orbelwick announced its Series A. We plan to raise a Series B round next year.',
  ]) {
    assert.equal(shows(quote, 'Orbelwick'), true, quote)
    assert.equal(shows(quote, 'Orbelwick', null), true, `${quote} (no stage asked)`)
  }
  // A sentence that refers back to this round, or denies, conditions or closes a round, still qualifies it.
  for (const [later, stage] of [
    ['Orbelwick announced its Series A. We plan to close the Series A in March.', 'series a'],
    ['Orbelwick announced its Series A. The round, like its seed, has not closed.', 'series a'],
    ['Orbelwick announced its Series A. It is expected to close in March, two years after its seed.', 'series a'],
    ['Orbelwick announced its Series A. Its $10M raise, unlike its seed, has not closed.', 'series a'],
    ['Orbelwick announced its Series A. Closing is expected in March, after the seed notes convert.', 'series a'],
    ['Orbelwick announced its Series A. The company’s financing, unlike its seed, is pending.', 'series a'],
    ['Orbelwick announced its Series A. We plan to extend the round before a Series B next year.', 'series a'],
    ['Orbelwick announced its Series A. The company expects to complete its raise by March, after converting its seed notes.', 'series a'],
    ['Orbelwick announced its Series A. Its $10M raise is not final, and we plan to raise a Series B next year.', 'series a'],
    ['Orbelwick announced its Series A. Its $10M raise isn’t final, and we plan to raise a Series B next year.', 'series a'],
    ['Orbelwick announced its Series A. Its $10M raise is pending approval, and we plan to raise a Series B next year.', 'series a'],
    ['Proud to announce our seed round. The round has not closed, ahead of a Series A next year.', 'seed'],
    ['Proud to announce our seed round. The round has not closed, ahead of a Series A next year.', null],
    // The "pleased to announce" reading keeps refusing any qualification; this change does not loosen it.
    ['Proud to announce our Series A. We plan to raise a Series B next year.', 'series a'],
  ] as const) assert.equal(shows(later, 'Orbelwick', stage), false, `${later} (${stage})`)
})

test('a funding quote proves money the lead raised, not a round or an investment of another kind', () => {
  for (const quote of [
    'Orbelwick announced its first round of layoffs',
    'Orbelwick completed its second round of layoffs',
    'Orbelwick closed its second round of interviews',
    'Orbelwick won a round of applause',
    'Orbelwick announced a $2M investment in its new factory',
    'Orbelwick completed a $2M investment in its new factory',
    'Orbelwick closed a $2M investment in Tarnavip',
    'Orbelwick announced a Series A investment in Tarnavip',
    'Orbelwick raised awareness of its brand',
    'Orbelwick won an investor award',
    'Pleased to announce that we closed our first round of layoffs',
    'Orbelwick raised awareness of the amount of waste',
    'Orbelwick announced a $40 million capital investment in its new plant',
    'Orbelwick announced a ₹500 crore investment in its new plant',
    'Orbelwick completed a $2M strategic investment in Tarnavip',
    'Orbelwick completed a $10M Series A investment in Tarnavip',
    'Orbelwick closed a $5M investment in a Tarnavip round',
    'Orbelwick raised its subscription price to $20 a month',
    'Orbelwick raised prices by $2 per unit',
    'Orbelwick raised its annual price to $240',
    'Orbelwick announced its investment in early-stage startups',
    'Orbelwick announced its investment in the startup',
    'Orbelwick raised an amount of attention from the press',
    'Orbelwick announced a landmark $2B investment in its new factory',
    'Orbelwick secured approval for a $500M investment in its new plant',
  ]) assert.equal(shows(quote, 'Orbelwick', null), false, quote)
  assert.equal(shows('Orbelwick completed a $10M Series A investment in Tarnavip', 'Orbelwick'), false)
  assert.equal(shows('Orbelwick Securities announced a $40M investment in its new headquarters', 'Orbelwick Securities', null), false)
  for (const quote of [
    'Orbelwick raised $5 million',
    'Orbelwick raised a $5M round',
    'Orbelwick raised its first round of funding',
    'Orbelwick closed a new round led by Tarnavip',
    'Orbelwick secured a $3M investment',
    'Orbelwick received a $5M investment in its Series A from Tarnavip',
    'Orbelwick completed a capital raise',
    'Orbelwick received funding from Tarnavip',
    'Orbelwick got a valuation of $50M',
    'Orbelwick closed its second round of seed funding',
    'Orbelwick completed its first round of layoffs and raised $5M',
    'Orbelwick secured a $5M investment at a $30M valuation',
    'Orbelwick received $5M investment in exchange for a 10% stake',
    'Orbelwick secured $2M investment in a deal led by Tarnavip',
    'Orbelwick secured $2M investment in January',
    'Orbelwick landed a $2M investment at launch',
    'Orbelwick secured $2M investment in Orbelwick from Tarnavip',
    'Orbelwick closed a round of SAFE notes',
    'Orbelwick raised a round of seven figures',
    'Orbelwick has raised ten million dollars',
    'Orbelwick closed a round of twelve million dollars',
    'Orbelwick raised an undisclosed amount',
    'Orbelwick raised a sizeable sum from investors',
    'Orbelwick raises undisclosed sum from Tarnavip',
    'Orbelwick raised Rs 50 crores',
    'Orbelwick raised 3 mln euros',
    'Orbelwick raised CHF 3 Mio.',
    'Orbelwick raised $5M a year ago',
    'Orbelwick raised $5M at $2 per share',
    'Orbelwick received a $5M investment in the Tarnavip-led round',
    'Orbelwick secured a $2M investment in Q3',
    'Orbelwick announced a $5M SAFE round',
    'Orbelwick announced a $5M Strategic investment',
    'Orbelwick landed a $3M investment in its new plant',
    'Orbelwick secured a $5M strategic investment in its growth',
    'Orbelwick secured an additional $5M investment in its expansion',
    'Orbelwick raised $5M a week after launch',
    'Orbelwick’s latest funding round was announced',
  ]) assert.equal(shows(quote, 'Orbelwick', null), true, quote)
})

test('a funding quote refuses another company described through the lead', () => {
  for (const [quote, stage] of [
    ['Orbelwick’s rival raised a $10M Series A', 'series a'],
    ['Orbelwick’s rival raised a $10M round', null],
    ['Orbelwick’s rival Tarnavip raised a $10M Series A', 'series a'],
    ['Orbelwick’s rival announced its $10M Series A', 'series a'],
    ['Tarnavip announced that Orbelwick’s rival raised a $10M Series A', 'series a'],
    ['Tarnavip, Orbelwick’s rival, raised a $10M Series A', 'series a'],
    ['Orbelwick investor Tarnavip raised a $10M Series A', 'series a'],
    ['Tarnavip, an investor in Orbelwick, raised a $10M Series A', 'series a'],
    ['Tarnavip, an investor in Orbelwick, raised a $50M fund', null],
    ['Tarnavip, which invested in Orbelwick, raised a $10M Series A', 'series a'],
    ['An investor in Orbelwick raised a $50M fund', null],
    ['Tarnavip, an Orbelwick investor, raised $5M', null],
    ['Tarnavip, an Orbelwick portfolio company, raised $5M', null],
    ['Tarnavip (an Orbelwick competitor) raised $5M', null],
    ['Tarnavip, which Orbelwick acquired, raised $5M', null],
    ['Orbelwick-owned Tarnavip raised $5M', null],
    ['Orbelwick-founded Tarnavip raised $5M', null],
    ['The startup, a portfolio company of Orbelwick, raised $5M in seed funding', null],
    ['The company, a subsidiary of Orbelwick, raised a $10M Series A', 'series a'],
    ['The startup, acquired by Orbelwick last year, raised $5M in seed funding', null],
    ['The startup, which Orbelwick backed, raised $5M', null],
    ['Backed by Orbelwick, the startup raised $5M', null],
    ['The startup, backed by Orbelwick, raised $5M in seed funding', null],
    ['The startup, funded by Orbelwick, raised a $10M Series A', 'series a'],
    ['Orbelwick’s chief competitor Tarnavip raised a $10M Series A', 'series a'],
    ['Orbelwick’s management company raised $5M in seed funding', null],
    ['Orbelwick’s seed investor Tarnavip raised a $50M fund', null],
    ['Orbelwick’s British rival raised a $10M Series A', 'series a'],
    ['Orbelwick’s co-investor Tarnavip raised a $10M Series A', 'series a'],
    ['Orbelwick startup Tarnavip raised $5M in seed funding', null],
    ['The startup, which is backed by Orbelwick, raised $5M in seed funding', null],
    ['The startup is funded by Orbelwick', null],
    ['Backed by Tarnavip, Quillmoor raised $5M in seed funding', null],
    ['The Orbelwick-backed startup raised $5M in seed funding', null],
    ['Orbelwick’s SaaS rival Tarnavip raised a $10M Series A', 'series a'],
    ['Orbelwick’s head office raised $5M in seed funding', null],
    ['Orbelwick’s board member Tarnavip raised a $10M Series A', 'series a'],
    ['Orbelwick’s former CEO raised $5M for his new startup', null],
  ] as const) assert.equal(shows(quote, 'Orbelwick', stage), false, quote)
  for (const [quote, stage] of [
    ['Orbelwick’s founders raised a $10M Series A', 'series a'],
    ['Orbelwick’s latest round closed', null],
    ['Orbelwick, a startup backed by Tarnavip, raised a $10M Series A', 'series a'],
    ['Orbelwick, an investor favourite, raised a $10M Series A', 'series a'],
    ['Orbelwick, the maker of Orbelwick Pay, raised a $10M Series A', 'series a'],
    ['Orbelwick’s CEO Ama Quelle said the company raised a $10M Series A', 'series a'],
    ['Orbelwick’s founder Ama Quelle announced it raised a $10M Series A', 'series a'],
    ['Orbelwick’s board raised a $10M Series A', 'series a'],
    ['Orbelwick’s chief executive announced the company raised $5M in seed funding', null],
    ['Orbelwick’s management team closed a $10M Series A', 'series a'],
    ['Orbelwick’s chief executive said the company raised $5M in seed funding', null],
    ['Orbelwick’s board approved the $5M seed round it raised', null],
    ['Orbelwick, which Tarnavip backed, raised $5M', null],
    ['Orbelwick’s latest funding round has closed', null],
    ['Orbelwick’s seed round of $5M has closed', null],
    ['Orbelwick’s funding round was led by Tarnavip and closed at $10M', null],
    ['Orbelwick’s latest seed round closed', null],
    ['Orbelwick’s seed round officially closed', null],
    ['Orbelwick’s chief financial officer said the company raised $5M in seed funding', null],
    ['Orbelwick’s CFO Ama Quelle said the company raised $5M in seed funding', null],
    ['Orbelwick’s head of finance said the company raised $5M in seed funding', null],
    ['Orbelwick’s president said the company raised $5M in seed funding', null],
    ['Orbelwick’s spokesperson said the company raised $5M in seed funding', null],
    ['The startup, a portfolio company of Tarnavip, raised $5M in seed funding', null],
    ['Backed by Tarnavip, Orbelwick raised $5M', null],
  ] as const) assert.equal(shows(quote, 'Orbelwick', stage), true, quote)
  for (const quote of ['Tarnavip, an Orbelwick investor, raised $5M', 'Tarnavip (an Orbelwick competitor) raised $5M', 'Orbelwick-owned Tarnavip raised $5M'])
    assert.equal(shows(quote, 'Tarnavip', null), true, `${quote} (lead Tarnavip)`)
  assert.equal(shows('Tarnavip, which Orbelwick backed, raised $5M', 'Tarnavip', null), true)
  // A lead whose name shares a word with the backer is still the lead; a backer that names the lead is not.
  for (const [quote, lead] of [
    ['Orbelwick Health, backed by Tarnavip Health, raised $5M in seed funding', 'Orbelwick Health'],
    ['Orbelwick AI, a Tarnavip AI-backed startup, raised $5M', 'Orbelwick AI'],
    ['Orbelwick AI is backed by Tarnavip and raised $5M in seed funding to bring AI to hospitals', 'Orbelwick AI'],
  ]) assert.equal(shows(quote, lead, null), true, `${quote} (lead ${lead})`)
  assert.equal(shows('The startup, backed by Orbelwick, raised $5M in seed funding', 'Orbelwick Labs', null), false)
  assert.equal(shows('The Orbelwick AI-backed startup raised $5M in seed funding', 'Orbelwick AI', null), false)
})

// The subject reading is shared with the hiring and other-event readers, so a company described through the lead is refused there too.
test('hiring and other events stay with the company that has them, not a company described through the lead', () => {
  for (const quote of [
    'The startup, a portfolio company of Orbelwick, is hiring account executives',
    'The company, a subsidiary of Orbelwick, is hiring SDRs',
    'Backed by Orbelwick, the startup is hiring account executives',
    'The startup, which Orbelwick backed, is hiring account executives',
    'Tarnavip, an investor in Orbelwick, is hiring account executives',
  ]) assert.equal(affirmativeSalesHiring(quote, 'Orbelwick'), false, quote)
  for (const quote of ['Orbelwick is hiring account executives', 'The startup, a portfolio company of Tarnavip, is hiring account executives'])
    assert.equal(affirmativeSalesHiring(quote, 'Orbelwick'), true, quote)
  assert.equal(quoteShowsEvent('The startup, a portfolio company of Orbelwick, opened a new office in Harbourtown', null, false, 'Orbelwick'), false)
  assert.equal(quoteShowsEvent('Orbelwick opened a new office in Harbourtown', null, false, 'Orbelwick'), true)
})

// Wording forms taken from published funding, investment, layoff and factory announcements, with every company name made up: the reader
// credits the company that raised, never an investor, announcer or described company, and refuses news that is not a raise.
test('published announcement wordings credit only the company that raised a completed round', () => {
  for (const [quote, raiser, others, stage] of [
    ['Orbelwick Raises $20 Million Series A to Unlock Hidden Data', 'Orbelwick', ['Tarnavip'], 'series a'],
    ['Orbelwick Secures $11.75M Series A Funding Led by Tarnavip AG', 'Orbelwick', ['Tarnavip'], 'series a'],
    ['Orbelwick, the AI-native fund administrator, today announced a $27 million Series A led by Tarnavip Capital', 'Orbelwick', ['Tarnavip'], 'series a'],
    ['Harbourtown-based health AI company Orbelwick today announced the closing of a $6.2M Series A financing round.', 'Orbelwick', ['Tarnavip'], 'series a'],
    ['Orbelwick, The Data Mining Company, today announced a $20 million Series A funding round.', 'Orbelwick', ['Tarnavip'], 'series a'],
    ['Orbelwick lands $25M Series A led by Tarnavip', 'Orbelwick', ['Tarnavip'], 'series a'],
    ['Orbelwick announced $25M in Series A funding led by Tarnavip, with repeat participation from Zented Partners and Quillmoor.', 'Orbelwick', ['Tarnavip', 'Zented', 'Quillmoor'], 'series a'],
    ['Orbelwick Announces $29 Million Series A Led by Tarnavip Ventures with Participation from the Zented Fund', 'Orbelwick', ['Tarnavip', 'Zented'], 'series a'],
    ['HARBOURTOWN, April 24, 2026 (Newswire) - Orbelwick, the AI platform for retail teams, today announced it has closed an $8 million Series A.', 'Orbelwick', ['Tarnavip'], 'series a'],
    ['Orbelwick bags ₹50 crore in Series A round led by Tarnavip', 'Orbelwick', ['Tarnavip'], 'series a'],
    ['Orbelwick has raised $12 million in seed funding from Tarnavip and Zented', 'Orbelwick', ['Tarnavip', 'Zented'], 'seed'],
    ['Orbelwick closed a $40M Series B extension', 'Orbelwick', ['Tarnavip'], 'series b'],
    ['Orbelwick received a $3M investment from Tarnavip', 'Orbelwick', ['Tarnavip'], null],
    ['Tarnavip Ventures Leads Orbelwick’s Series A Funding Round', null, ['Tarnavip'], 'series a'],
    ['Tarnavip Ventures, a leading venture capital firm, today announced that eight of its portfolio companies have collectively raised over $120 million in Series A funding.', null, ['Tarnavip'], 'series a'],
    ['Tarnavip has taken the lead position in Orbelwick’s Series A funding round, marking a significant investment in the company’s future growth.', null, ['Tarnavip'], 'series a'],
    ['Tarnavip, an early investor in Orbelwick, closes $100M Fund III', 'Tarnavip', ['Orbelwick'], null],
    ['Orbelwick rival Tarnavip raises $30M Series B', 'Tarnavip', ['Orbelwick'], null],
    ['Orbelwick’s parent company closed a $30M Series B', null, ['Orbelwick'], 'series b'],
    ['Orbelwick is in talks to raise a $40M Series B', null, ['Orbelwick'], 'series b'],
    ['Orbelwick announces more layoffs at its two factories', null, ['Orbelwick'], null],
    ['Orbelwick cut as many as 150 jobs after a round of voluntary buyouts', null, ['Orbelwick'], null],
    ['Orbelwick announced a $55 million investment at its facility', null, ['Orbelwick'], null],
    ['Orbelwick announced a $4 billion investment in a new battery factory', null, ['Orbelwick'], null],
    ['Orbelwick plans to cut roughly 550 positions while investing $80 million in its production facility', null, ['Orbelwick'], null],
    ['Orbelwick raised prices for the second time this year', null, ['Orbelwick'], null],
  ] as const) {
    if (raiser) assert.equal(shows(quote, raiser, stage), true, `${quote} (raiser ${raiser})`)
    for (const other of others) assert.equal(shows(quote, other, stage), false, `${quote} (not ${other})`)
  }
})
