import { test } from 'node:test'
import assert from 'node:assert/strict'
import { peoplePageKind, peoplePageKindOf, isPeoplePage } from '../lib/search/people-pages.ts'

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
