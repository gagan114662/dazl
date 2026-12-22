import test from 'node:test'
import assert from 'node:assert/strict'
import { buyerNavigationLinks } from '../lib/scan/fetch-page.ts'

test('#1941 / #2407 buyer research keeps localized company links without treating article slugs as people pages', () => {
  const portyk = '<a href="/zespol">Poznaj nas</a><a href="/kontakt">ZAPYTAJ O PROJEKT</a>'
  const lab3 = '<a href="https://www.lab3.pl/o-nas">O Nas</a>'
  const article = '<a href="/zdrowie-psychiczne/zespol-aspergera/">Zespół Aspergera – objawy, diagnoza i leczenie</a>'

  assert.deepEqual({
    portyk: buyerNavigationLinks(portyk + lab3, 'https://portyk.com/'),
    lab3: buyerNavigationLinks(lab3, 'https://www.lab3.pl/'),
    article: buyerNavigationLinks(article, 'https://www.damian.pl/'),
  }, {
    portyk: ['https://portyk.com/zespol', 'https://portyk.com/kontakt'],
    lab3: ['https://www.lab3.pl/o-nas'],
    article: [],
  })
})

test('#1941 / #2407 a localized page name in a parent folder does not make an article a people page', () => {
  const about = '<a href="/pl/o-nas/">O nas</a>'
  const news = '<a href="/pl/o-nas/aktualnosci/">Aktualności</a>'
  const article = '<a href="/pl/o-nas/aktualnosci/aflofarm-ponownie-liderem-wsrod-firm-rodzinnych-w-wojewodztwie-lodzkim">Czytaj więcej</a>'
  const teamIndex = '<a href="/wp/equipa/index.html">Equipa</a>'

  assert.deepEqual(buyerNavigationLinks(about + news + article, 'https://aflofarm.com.pl/pl/'), [
    'https://aflofarm.com.pl/pl/o-nas/',
  ])
  assert.deepEqual(buyerNavigationLinks(teamIndex, 'https://odivelasnoticias.pt/wp/'), [
    'https://odivelasnoticias.pt/wp/equipa/index.html',
  ])
})
