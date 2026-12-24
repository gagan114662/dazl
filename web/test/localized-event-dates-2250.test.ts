// #2250: the event's own day beats the article's publication day, whatever language the page writes it in. Wording is from real
// announcements read on 2026-12-20 (a German trade page and a German restaurant page, a French and a Spanish news page), with the
// companies and places replaced. Every case goes through checkLead, as a search does.
import assert from 'node:assert/strict'
import test from 'node:test'
import { checkLead } from '../lib/discover/check.ts'
import { dateMentions } from '../lib/scan/date-in-text.ts'
import { eventDateBound } from '../lib/scan/event-date-binding.ts'
import { evidenceExcerpt } from '../lib/search/hermes-verify.ts'
import type { DiscoveredLead } from '../lib/discover/agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const NOW = new Date('2026-12-20T12:00:00Z')
const URL_ = 'https://example.com/news/new-site'
const lead = (company: string, quote: string, day: string | null): DiscoveredLead => ({ company, domain: null, signal: quote, signal_date: day, evidence_url: URL_, evidence_quote: quote, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: 'Expansion' })
const article = (published: string | null, body: string) => `<html><head>${published ? `<script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', datePublished: published })}</script>` : ''}</head><body>${body}</body></html>`
const serve = (html: string) => (async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch
const check = (l: DiscoveredLead, html: string, reader?: string) => checkLead(l, reader ? [{ url: URL_, title: 'News', page_age: null, text: reader }] : [], serve(html), 12_000, NOW)

const EVENTS: [string, string, string, string, string][] = [
  ['German, article written before the event', 'NORD & WALD', 'Die NORD & WALD Gruppe eröffnet am 30. Oktober 2026 ihren zusätzlichen Hauptstandort in der Musterstraße 4 in Bremen.', '2026-10-30', '2026-10-26T08:38:21+00:00'],
  ['German, month spelled as in English', 'Bistro Nord', 'Bistro Nord eröffnet am 1. September 2026 ein neues Restaurant im Westpark in Bremen.', '2026-09-01', '2026-08-22T14:43:34+02:00'],
  ['German, the day first', 'Bistro Nord', 'Am 1. Oktober 2026 eröffnete Bistro Nord ein neues Restaurant im Westpark in Bremen.', '2026-10-01', '2026-10-05'],
  ['French', 'Clinique Aurora', 'La Clinique Aurora a ouvert sa deuxième succursale à Laval le 1er décembre 2026.', '2026-12-01', '2026-12-04'],
  ['Spanish', 'Redes Aurora', 'Redes Aurora inauguró el 9 de diciembre de 2026 sus nuevas oficinas en Cuenca.', '2026-12-09', '2026-12-10'],
  ['Portuguese', 'Grupo Aurora', 'O Grupo Aurora inaugurou em 9 de dezembro de 2026 a nova sede em Braga.', '2026-12-09', '2026-12-10'],
]
for (const [name, company, quote, day, published] of EVENTS) {
  test(`#2250 ${name}: the day the event sentence states is the event day, not the publication day`, async () => {
    const html = article(published, `<h1>${company} in Bremen</h1><p>${quote}</p>`)
    for (const reader of [undefined, `Pressemitteilung ${company} in Bremen ${quote} Mehr Nachrichten`]) {
      const r = await check(lead(company, quote, day), html, reader)
      assert.equal(r.date, day)
      assert.equal(r.date_on_page, true)
      assert.equal(r.date_on_page_field ?? null, null, 'a printed day is never called a markup day')
      assert.equal(r.signal_seen, true)
    }
  })
}

test('#2250 a publication day never replaces another day or month the event sentence states', async () => {
  for (const [company, quote] of [
    ['Clinique Aurora', 'Clinique Aurora a ouvert sa deuxième succursale à Laval le 3 mars 2026.'],
    ['Aurora Clinic', 'Aurora Clinic opened its second clinic in Laval in March 2026.'],
    ['Clinique Aurora', 'Clinique Aurora a ouvert sa deuxième succursale à Laval en mars 2026.'],
    ['Redes Aurora', 'Redes Aurora abrió sus nuevas oficinas en Cuenca en marzo de 2026.'],
  ]) {
    const r = await check(lead(company, quote, null), article('2026-12-12', `<p>${quote}</p>`))
    assert.equal(r.date, null, quote)
    assert.equal(r.date_on_page, false, quote)
  }
  // the same month, and no date at all, still take the article's own day
  for (const quote of ['Aurora Clinic opened its second clinic in Laval in December 2026.', 'Aurora Clinic opened its second clinic in Laval.']) {
    const r = await check(lead('Aurora Clinic', quote, null), article('2026-12-12', `<p>${quote}</p>`))
    assert.equal(r.date, '2026-12-12', quote)
    assert.equal(r.date_on_page, true, quote)
  }
})

test('#2250 control: an undated page stays held, even when the run supplied a day', async () => {
  for (const day of [null, '2026-10-30']) {
    const quote = 'Die NORD & WALD Gruppe eröffnet ihren zusätzlichen Hauptstandort in Bremen.'
    const r = await check(lead('NORD & WALD', quote, day), article(null, `<p>${quote}</p>`))
    assert.equal(r.date, null)
    assert.equal(r.date_on_page, false)
  }
})

test("#2250 control: a localized stamp, another company's day and a second event never date this event", () => {
  const day = '2026-12-10', opened = 'Clinique Aurora a ouvert sa deuxième succursale à Laval'
  const held: [string, string, string][] = [
    ['Clinique Aurora', `Publié le 10 décembre 2026 ${opened}.`, `${opened}.`],
    ['Clinique Aurora', `Mis à jour le 10 décembre 2026 ${opened}.`, `Mis à jour le 10 décembre 2026 ${opened}.`],
    ['Clinique Aurora', `${opened}. Publié par Clinique Aurora le 10 décembre 2026.`, `${opened}.`],
    ['Clinique Aurora', `${opened}, tandis que la ville a tenu un festival le 10 décembre 2026.`, ''],
    ['Clinique Aurora', `${opened} après que Zenith a fermé la sienne le 10 décembre 2026.`, ''],
    ['Clinique Aurora', 'Clinique Aurora félicite Zenith ouverte à Laval le 10 décembre 2026.', ''],
    ['Clinique Aurora', 'Clinique Aurora soutient la Clinique Zenith ouverte à Laval le 10 décembre 2026.', ''],
    ['Clinique Aurora', 'Clinique Aurora annonce que son client Zenith a ouvert le 10 décembre 2026.', ''],
    ['Clinique Aurora', 'Le cabinet qui conseille Clinique Aurora a ouvert un bureau le 10 décembre 2026.', 'Clinique Aurora a ouvert un bureau le 10 décembre 2026.'],
    ['Clinique Aurora', `${opened} et recrute avant le 10 décembre 2026.`, ''],
    ['Clinique Aurora', 'Clinique Aurora recrute une hygiéniste avant le 10 décembre 2026.', ''],
    ['Aurora Praxis', 'Aurora Praxis veröffentlicht am 10. Dezember 2026 Neuer Standort in Bremen.', ''],
    ['Aurora Praxis', 'Der Kunde der Firma Aurora Praxis eröffnet am 10. Dezember 2026 einen Standort.', 'Aurora Praxis eröffnet am 10. Dezember 2026 einen Standort.'],
    ['Aurora Praxis', 'Aurora Praxis eröffnet einen Standort in Bremen, nachdem Zenith am 10. Dezember 2026 schloss.', ''],
    ['Redes Aurora', 'Redes Aurora recibe solicitudes hasta el 10 de diciembre de 2026.', ''],
  ]
  // "am <day>" without a reported event: stamps, deadlines and due dates (review of this change)
  for (const said of ['Stand am 10. Dezember 2026', 'abgerufen am 10. Dezember 2026', 'zuletzt geprüft am 10. Dezember 2026', 'hat am 10. Dezember 2026 aktualisiert', 'wurde am 10. Dezember 2026 zuletzt geändert', 'Anmeldeschluss am 10. Dezember 2026', 'Rechnung zahlbar am 10. Dezember 2026', 'lädt am 10. Dezember 2026 zum Tag der offenen Tür', 'schließt am 10. Dezember 2026 den Standort'])
    held.push(['Aurora Praxis', `Aurora Praxis ${said}.`, ''])
  for (const [company, page, quote] of held) assert.equal(eventDateBound(day, page, quote || page, company).bound, false, page)
  assert.equal(eventDateBound(day, `${opened} le 10 décembre 2026.`, `${opened} le 10 décembre 2026.`, 'Clinique Aurora').bound, true)
  const perfect = 'Aurora Praxis hat am 10. Dezember 2026 einen Standort in Bremen eröffnet.'
  assert.equal(eventDateBound(day, perfect, perfect, 'Aurora Praxis').bound, true)
})

test('#2250 localized and day-first dates read as one calendar day; ordinary numbers do not', () => {
  for (const [text, day] of [['26. Okt. 2026', '2026-10-26'], ['3. März 2026', '2026-03-03'], ['10 diciembre, 2026', '2026-12-10'], ['17 AOÛT 2026', '2026-08-17'], ['10 juillet 2026', '2026-07-10'], ['1 de março de 2026', '2026-03-01'], ['10-Dec-2026', '2026-12-10'], ['Posted 10 December 2026', '2026-12-10']])
    assert.deepEqual(dateMentions(text).map(m => m.day), [day], text)
  for (const text of ['We hired 15. September 2026 was busy.', '31 février 2026', 'mars 2026', '10 clinics in 2026'])
    assert.deepEqual(dateMentions(text), [], text)
})

test('#2250 the excerpt the research step reads keeps a day-first or localized event sentence of a long page', () => {
  const filler = 'General information about our services and history. '.repeat(400)
  for (const day of ['December 10, 2026', '10 December 2026', '10 décembre 2026', '30. Oktober 2026'])
    assert.ok(evidenceExcerpt(`${filler}Aurora Clinic opened on ${day}. ${filler}`, 1600, [], 'event').includes(day), day)
})

test('#2250 the Spanish ordinal is not a source attribution', () => {
  const quote = 'Redes Aurora abrió su segundo local el 10 de diciembre de 2026.'
  assert.equal(eventDateBound('2026-12-10', quote, quote, 'Redes Aurora').bound, true)
  const attributed = 'Redes Aurora segundo outra empresa abriu uma loja em 10 de dezembro de 2026.'
  assert.equal(eventDateBound('2026-12-10', attributed, attributed, 'Redes Aurora').bound, false)
})

test('#2250 the founding month and year are background, but a competing event month still counts', async () => {
  for (const [quote, expected] of [
    ['Founded in March 2020, Aurora Clinic opened its second clinic in Laval.', true],
    ['Founded in March 2020, Aurora Clinic opened its second clinic in Laval in November 2026.', false],
  ] as const) {
    const r = await check(lead('Aurora Clinic', quote, null), article('2026-12-12', `<p>${quote}</p>`))
    assert.equal(r.date === '2026-12-12' && r.date_on_page, expected, quote)
  }
})
