import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractContacts, extractPeople } from '../lib/connectors/sitecrawl.ts'

// #2156: Austin agency pages that sitecrawl already visits but reads nothing from — the site is
// known, yet no named buyer and no published email survives extraction. Each fixture follows the
// shape of a real page, with made-up companies, people and addresses: a plus-tagged role mailbox in
// JSON-LD, an array-valued contactPoint email, JSON-LD founders with no jobTitle, and a team grid
// that carries each name in a linked heading with its title in the heading below.

const emails = (html: string, url: string, site: string) => extractContacts(html, url, site).filter(f => f.kind === 'email').map(f => f.value)
const people = (html: string, url: string) => extractPeople(html, url).map(f => f.value)

test('a published plus-tagged role mailbox in JSON-LD is found, exactly as published', () => {
  const home = (email: string) => `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Brindlecove Search","url":"https://www.brindlecovesearch.example/","email":"${email}"}</script></head><body><h1>Brindlecove Search</h1><p>Austin search marketing, measured in revenue.</p></body></html>`
  assert.deepEqual(emails(home('info+site@brindlecovesearch.example'), 'https://www.brindlecovesearch.example/', 'brindlecovesearch.example'), ['info+site@brindlecovesearch.example'])
  // control: a plus-tagged personal mailbox is not a role mailbox, with or without the tag
  assert.deepEqual(emails(home('jane+news@brindlecovesearch.example'), 'https://www.brindlecovesearch.example/', 'brindlecovesearch.example'), [])
})

test('an array-valued contactPoint email yields every published role address', () => {
  const home = `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Fernhollow Digital","url":"https://www.fernhollowdigital.example/","contactPoint":{"@type":"ContactPoint","contactType":"Customer Support","email":["hello@fernhollowdigital.example","contactus@fernhollowdigital.example"]}}</script></head><body><h1>Fernhollow Digital</h1></body></html>`
  assert.deepEqual(emails(home, 'https://www.fernhollowdigital.example/', 'fernhollowdigital.example').sort(), ['contactus@fernhollowdigital.example', 'hello@fernhollowdigital.example'])
})

test("JSON-LD founders of the page's own organisation are listed without a jobTitle; a title-less employee is not", () => {
  const home = `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Fernhollow Digital","founders":[{"@type":"Person","name":"Nolan McTavish"},{"@type":"Person","name":"Ravi Lindqvist"}],"employee":[{"@type":"Person","name":"Kit Arden"}]}</script></head><body><h1>Fernhollow Digital</h1></body></html>`
  assert.deepEqual(people(home, 'https://www.fernhollowdigital.example/'), ['Nolan McTavish, Founder', 'Ravi Lindqvist, Founder'])
})

const TEAM_PAGE = `<html><body>
<nav><ul><li><a href="/">Home</a></li><li><a href="/services/">Services</a></li><li><a href="/contact/">Contact Us</a></li></ul></nav>
<h1>Meet the Team</h1>
<p>We are a digital marketing agency in Austin, Texas, and our strategists, analysts and creatives help growing brands turn search, social and paid media into revenue that owners can measure. Every engagement begins with research and ends with reporting that a client can actually read and act on.</p>
<div class="team-grid">
<div class="member"><h2><a href="/our-team/marisol-penhallow/">Marisol Penhallow</a></h2><h3>CEO</h3></div>
<div class="member"><h2><a href="/our-team/nolan-mctavish/">Nolan McTavish</a></h2><h3>Co-Founder</h3></div>
<div class="member"><h2><a href="/our-team/ravi-lindqvist/">Ravi Lindqvist</a></h2><h3>Co-Founder</h3></div>
<div class="member"><h2><a href="/our-team/tessa-quinlan/">Tessa Quinlan</a></h2></div>
</div>
<div class="testimonial"><p>They rebuilt our pipeline and the board finally gets reporting it trusts.</p><p>Ingrid Solvang</p><p>Founder</p></div>
<p>Offices on Wren Hollow Road, minutes from downtown, with parking for clients who visit in person and coffee for anyone who stays to talk through the numbers.</p>
</body></html>`

test('a team grid of linked name headings over title headings lists the titled leaders only', () => {
  // Marisol, Nolan and Ravi pair with the title heading under their name; Tessa Quinlan's linked
  // heading has no title under it, the nav's "Contact Us" is a control label, and Ingrid Solvang
  // sits in a testimonial block: none of them is listed.
  assert.deepEqual(people(TEAM_PAGE, 'https://www.fernhollowdigital.example/about/our-team/'), ['Marisol Penhallow, CEO', 'Nolan McTavish, Co-Founder', 'Ravi Lindqvist, Co-Founder'])
})

test('control: a contact page with a visible role address and a personal address is unchanged', () => {
  const contact = `<html><body><h1>Contact</h1><p>Reach the studio at <a href="mailto:info@quillfernmedia.example">info@quillfernmedia.example</a> for new business, or write to <a href="mailto:wren@quillfernmedia.example">wren@quillfernmedia.example</a> about an existing engagement.</p></body></html>`
  assert.deepEqual(emails(contact, 'https://quillfernmedia.example/contact/', 'quillfernmedia.example'), ['info@quillfernmedia.example'])
})

test('control: the common name-and-title paragraph shape on an about page is unchanged', () => {
  const about = `<html><body><h1>About Our Practice</h1>
<p>Our practice has cared for families in the neighbourhood for over twenty years, offering gentle dentistry, honest advice and appointments that run on time for busy parents and their children.</p>
<p>Daniel Kim</p><p>Founder</p>
<footer><a href="mailto:info@brightpathdental.example">info@brightpathdental.example</a></footer></body></html>`
  assert.deepEqual(people(about, 'https://brightpathdental.example/about'), ['Daniel Kim, Founder'])
})

test('heading controls and off-site actions never become named team members', () => {
  const profile = '<a href="/our-team/ravi-lindqvist/">Ravi Lindqvist</a>'
  for (const control of [
    '<button>Ravi Lindqvist</button>',
    '<span role="button">Ravi Lindqvist</span>',
    '<a role="button" href="/action">Ravi Lindqvist</a>',
    '<a href="https://outside.example/profile">Ravi Lindqvist</a>',
    '<a href="#">Ravi Lindqvist</a>',
  ]) {
    const names = people(TEAM_PAGE.replace(profile, control), 'https://www.fernhollowdigital.example/about/our-team/')
    assert.deepEqual(names, ['Marisol Penhallow, CEO', 'Nolan McTavish, Co-Founder'], control)
  }
})

test('a button before the first title cannot supply a buyer name', () => {
  const page = TEAM_PAGE.replace('<a href="/our-team/marisol-penhallow/">Marisol Penhallow</a>', '<button>Marisol Penhallow</button>')
  const url = 'https://www.fernhollowdigital.example/about/our-team/'
  assert.deepEqual(people(page, url), ['Nolan McTavish, Co-Founder', 'Ravi Lindqvist, Co-Founder'])
  for (const href of ['/services/nolan-mctavish/', '/our-team/different-name/', 'https://outside.example/our-team/nolan-mctavish/']) {
    assert.deepEqual(people(page.replace('/our-team/nolan-mctavish/', href), url), ['Ravi Lindqvist, Co-Founder'])
  }
  const separated = page.replace('Nolan McTavish</a></h2><h3>', 'Nolan McTavish</a></h2></div><div><h3>')
  assert.deepEqual(people(separated, url), ['Ravi Lindqvist, Co-Founder'])
})
