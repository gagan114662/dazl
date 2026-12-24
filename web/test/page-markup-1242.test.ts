import test from 'node:test'
import assert from 'node:assert/strict'
import { stripHtml, tagEnd, visibleHtml } from '../lib/page-markup.ts'
import { plainText, extractContacts, extractPeople, visibleMarkup } from '../lib/connectors/sitecrawl.ts'
import { observability } from '../lib/connectors/techstack.ts'
import { atsDate } from '../lib/discover/ats-dates.ts'
import { checkLead } from '../lib/discover/check.ts'
import { findJobBankEmployerSite } from '../lib/discover/jobbank-employer-site.ts'
import { contactContext } from '../lib/outreach/contact-context.ts'
import { emailsInHtml } from '../lib/scan/emails-in-html.ts'
import { buyerNavigationLinks, htmlToText } from '../lib/scan/fetch-page.ts'
import { extractSiteFacts } from '../lib/scan/icp-from-site.ts'
import { parseFeedItems } from '../lib/scan/job-feed.ts'
import { researchLinks } from '../lib/scan/seller-research.ts'
import { parseHomepage } from '../lib/seo/audit.ts'
import { parseArticle } from '../lib/seo/newsjack.ts'
import { postingClosed, domainsInText } from '../lib/signals/ats-gtm.ts'
import { openJobsFor } from '../lib/signals/careers-page.ts'
import { atsRecord } from '../lib/sources/ats-posting.ts'
import { hnBoards } from '../lib/sources/jobboards.ts'
import { decodeText } from '../lib/sources/rss.ts'
import { htmlToText as verifiedText } from '../lib/verifier/text.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const site = 'https://sample.example'
const record = (html: string) => atsRecord({ id: 'one', text: 'Sales manager', lists: [{ content: html }] },
  { kind: 'lever', org: 'sample', id: 'one' })

// A local, incomplete page at the crawler's normal byte cap. Test the reader entry points,
// since a fast final strip cannot compensate for a second scan of a truncated script in metadata.
const readers: [string, (html: string) => unknown][] = [
  ['crawl plain text', plainText],
  ['crawl contacts', h => extractContacts(h, site, 'sample.example')],
  ['crawl people', h => extractPeople(h, site)],
  ['job bank employer', h => findJobBankEmployerSite('<a href="/company">' + h + '</a>')],
  ['technology observability', h => observability(200, '<body>' + h)],
  ['contact context', h => contactContext(h, 'info@sample.example', site)],
  ['public email addresses', emailsInHtml],
  ['evidence including email links and metadata', h => htmlToText(h, true)],
  ['public navigation', h => buyerNavigationLinks(h, site)],
  ['site profile', extractSiteFacts],
  ['job feed', h => parseFeedItems('<item><title>Sample: Sales ' + h + '</title></item>')],
  ['seller research links', h => researchLinks('<a href="/pricing">' + h + '</a>', site)],
  ['homepage headings', h => parseHomepage('<h1>' + h + '</h1>')],
  ['article excerpt', parseArticle],
  ['posting status', postingClosed],
  ['posting domain', h => domainsInText(h, 'sample')],
  ['careers links', h => openJobsFor(h, site, 'sample.example')],
  ['posting bullet', record],
  ['feed excerpt', decodeText],
  ['job board comments', async h => {
    const now = new Date()
    const month = now.toLocaleString('en-US', { timeZone: 'UTC', month: 'long' })
    const story = { objectID: '1', title: `Ask HN: Who is hiring? (${month} ${now.getUTCFullYear()})`, created_at_i: Math.floor(now.getTime() / 1000) }
    let seen = false
    await hnBoards(async url => ({ status: 200, body: JSON.stringify({ hits: url.includes('search_by_date') ? [story] : [{ parent_id: 1, comment_text: 'Local ' + h }] }) }),
      text => { seen = true; assert.equal(text.trim(), 'Local'); return false })
    assert.ok(seen)
  }],
  ['posting date verification', async h => {
    const now = new Date('2026-10-13T00:00:00Z')
    const posting = { id: 123, title: 'Sales manager', first_published: '2026-10-12T10:00:00Z' }
    const date = await atsDate('https://boards.greenhouse.io/sample/jobs/123', async () => Response.json(posting), now, 30, 5000, 'Sales manager ' + h)
    assert.equal(date?.title, posting.title)
  }],
  ['discovery page', async h => {
    let read = false
    await checkLead({ company: 'Sample', domain: 'sample.example', evidence_url: site + '/story',
      signal: 'Sample expanded into Toronto', evidence_quote: 'Sample expanded into Toronto', signal_date: null,
      person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null,
      confidence: 'high', why: 'Expansion' }, [], async () => { read = true; return new Response('<p>Sample expanded into Toronto</p>' + h) })
    assert.ok(read)
  }],
  ['verifier', verifiedText],
]
const truncated = '<script '.repeat(100_000)
for (const [name, read] of readers) test(`#1242 ${name} handles a truncated page within budget`, async () => {
  const start = performance.now()
  await read(truncated)
  const elapsed = performance.now() - start
  assert.ok(elapsed < 1500, `${name} took ${Math.round(elapsed)}ms`)
})

test('#1242 quoted attributes, hidden content and unfinished blocks are not public evidence', () => {
  const hidden = '<!--red--><script>x<y</script><STYLE>red</STYLE><template>red</template><svg>red</svg><noscript>red</noscript>'
  const html = '<p title="price > red">One</p>' + hidden + '<svg/><p>Two</p><script>red'
  assert.equal(stripHtml(html).replace(/\s+/g, ' ').trim(), 'One Two')
  assert.equal(htmlToText(html).text, 'One Two')
  assert.equal(parseArticle(html).excerpt, 'One Two')
  assert.equal(extractSiteFacts(html).text, 'One Two')
  assert.equal(verifiedText(html), 'One\nTwo')
  assert.equal(visibleHtml('<p>Read</p><!--unfinished'), '<p>Read</p> ')
  assert.equal(plainText('A<noscript>B'), 'A B', 'the crawler still checks conflicting addresses on incomplete pages')
  assert.equal(plainText('<p>Short title</p>', 5), 'Short')
  assert.equal(decodeText('<![CDATA[<b>One</b> &amp; Two]]>'), 'One & Two')
})

test('#1242 keeps structured dates, visible dates and nearby email links in their own contexts', () => {
  const schema = '{"@type":"JobPosting","datePosted":"2026-10-12"}'
  const html = '<head><title>Hiring</title><script type="application/ld+json">' + schema + '</script></head>' +
    '<p>Posted <time datetime="2026-10-12">Oct 12</time></p><a href="mailto:info@sample.example">Email us</a><p>Another team</p>'
  const result = htmlToText(html, true)
  assert.deepEqual(result.structured, [schema])
  assert.equal(result.title, 'Hiring')
  assert.equal(result.published, '2026-10-12')
  assert.doesNotMatch(result.text, /JobPosting/)
  assert.match(result.text, /Email us.*info@sample\.example.*Another team/)
  assert.doesNotMatch(htmlToText(html).text, /info@/)
  assert.deepEqual(emailsInHtml('<script>mailto:private@sample.example</script>' + html), ['info@sample.example'])
  assert.match(verifiedText(html), /Posted Oct 12 2026-10-12\nEmail us/)
})

test('#1242 nested containers cannot supply evidence and an omitted head close still exposes the body', () => {
  for (const tag of ['template', 'svg', 'blockquote']) {
    const html = '<'+tag+'><'+tag+'>hidden</'+tag+'><!-- </'+tag+'> --><script>"</'+tag+'>"</script>hidden</'+tag+'><p>Public proof</p>'
    assert.equal(visibleHtml(html, { quotes: true }).trim(), '<p>Public proof</p>')
    assert.equal(stripHtml(html, ' ', { quotes: true }).trim(), 'Public proof')
  }
  for (const start of ['<body>', '']) {
    assert.equal(verifiedText('<html><head><title>Internal</title><meta charset="utf-8">'+start+'<p>Public proof</p></html>').trim(), 'Public proof')
  }
})

test('#1242 the independent verifier handles nested hidden sections and reads only the actual time attribute', () => {
  const html = '<head><title>Metadata only</title></head>' +
    '<template><template>draft</template>also draft</template><svg/>' +
    '<script>if (a < b) document.write("unpublished")</script>' +
    '<p>Public &amp; visible <time title="datetime=\'2025-03-02\'">Mar 2</time></p>' +
    '<p>Next <time datetime="2026-03-04T00:00:00Z">Mar 4</time></p>'
  assert.equal(verifiedText(html), 'Public & visible Mar 2\nNext Mar 4 2026-03-04')
})

// Found on dazl.ai 2026-12-23: a plumbing company's homepage has one quote too many (style="..."">). dazl read its menu and nothing else, so
// the site was refused as another company's and its contacts were never looked for.
test('a stray quote in a tag does not swallow the rest of the page', () => {
  const tidy = (s: string) => s.replace(/\s+/g, ' ').trim()
  for (const tag of [`<section style="background: url('/a.jpg'); height: 5px"">`, `<section class="a" ">`, `<section class='a''>`, `<section data-x=5" class="b">`, `<section title=it's>`]) {
    const html = `<nav>Home</nav>${tag}<h1>Cape Metal</h1><p class="x">Call us</p></section><p>info@capemetal.example</p>`
    assert.equal(tidy(stripHtml(html)), 'Home Cape Metal Call us info@capemetal.example', tag)
    assert.match(visibleMarkup(html), /Cape Metal[\s\S]*info@capemetal\.example/, tag)
  }
})
test('a quoted value stays inside its tag, whatever it holds', () => {
  for (const tag of ['<a title="x > secret@hidden.example">', "<a title = 'x > secret@hidden.example'>", '<a title=\n"x > secret@hidden.example" b>', '<a/title="x > secret@hidden.example">', '<a b title="x > secret@hidden.example"/>']) {
    assert.equal(stripHtml(`${tag}shown</a>`).trim(), 'shown', tag)
    assert.doesNotMatch(plainText(visibleMarkup(`${tag}shown</a>`)), /secret/, tag)
  }
  assert.equal(tagEnd('<a title="never closed>', 0), '<a title="never closed>'.length, 'an unfinished tag shows nothing')
  assert.match(visibleMarkup('<div style="display:none"">secret</div><p>shown</p>'), /^(?!.*secret).*shown/, 'hidden text stays hidden')
})
test('many stray quotes stay fast', () => {
  const t0 = Date.now(); stripHtml('<p class="a"">x</p>'.repeat(40_000)); visibleMarkup('<p class="a"">x</p>'.repeat(40_000))
  assert.ok(Date.now() - t0 < 3000)
})
