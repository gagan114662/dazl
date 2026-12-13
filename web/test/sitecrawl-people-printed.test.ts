// Order D, the code check alone: a {name, title} pair from the model is kept only when the page prints both, as given, near each other.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contactPaths, homeLinks, peoplePagePrompt, peoplePageText, pickedPeopleLinks, printedPeople, PEOPLE_FIRST } from '../lib/connectors/sitecrawl.ts'

const URL_ = 'https://keelrope.example/team'
const kept = (people: unknown, text: string, roles?: string) => printedPeople({ people }, text, URL_, roles).map(f => f.value)
const TEXT = 'Since 2019 the yard has been run by Mara Quill, who is the yard foreman. Moorings are with Tobin Ashgrove, our harbour master. '
  + 'The sail loft was founded long ago and has moved twice along the quay since then, as the old photographs in the office show. Dana Leeson keeps the books. Senior rigger: Ines Calder.'

test('a pair the page prints, name and title as given and near each other, is kept with the page as its source', () => {
  const got = printedPeople({ people: [{ name: 'Mara Quill', title: 'yard foreman' }, { name: ' Tobin  Ashgrove ', title: 'harbour master' }, { name: 'Ines Calder', title: 'Senior rigger' }] }, TEXT, URL_)
  assert.deepEqual(got.map(f => f.value).sort(), ['Ines Calder, Senior rigger', 'Mara Quill, yard foreman', 'Tobin Ashgrove, harbour master'], 'the title may stand before or after the name')
  assert.ok(got.every(f => f.kind === 'person' && f.url === URL_))
})
for (const [why, pair] of [
  ['a name the page does not print', { name: 'Odette Marlow', title: 'yard foreman' }],
  ['a title the page does not print', { name: 'Mara Quill', title: 'Managing Director' }],
  ['a title in another case than the page prints', { name: 'Mara Quill', title: 'Yard Foreman' }],
  ['a translated or reworded title', { name: 'Mara Quill', title: 'foreman of the yard' }],
  ['a name that is only part of a longer printed name', { name: 'Dana Lee', title: 'keeps the books' }],
  ['a title that is only part of a longer printed word', { name: 'Mara Quill', title: 'yard fore' }],
  ['a title printed far from the name', { name: 'Mara Quill', title: 'Senior rigger' }],
  ['a title that stands by another listed person', { name: 'Mara Quill', title: 'harbour master' }],
  ['words of the page that are not a name', { name: 'The sail loft', title: 'founded' }],
  ['a one-word name', { name: 'Mara', title: 'yard foreman' }],
  ['a job title offered as the name', { name: 'Senior rigger', title: 'Ines Calder' }],
  ['a job title in capitals offered as the name', { name: 'Managing Director', title: 'harbour master' }],
  ['another person offered as the title', { name: 'Tobin Ashgrove', title: 'Mara Quill' }],
  ['a title that contains the name', { name: 'Mara Quill', title: 'Mara Quill, who is the yard foreman' }],
  ['a title longer than a title', { name: 'Mara Quill', title: 'who is the yard foreman. Moorings are with Tobin Ashgrove, our harbour master' }],
  ['a missing title', { name: 'Mara Quill' }], ['a missing name', { title: 'yard foreman' }], ['a non-text field', { name: 'Mara Quill', title: 7 }], ['not a pair', 'Mara Quill, yard foreman'],
] as const) test(`refused: ${why}`, () => {
  assert.deepEqual(kept([pair, { name: 'Tobin Ashgrove', title: 'harbour master' }], TEXT), ['Tobin Ashgrove, harbour master'], 'the true pair beside it is still kept')
})
test('near means within eighty characters, whoever else is or is not on the page', () => {
  const between = (gap: number) => ` ${'x'.repeat(gap - 2)} `
  const page = (gap: number) => `The yard is run by Mara Quill${between(gap)}yard foreman of the whole place.`
  const one = [{ name: 'Mara Quill', title: 'yard foreman' }]
  assert.deepEqual(kept(one, page(80)), ['Mara Quill, yard foreman'])
  assert.deepEqual(kept(one, `yard foreman${between(80)}Mara Quill`), ['Mara Quill, yard foreman'])
  assert.deepEqual(kept(one, page(81)), [], 'one character further and the title is not this person\'s')
  assert.deepEqual(kept(one, `yard foreman${between(81)}Mara Quill and, much later on the page, ${page(200)}`), [])
})
test('an answer that is not a list of people names nobody', () => {
  for (const answer of [null, undefined, 'Mara Quill', [], {}, { people: null }, { people: 'Mara Quill, yard foreman' }, { people: { name: 'Mara Quill', title: 'yard foreman' } }]) assert.deepEqual(printedPeople(answer, TEXT, URL_), [], JSON.stringify(answer))
})
test('a role that has ended, or one the search rules out, is not kept even when printed', () => {
  const text = 'Our founder Mara Quill, yard foreman until 2021, still visits. Tobin Ashgrove, former harbour master, retired last spring after many years on the quay.'
  assert.deepEqual(kept([{ name: 'Mara Quill', title: 'yard foreman until 2021' }, { name: 'Tobin Ashgrove', title: 'former harbour master' }], text), [])
})
test('a name-shaped title is a title only when its words say so: by the search\'s own roles, or as a title any organisation uses', () => {
  const text = 'The yard is run by Mara Quill, Yard Foreman. The books are kept by Tobin Ashgrove, Managing Director.'
  assert.deepEqual(kept([{ name: 'Mara Quill', title: 'Yard Foreman' }], text), [], 'with no roles, two capitalised words by a name could be a second person')
  assert.deepEqual(kept([{ name: 'Mara Quill', title: 'Yard Foreman' }], text, 'Yard foreman; Bosun'), ['Mara Quill, Yard Foreman'])
  assert.deepEqual(kept([{ name: 'Tobin Ashgrove', title: 'Managing Director' }], text), ['Tobin Ashgrove, Managing Director'])
})
test('names in any script or with accents are kept as printed; at most eight people a page', () => {
  assert.deepEqual(kept([{ name: 'Maëlle Kerbrat', title: "responsable de l'atelier" }, { name: 'José Núñez-Ortega', title: 'jefe de taller' }, { name: '田中 太郎', title: '工場長' }],
    "L'atelier est dirigé par Maëlle Kerbrat, responsable de l'atelier. El taller lo lleva José Núñez-Ortega, jefe de taller. 田中 太郎 工場長 です。").sort(),
    ['José Núñez-Ortega, jefe de taller', "Maëlle Kerbrat, responsable de l'atelier", '田中 太郎, 工場長'])
  const names = ['Ada Brook', 'Bea Croft', 'Cal Dunne', 'Dee Eames', 'Eli Frost', 'Fay Grove', 'Gus Hale', 'Hal Innes', 'Ivy Joyce', 'Jon Keane']
  assert.equal(kept(names.map(name => ({ name, title: 'deckhand' })), names.map(n => `${n}, deckhand.`).join(' ')).length, 8)
})
test('what the model is sent is what its answer is checked against: the shown page, without quoted third parties or former staff', () => {
  const html = `<html><body><h1>Team</h1><p>The yard is run by Mara Quill, who is the yard foreman.</p><div class="testimonial"><p>Great work, says Odette Marlow, Owner of Marlow Ferries.</p></div><section aria-label="Former team"><p>Tobin Ashgrove, harbour master</p></section><script>var x = "Ines Calder, Senior Rigger"</script></body></html>`
  const text = peoplePageText(html)
  assert.ok(text.includes('Mara Quill, who is the yard foreman')); assert.ok(!/Odette|Tobin|Ines/.test(text), text)
  assert.deepEqual(kept([{ name: 'Mara Quill', title: 'yard foreman' }, { name: 'Odette Marlow', title: 'Owner' }, { name: 'Tobin Ashgrove', title: 'harbour master' }], text), ['Mara Quill, yard foreman'])
  assert.equal(peoplePageText('<html><body><div class="testimonial"><p>never closed'), '', 'a page whose quoted section cannot be cut is not sent at all')
  assert.ok(peoplePageText(`<p>${'word '.repeat(5000)}</p>`).length <= 6000)
  const prompt = peoplePagePrompt(text, 'Yard foreman; Bosun')
  assert.ok(prompt.includes('Yard foreman; Bosun') && prompt.includes('Mara Quill'))
  assert.doesNotMatch(peoplePagePrompt(text), /wants to reach/, 'a search with no roles names none')
  assert.doesNotMatch(peoplePagePrompt('TEXT').replace(/TEXT[\s\S]*$/, ''), /founder|owner|ceo|director|manager|dentist|doctor|clinic/i, 'the instructions name no title and no trade')
})
test('the people paths lead the list, the linked spelling once; the links offered to the model are the site\'s own plain pages', () => {
  const home = new URL('https://keelrope.example/')
  const html = '<a href="/staff/">Staff</a><a href="/careers">Jobs</a><a href="/about">About <b>us</b></a><a href="/about">again</a><a href="https://keelrope.example/yard?tab=2">Yard</a><a href="http://keelrope.example/old">Old</a><a href="https://other.example/team">Other</a><a href="/files/price-list.pdf">Prices</a><a href="/sign-in">Sign in</a><a href="/empty"> </a><a href="/">Home</a>'
  assert.deepEqual(contactPaths(html, home).slice(0, 8), ['/about', '/staff/', '/team', '/our-team', '/leadership', '/contact', '/people', '/contact-us'])
  assert.deepEqual(contactPaths('', home).slice(0, 7), PEOPLE_FIRST, 'with nothing linked, the seven are tried in order')
  assert.ok(contactPaths(html + PEOPLE_FIRST.map(p => `<a href="/about${p}">x</a><a href="/company${p}">x</a>`).join(''), home).length === 16, 'two more paths than can be pages beside home, however many are linked')
  assert.deepEqual(homeLinks(html, home), [{ text: 'Staff', path: '/staff/' }, { text: 'Jobs', path: '/careers' }, { text: 'About us', path: '/about' }])
  const links = homeLinks(html, home)
  assert.deepEqual(pickedPeopleLinks({ links: [3, 3, 1, 2, 4, -1, 1.5, '2'] }, links), ['/about', '/staff/', '/careers'], 'existing links only, each once, three at most')
  for (const a of [null, {}, { links: 'all' }, { links: [{ n: 1 }] }, [1]]) assert.deepEqual(pickedPeopleLinks(a, links), [])
  const hostile = '<a href="/x">'.repeat(40_000); const t0 = Date.now(); homeLinks(hostile, home); assert.ok(Date.now() - t0 < 1500, 'unclosed anchors are read in bounded time')
})
