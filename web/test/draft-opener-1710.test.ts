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

test('#1710 the event is connected to the offer only by a subject that the cited line and the offer both name', () => {
  const why = (evidence_excerpt: string, offer: string, over: Record<string, unknown> = {}) => / (What that (?:news|posting|update) says about .*|That (?:news|posting|update) is .*)\n/.exec(body({ evidence_excerpt, ...over }, offer))?.[1]
  const neutral = "That news is why I'm writing to you."
  const job = { signal: 'Hiring in Leeds', signal_kind: null }
  assert.equal(why('Cedar Studio opened a regional scheduling centre', 'Scheduling software for field crews'), "What that news says about scheduling is why I'm writing to you.")
  assert.equal(why('Payroll and Logistics Coordinator', 'Logistics planning for manufacturers', job), "What that posting says about logistics is why I'm writing to you.")
  assert.equal(why('Cedar Studio raised £2m to expand its recruitment team', 'We run recruitment campaigns'), "What that news says about recruitment is why I'm writing to you.")
  // controls: one side is silent, or the word is only in who the offer is for, in the company's own name, or in the saved signal
  assert.equal(why('Cedar Studio opened a second office in Leeds', 'Scheduling software for field crews'), neutral)
  assert.equal(why('Cedar Studio opened a regional scheduling centre', 'HR software for scheduling teams'), neutral)
  assert.equal(why('Clearway Cleaning opened a second branch', 'Cleaning supplies', { company: 'Clearway Cleaning' }), neutral)
  assert.equal(why('Cedar Studio opened a second office in Leeds', 'Scheduling software', { signal: 'Expanding its scheduling team' }), neutral)
  // controls: the same letters used as a verb, or a word that names no subject
  assert.equal(why('Cedar Studio is marketing a new studio in Leeds', 'Marketing support'), neutral)
  assert.equal(why('Cedar Studio raised £2m and leads the region', 'Leads from public signals'), neutral)
  assert.equal(why('Cedar Studio expanded its services', 'Services and solutions for growing firms'), neutral)
  // no checked event: no connection
  assert.equal(why('Cedar Studio opened a regional scheduling centre', 'Scheduling software', { event_date_proof: null }), undefined)
})

test('#1710 a denied, stopped or disputed event is never turned into a reason or a positive claim', () => {
  const tie = /is why I'm writing/
  for (const [line, over] of [
    ['Cedar Studio is not opening a recruitment centre', {}],
    ['Cedar Studio has paused its recruitment programme', {}],
    ['Cedar Studio denied it opened a recruitment centre', {}],
  ] as const) {
    const text = body({ evidence_excerpt: line, ...over }, 'Recruitment software')
    assert.equal(text.split('\n\n')[1], 'I came across Cedar Studio and thought it was worth writing directly.', line)
    assert.doesNotMatch(text, tie, line)
  }
  // the publisher says it is not hiring: there is no posting to have seen
  for (const line of ["We're not hiring right now", 'We are no longer accepting applications', 'Not currently hiring', 'Cedar Studio is not hiring any recruitment staff']) {
    assert.equal(opener({ evidence_excerpt: line, signal: 'Hiring an office manager', signal_kind: null }), 'I came across Cedar Studio and thought it was worth writing directly.', line)
  }
  // a first sentence is not repeated alone when what follows it takes it back
  const filler = ' The studio works with clients across the north of England and has been based in the same building near the river for more than twenty years, where it runs a small gallery that is open to visitors on most weekdays.'
  assert.doesNotMatch(opener({ evidence_excerpt: 'Cedar Studio opened a second office. The company denied the report.' + filler }), /opened/)
  assert.match(opener({ evidence_excerpt: 'Cedar Studio opened a second office.' + filler }), /Cedar Studio opened a second office\./, 'control')
  // control: "no experience needed" in a real posting is not a denial of the posting
  assert.match(opener({ evidence_excerpt: 'Office Manager (no experience needed)', signal: 'Hiring an office manager', signal_kind: null }), /your job posting for Office Manager \(no experience needed\)/)
})

test('#1710 bad news about the company is never the opener or the reason for writing', () => {
  for (const line of ['Cedar Studio has been fined £2m', 'Cedar Studio filed for bankruptcy', 'Cedar Studio was hacked in October', 'Cedar Studio is in administration',
    'Cedar Studio is under investigation for fraud', 'Cedar Studio has been sued by a former employee', 'Cedar Studio missed its targets', 'Cedar Studio admitted liability',
    'Cedar Studio was fined over rostering', 'Cedar Studio was accused of breaking recruitment rules', 'Cedar Studio Hit With £1m Safety Fine', 'Cedar Studio linked to data breach',
    'Cedar Studio hit by cyber attack', 'Cedar Studio lost the contract']) {
    for (const signal_kind of ['expansion', 'news', null]) {
      const text = body({ evidence_excerpt: line, signal_kind }, 'Rostering and recruitment tools')
      assert.equal(text.split('\n\n')[1], 'I came across Cedar Studio and thought it was worth writing directly.', line)
      assert.doesNotMatch(text, /is why I'm writing/, line)
    }
  }
  assert.equal(opener({ evidence_excerpt: 'Cedar Studio announces layoffs', signal: 'Hiring', signal_kind: null }), 'I came across Cedar Studio and thought it was worth writing directly.')
  // control: the same words in a job title describe the job
  assert.match(opener({ evidence_excerpt: 'Fraud Investigation Analyst', signal: 'Hiring an analyst', signal_kind: null }), /your job posting for Fraud Investigation Analyst/)
})

test('#1710 an event of unknown kind is a reason for writing only when its own words say something began or grew', () => {
  const tie = /That (?:news|update) is why I'm writing/
  assert.doesNotMatch(body({ signal_kind: null, evidence_excerpt: 'Cedar Studio has parted ways with its director' }), tie)
  assert.doesNotMatch(body({ signal_kind: 'news', evidence_excerpt: 'Cedar Studio Leadership Shake-Up in Leeds' }), tie)
  assert.match(body({ signal_kind: null, evidence_excerpt: 'Cedar Studio opened a second office' }), tie)
  // a later sentence that argues with the first one is not carried along, and gives no reason
  for (const more of ['Critics say it will fail.', 'No one believes it.']) {
    const text = body({ evidence_excerpt: `Cedar Studio opened an office. ${more}` })
    assert.doesNotMatch(text, /Critics|No one/)
    assert.doesNotMatch(text, tie)
  }
})

test('#1710 a headline with the "was" left out, or a line about a longer-named company, is not repeated', () => {
  for (const line of ['Cedar Studio acquired for $5m', 'Cedar Studio selected to supply Leeds schools', 'Cedar Studio valued at $5m', 'Cedar Studio Hospitality opened a plant']) {
    assert.equal(opener({ evidence_excerpt: line }), 'I saw the October 30, 2025 news about Cedar Studio.', line)
  }
  // control: the same small words after a verb that stands alone
  for (const line of ['Cedar Studio expanded into Leeds', 'Cedar Studio moved to Leeds', 'Cedar Studio partnered with a Leeds school', 'Cedar Studio moved to a larger studio']) {
    assert.equal(opener({ evidence_excerpt: line }), `I saw that on October 30, 2025, ${line}.`)
  }
  // a sentence about the company is never the name of a job
  for (const line of ['Cedar Studio seeks a nurse.', 'Cedar Studio hires nurse', 'Cedar Studio seeks nurse']) {
    assert.equal(opener({ evidence_excerpt: line, signal: 'Hiring a nurse', signal_kind: null }), 'I saw your job posting, dated October 30, 2025.', line)
  }
})

test('#1710 a bad or disputed word anywhere in the cited line gives the neutral opener and no reason for writing', () => {
  for (const line of ['Cedar Studio opened an office – two killed', 'Cedar Studio opened an office: three people injured', 'Cedar Studio opened an office (fined £1m)', 'Cedar Studio opened an office - 40 jobs lost',
    'Cedar Studio opened an office / 40 redundancies', 'Cedar Studio scrapped plans to open a second office', 'Cedar Studio abandoned its Leeds office plan', 'Cedar Studio postponed its launch',
    'Cedar Studio delayed its launch', 'Cedar Studio ditched its office plan', 'Cedar Studio opened a new office and fired 40 staff', 'Cedar Studio sacked 40 staff', 'Cedar Studio is downsizing its office',
    'Cedar Studio is winding up', 'Cedar Studio was wound up', 'Cedar Studio has shrunk its team', 'Cedar Studio exited the market', 'Cedar Studio went bust', 'Cedar Studio expanded as its director quit', 'Cedar Studio expanded after its director resigned',
    'Cedar Studio opened in 2019 and was fined £2m', 'Cedar Studio raised £2m after a data breach', 'Cedar Studio opened an office. It was fined in May.', 'Cedar Studio opened a fraud unit, fined £2m',
    'Cedar Studio opened an office in Leeds, where two people died', 'Cedar Studio raised $5m to pay a fine', 'Cedar Studio growth hit by fraud']) {
    const text = body({ evidence_excerpt: line })
    assert.equal(text.split('\n\n')[1], 'I came across Cedar Studio and thought it was worth writing directly.', line)
    assert.doesNotMatch(text, /is why I'm writing/, line)
  }
  // control: a clean growth line
  assert.match(body({ evidence_excerpt: 'Cedar Studio opened a second office in Leeds' }), /I saw that on October 30, 2025, Cedar Studio opened a second office in Leeds\.[^]*That news is why I'm writing to you\./)
})

test('#1710 "X sold to Y" and "X set to open" are headlines, and a job title does not start with the company', () => {
  for (const line of ['Cedar Studio sold to Harbour Group', 'Cedar Studio set to open in Leeds', 'Cedar Studio expected to open in Leeds']) {
    assert.equal(opener({ evidence_excerpt: line }), 'I saw the October 30, 2025 news about Cedar Studio.', line)
  }
  const job = (evidence_excerpt: string) => opener({ signal: 'Hiring a nurse', signal_kind: null, evidence_excerpt })
  assert.equal(job('Cedar Studio - Nurse'), 'I saw your job posting for Nurse, dated October 30, 2025.')
  assert.equal(job('Cedar Studio: Nurse'), 'I saw your job posting for Nurse, dated October 30, 2025.')
  assert.equal(job('Cedar Studio Nurse Practitioner - Leeds'), 'I saw your job posting, dated October 30, 2025.')
})

test('#1710 a stored contract win keeps its dated reason', () => {
  const draft = body({ signal_kind: 'customer_win', evidence_excerpt: 'Cedar Studio awarded £2m contract' })
  assert.match(draft, /That news is why I'm writing to you/)
})

test('#1710 a job title does not override a closed or cancelled listing', () => {
  for (const evidence_excerpt of ['Office Manager | Applications closed', 'Fraud Analyst • Hiring paused', 'Office Manager | Posting cancelled']) {
    assert.doesNotMatch(body({ signal: 'Hiring an office manager', signal_kind: null, evidence_excerpt }), /That posting is why|posting for /, evidence_excerpt)
  }
})

test('an undated fact the company states on its own site opens the email, told back to it', () => {
  const at = (line: string, over: Record<string, unknown> = {}) => composeDraftCopy({ name: 'Dana Ruiz', company: 'Cedar Studio', signal: line, evidence_excerpt: line, confidence: 85, source_url: 'https://www.cedar.example/careers', company_domain: 'cedar.example', ...over }, 'Fit-out Co', 'office fit-outs').body.split('\n\n')[1]
  assert.equal(at("We're looking for a hands-on Art Director with strong design instincts."), "I saw on your site that you're looking for a hands-on Art Director with strong design instincts.")
  assert.equal(at('As Cedar Studio continues to grow, we are expanding our existing creative team.'), 'I saw on your site that as Cedar Studio continues to grow, you are expanding your existing creative team.')
  const neutral = 'I came across Cedar Studio and thought it was worth writing directly.'
  for (const line of ['Our design agency helps local restaurants open on time.', 'At Cedar Studio, we treat every project as our own.', "We're looking forward to another busy year.", 'We are so happy with our new office.', 'We help you open on time.', 'Welcome to our studio: the best in town', 'We are not taking new projects this year.', 'Trusted designers since 2017']) assert.equal(at(line), neutral, line)
  assert.doesNotMatch(at("We're looking for a hands-on Art Director with strong design instincts.", { source_url: 'https://directory.example/cedar' }), /your site/, 'only the company\'s own site')
  assert.doesNotMatch(at("We're looking for a hands-on Art Director with strong design instincts.", { company_domain: null }), /your site/)
})

// Review of the live composer over the newest 2,287 leads of a dazl.ai account on 8afb451ad (2026-12-23): 58 undated
// drafts told the company what it is, as if it were news ("I saw X is a locally owned moving company"), and checked dated
// events were dropped because a place or business name began with the letters of a denial word. The lines below are
// written in those drafts' shapes; no company, place or address in them comes from a lead.
const undated = (evidence_excerpt: string) => opener({ evidence_excerpt, event_date: null, event_date_proof: null, signal_kind: null })
const neutral = 'I came across Cedar Studio and thought it was worth writing directly.'

test('#1710 a line that says what the company is, not what happened, is never repeated back to it', () => {
  for (const line of [
    'Cedar Studio is a locally owned and operated moving company with offices in two towns.',
    'Cedar Studio is open 7 days a week.',
    'Cedar Studio is dedicated mainly to family law.',
    'Cedar Studio has been practicing out of its town for over fifteen years.',
    'Cedar Studio has the right room for meetings, breakfasts and talks.',
    'Cedar Studio was founded on a simple idea: good work should be easy to find.',
    'Cedar Studio began in 1990 with one van and a small shop.',
    'Cedar Studio has served the town for over 20 years.',
    'Cedar Studio has proudly served the town since 1985.',
    'Cedar Studio has helped thousands of families move home since 1995.',
    "Cedar Studio has become one of the town's favourite design studios.",
    'Cedar Studio has experienced staff ready to help.',
    'Cedar Studio is proud to serve the town.',
    'Cedar Studio is leading provider of design work in town.',
    'Cedar Studio, established in 1990, offers design help.',
    'Cedar Studio founded in 1990 by two friends.',
  ]) assert.equal(undated(line), neutral, line)
  // with a checked day the page is still named, without repeating the description
  assert.equal(opener({ evidence_excerpt: 'Cedar Studio is a small accounting firm.' }), 'I saw the October 30, 2025 news about Cedar Studio.')
})

test('#1710 control: what is going on, planned or done stays the reason for writing', () => {
  for (const line of [
    'Cedar Studio is expected to open in spring 2027',
    'Cedar Studio has permanently relocated to 14 Station Road, Suite 300',
    'Cedar Studio is undertaking a pilot project near its main office',
    'Cedar Studio is now open in Leeds',
    'Cedar Studio has been acquired by a larger studio',
    'Cedar Studio has announced the opening of its new workshop',
    'Cedar Studio is to open a second office',
    'Cedar Studio is now part of a larger group',
    'Cedar Studio is under new ownership',
    'Cedar Studio has new owners',
    'Cedar Studio is the new sponsor of the town fair',
    'Cedar Studio has broken ground on its new workshop',
    'Cedar Studio has struck a deal with a larger studio',
    'Cedar Studio has now officially opened',
    'Cedar Studio is pleased to announce the opening of its second office',
  ]) assert.equal(undated(`${line}.`), `I saw ${line}.`, line)
})

test('#1710 a name that begins with the letters of a denial word does not drop a checked event', () => {
  for (const line of [
    'Cedar Studio opened a second office in Haltwhistle',
    'Cedar Studio opened a studio with cutting-edge recording rooms in Leeds',
    'Cedar Studio opened its Leeds office with a ribbon cutting',
    'Cedar Studio, a not-for-profit gallery, opened a second office',
  ]) assert.match(body({ evidence_excerpt: line }), new RegExp(`I saw that on October 30, 2025, ${line}\\.[^]*That news is why I'm writing to you\\.`), line)
  for (const company of ['Allegro Studio', 'Stopper Studio']) {
    assert.equal(opener({ company, evidence_excerpt: `${company} opened a second office` }), `I saw that on October 30, 2025, ${company} opened a second office.`)
  }
  const posting = (evidence_excerpt: string) => opener({ signal: 'Hiring a curator', signal_kind: 'hiring', evidence_excerpt })
  assert.equal(posting('Cedar Studio, a not-for-profit gallery, is hiring a curator.'), 'I saw from the October 30, 2025 posting that Cedar Studio, a not-for-profit gallery, is hiring a curator.')
  assert.equal(posting('Cedar Studio is not hiring a curator this year.'), neutral)
  // control: the words themselves still stop the opener
  for (const line of [
    'Cedar Studio halted its Leeds expansion', 'Cedar Studio halts hiring in Leeds', 'Cedar Studio cuts 40 jobs', 'Cedar Studio will not open the Leeds office',
    'Cedar Studio has made cut-backs to its Leeds expansion', 'Cedar Studio stopped its Leeds expansion', 'Cedar Studio cancelled its Leeds expansion',
    'Cedar Studio said reports of its Leeds opening were not only premature but inaccurate',
  ]) {
    assert.equal(opener({ evidence_excerpt: line }), neutral, line)
  }
})

// Ziggy's #1710 status of 2026-12-22: "some openers only say 'I saw the December 10, 2026 update about X' without saying what
// happened". Over the same 2,287 leads, 49 dated drafts said only that; in 21 of them the page's own sentence about the company was
// there, behind a press-release dateline, a headline run into it, "today", a bracketed short form of the name or a "The". The lines below
// are written in those drafts' shapes; no company, place or address in them comes from a lead.
test('#1710 a dated line says what happened when a dateline, a headline or a short form of the name comes first', () => {
  const opened = 'I saw that on October 30, 2025, Cedar Studio opened a second office.'
  for (const evidence_excerpt of [
    'Leeds, England | October 30, 2025 Cedar Studio opened a second office.',
    'October 30th, 2025 (Leeds) - Today, Cedar Studio opened a second office.',
    'Thursday, October 30, 2025 Cedar Studio opened a second office.',
    'Cedar Studio...today opened a second office.',
    'Studio Opens in Leeds Today, Cedar Studio opened a second office.',
    'Cedar Studio Opens Second Office Cedar Studio opened a second office.',
  ]) assert.equal(opener({ evidence_excerpt }), opened, evidence_excerpt)
  assert.equal(opener({ evidence_excerpt: 'LEEDS, UK, October 30 2025 – Cedar Studio today announced the opening of a second office.' }),
    'I saw that on October 30, 2025, Cedar Studio announced the opening of a second office.')
  assert.equal(opener({ evidence_excerpt: 'Cedar Studio (CS) opened a second office.' }), 'I saw that on October 30, 2025, Cedar Studio (CS) opened a second office.')
  assert.equal(opener({ company: 'Cedar', evidence_excerpt: 'Cedar Design Works (Cedar) opened a second office.' }), 'I saw that on October 30, 2025, Cedar Design Works (Cedar) opened a second office.')
  assert.equal(opener({ company: 'Cedar Arts Board', evidence_excerpt: 'The Cedar Arts Board will open a second gallery.' }), 'I saw the October 30, 2025 news that the Cedar Arts Board will open a second gallery.')
  assert.equal(opener({ evidence_excerpt: 'Cedar Studio, a studio for print, film and web, is opening a second office.' }),
    'I saw the October 30, 2025 news that Cedar Studio, a studio for print, film and web, is opening a second office.')
  assert.equal(undated('Cedar Studio opened a second office. Oct 30, 2025'), 'I saw Cedar Studio opened a second office.')
})

test('#1710 control: a headline is skipped only up to the company, never past someone else who did it', () => {
  const update = 'I saw the October 30, 2025 news about Cedar Studio.'
  for (const evidence_excerpt of [
    'Leeds Council and Cedar Studio opened a joint office.',
    'Mayor Ann Lee said Cedar Studio opened a second office.',
    'New Office Opens in Leeds … CS is opening a second office in Leeds.',
  ]) assert.equal(opener({ evidence_excerpt }), update, evidence_excerpt)
  // the same letters may stand for another body the headline names
  assert.equal(opener({ company: 'Cedar Tree House', evidence_excerpt: 'Cedar Tree House Joins Coastal Trade Hub … CTH is opening forty new sites.' }), 'I saw the October 30, 2025 news about Cedar Tree House.')
  // the words of the whole line, headline included, still decide whether it may be used at all
  for (const evidence_excerpt of ['Cedar Studio Denies Closing Leeds Office Cedar Studio opened a second office.', 'Cedar Studio Leeds Office Closure Cedar Studio opened a second office.']) {
    assert.equal(opener({ evidence_excerpt }), neutral, evidence_excerpt)
  }
  assert.doesNotMatch(opener({ company: 'City of Leeds · request on tenders.example', evidence_excerpt: 'The City of Leeds (the City) is seeking cleaning suppliers.' }), /City\)/)
})

test('#1710 a line cut short where it was saved is told back only up to its last sentence end', () => {
  const update = 'I saw the October 30, 2025 news about Cedar Studio.'
  assert.equal(opener({ evidence_excerpt: 'October 30th, 2025 (Leeds) - Cedar Studio opened a second office in Leeds. The new space will be open to the publ' }),
    'I saw that on October 30, 2025, Cedar Studio opened a second office in Leeds.')
  // with no sentence end, a line found behind a dateline, a headline, a bracket or an aside is not told back
  for (const evidence_excerpt of [
    'Cedar Studio Opens Second Office Cedar Studio opened a second office at 14 Station Ro',
    'Thursday, October 30, 2025 Cedar Studio opened a second office at 14 Station Ro',
    'Cedar Studio (CS) is opening a second office in Leeds, marking a new chapter in its long history of connecting people, ideas and resources to strengthen',
    'Cedar Studio, a studio for print, film and web, opened a second office at 14 Station Ro',
    'Cedar Studio opened a second office in the heart of',
  ]) assert.equal(opener({ evidence_excerpt }), update, evidence_excerpt)
  // control: a line read as before is told back whole, conditions included, so it never says more than the line
  assert.equal(opener({ evidence_excerpt: 'Cedar Studio will open a second office in Leeds, subject to planning approval' }),
    'I saw the October 30, 2025 news that Cedar Studio will open a second office in Leeds, subject to planning approval.')
  assert.equal(opener({ evidence_excerpt: 'Cedar Studio opened offices in Leeds, York and Hull' }), 'I saw that on October 30, 2025, Cedar Studio opened offices in Leeds, York and Hull.')
})

test('#1710 a sentence about the company in a posting is never read as a job title that hides a stop word', () => {
  const posting = (company: string, evidence_excerpt: string) => opener({ company, signal: 'Hiring curators', signal_kind: 'hiring', evidence_excerpt })
  assert.equal(posting('Cedar Arts Board', 'The Cedar Arts Board halted recruiting for new curators'), 'I came across Cedar Arts Board and thought it was worth writing directly.')
  assert.equal(posting('Cedar Studio', 'Leeds-based Cedar Studio suspended recruiting for new curators'), neutral)
  // control: a bare title still keeps the words that describe the job
  assert.equal(posting('Cedar Studio', 'Fraud Analyst'), 'I saw your job posting for Fraud Analyst, dated October 30, 2025.')
})

test("#1710 a title-case heading on the company's own site is not told back as a sentence", () => {
  const at = (line: string) => composeDraftCopy({ name: 'Dana Ruiz', company: 'Cedar Studio', signal: line, evidence_excerpt: line, confidence: 85, source_url: 'https://www.cedar.example/careers', company_domain: 'cedar.example' }, 'Fit-out Co', 'office fit-outs').body.split('\n\n')[1]
  for (const line of ["We're Hiring — Full-time, Internship & Freelance", "We're Hiring Designers For Our New Leeds Studio"]) assert.equal(at(line), 'I saw your job posting.', line)
})

// Ziggy's #1710 status of 2026-12-22 again, on main 7e73dd53 over the same 2,287 leads: a dated line in which the company "held" its
// annual general meeting still gave "I saw the <day> update about X", because only "-ed" and a few irregular past forms counted as
// something the company did.
test('#1710 an event told with "held", "struck a deal" or "broke ground" keeps its own words and day', () => {
  for (const line of [
    'Cedar Studio held its grand opening on Station Road',
    'Cedar Studio held an open day for new clients',
    'Cedar Studio broke ground on a second office in Leeds',
    'Cedar Studio struck a supply deal with Leeds Council',
  ]) assert.equal(opener({ evidence_excerpt: line }), `I saw that on October 30, 2025, ${line}.`, line)
  // control: the same verbs in other shapes, and other irregular past forms, say what the company is or bad news, never an event
  for (const line of [
    'Cedar Studio held talks about a sale', 'Cedar Studio struck off two suppliers', 'Cedar Studio broke down the costs for clients',
    'Cedar Studio saw staff numbers fall from 80 to 40', 'Cedar Studio met strict standards for safety', 'Cedar Studio found that most clients prefer open plans',
    'Cedar Studio drew on 20 years of experience', 'Cedar Studio wrote down the value of its Leeds site',
  ]) assert.equal(opener({ evidence_excerpt: line }), 'I saw the October 30, 2025 news about Cedar Studio.', line)
})

// That meeting's line names its own day, one day before the event day saved for it, so once it is told back the opener would put both
// in one sentence: "I saw that on <saved day>, X ... held its Annual General Meeting on <the line's day>". A line that gives its event a
// day is told back with that day alone. The wording is that line's, with names replaced.
test('#1710 a told event that names its own day is not given a second day', () => {
  const days = (words: string) => words.match(/\b(?:\d{1,2} )?(?:January|February|March|April|May|June|July|August|September|October|November|December)(?: \d{1,2})?(?:,? \d{4})?|\b(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day\b|\bthe \d{1,2}(?:st|nd|rd|th)\b(?: of (?:January|February|March|April|May|June|July|August|September|October|November|December))?/g) ?? []
  const told = (evidence_excerpt: string) => {
    const words = body({ evidence_excerpt })
    assert.equal(days(words).length, 1, words)
    // the line's own day dates the event, so the reason for writing stays
    assert.match(words, /That news is why I'm writing to you\./, words)
    return words.split('\n\n')[1]
  }
  for (const line of [
    "Cedar Studio, one of Leeds's leading design firms, successfully held its Annual General Meeting on October 29, celebrating another year of meaningful impact and welcoming new leadership to its Board of Directors.",
    'Cedar Studio opened a second office on 29 October 2025.',
    'Cedar Studio held its annual meeting on the 29th of October.',
    // the line's day may be the saved day itself, which is then not said twice
    'Cedar Studio opened a second office on October 30, 2025.',
  ]) assert.equal(told(line), `I saw that ${line}`)
  // control: a street named after a month is no day, and the saved day stays
  assert.equal(opener({ evidence_excerpt: 'Cedar Studio opened a second office on 12 May Street.' }), 'I saw that on October 30, 2025, Cedar Studio opened a second office on 12 May Street.')
  assert.equal(opener({ evidence_excerpt: 'Cedar Studio opened a second office at 29 March Road.' }), 'I saw that on October 30, 2025, Cedar Studio opened a second office at 29 March Road.')
  // control: an event still to come is dated by its news, which is another day than the event's own
  assert.equal(opener({ evidence_excerpt: 'Cedar Studio will hold an open day on November 12, 2025.' }), 'I saw the October 30, 2025 news that Cedar Studio will hold an open day on November 12, 2025.')
})

// A weekday or a bare ordinal names a day only beside the page's own date: told back alone, "held its annual meeting on Tuesday" in an
// email read weeks later points at another Tuesday. Such a line is dated by its source, as an event still to come is. An ordinal
// followed by more words ("on the 3rd floor") is no day, and the saved day stays.
test('#1710 a day said only beside its page\'s date is dated by that page, and a floor is no day', () => {
  for (const line of ['Cedar Studio held its annual meeting on Tuesday.', 'Cedar Studio held its annual meeting on the 29th.']) {
    const words = body({ evidence_excerpt: line })
    assert.equal(words.split('\n\n')[1], `I saw the October 30, 2025 news that ${line}`, line)
    assert.match(words, /That news is why I'm writing to you\./, line)
  }
  const floor = body({ evidence_excerpt: 'Cedar Studio opened a second office on the 3rd floor of Station House.' })
  assert.match(floor, /I saw that on October 30, 2025, Cedar Studio opened a second office on the 3rd floor of Station House\.[^]*That news is why I'm writing to you\./)
})
