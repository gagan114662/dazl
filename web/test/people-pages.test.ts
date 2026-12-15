import { test } from 'node:test'
import assert from 'node:assert/strict'
import { peoplePageKind, peoplePageKindOf, isPeoplePage, isPeoplePageExact } from '../lib/search/people-pages.ts'

// Research opens a company's own team (0), contact (1) and about (2) pages before its first turn. Until 2026-12-15 only English
// paths counted, so a Kraków plumber's /zespol or /kontakt and a Porto bakery's /quem-somos were never opened.
test('team, contact and about pages are recognised in the languages dazl searches in', () => {
  const team = ['/team', '/our-team', '/meet-the-team/', '/staff', '/leadership', '/zespol', '/nasz-zespol', '/zesp%C3%B3%C5%82', '/pl/kadra',
    '/equipa', '/a-nossa-equipa', '/equipe', '/notre-equipe', '/nuestro-equipo', '/mitarbeiter', '/de/unser-team', '/squadra', '/medewerkers', '/om-oss/ansatte']
  const contact = ['/contact', '/contact-us', '/contacts.html', '/kontakt', '/pl/kontakt/', '/kontakty', '/contacto', '/contactos', '/contato', '/contatti',
    '/nous-contacter', '/contactez-nous', '/impressum', '/mentions-legales', '/aviso-legal']
  const about = ['/about', '/about-us', '/aboutus', '/who-we-are', '/our-story', '/o-nas', '/o-firmie', '/quem-somos', '/sobre-nos', '/sobre-n%C3%B3s', '/sobre',
    '/quienes-somos', '/nosotros', '/a-propos', '/%C3%A0-propos', '/qui-sommes-nous', '/ueber-uns', '/%C3%BCber-uns', '/unternehmen', '/chi-siamo', '/over-ons']
  for (const p of team) assert.equal(peoplePageKind(p), 0, p)
  for (const p of contact) assert.equal(peoplePageKind(p), 1, p)
  for (const p of about) assert.equal(peoplePageKind(p), 2, p)
})

test('a team page under an about or contact section is still a team page, and other pages are none of these', () => {
  assert.equal(peoplePageKind('/about/team'), 0)
  assert.equal(peoplePageKind('/o-nas/zespol'), 0)
  assert.equal(peoplePageKind('/kontakt/o-nas'), 1)
  for (const p of ['/', '/blog/news', '/careers', '/oferta', '/produkty/hydraulika', '/sobre-el-producto', '/teamwork-tips', '/padaria/paes'])
    assert.equal(peoplePageKind(p), -1, p)
})

test('full addresses are read by their path only, never their host', () => {
  assert.equal(peoplePageKindOf('https://team.example.com/blog'), -1)
  assert.equal(peoplePageKindOf('https://hydraulik-krakow.pl/kontakt'), 1)
  assert.ok(isPeoplePage('https://padaria.pt/quem-somos'))
  assert.ok(!isPeoplePage('https://padaria.pt/produtos'))
})

test('upper-case paths and Turkish dotless i fold the same as lower case (CodeRabbit on #2232)', () => {
  assert.equal(peoplePageKind('/ZESP%C3%93%C5%81'), 0)
  assert.equal(peoplePageKind('/ZESPÓŁ'), 0)
  assert.equal(peoplePageKind('/Kontakt'), 1)
  assert.equal(peoplePageKind('/hakk%C4%B1m%C4%B1zda'), 2)
  assert.equal(peoplePageKind('/hakkımızda'), 2)
})

// Where the page being a people page is taken as proof that the people it names work for the company (discover/enrich.ts),
// a slug that only contains such a word is not enough: an article "people of the year" names guests, not staff.
test('the strict check needs a segment that is exactly a people page name, in any of the languages', () => {
  for (const u of ['https://acme.example/team', 'https://acme.example/about-us', 'https://firma.pl/zespol', 'https://firma.pl/pl/kontakt/',
    'https://padaria.pt/quem-somos', 'https://firma.de/impressum', 'https://firma.de/%C3%BCber-uns', 'https://acme.example/people/'])
    assert.ok(isPeoplePageExact(u), u)
  for (const u of ['https://acme.example/blog/people-of-the-year', 'https://acme.example/blog/meet-our-team-for-xmas', 'https://acme.example/',
    'https://firma.pl/aktualnosci/zespol-roku-2026', 'https://acme.example/teamwork'])
    assert.ok(!isPeoplePageExact(u), u)
})
