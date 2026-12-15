import test from 'node:test'
import assert from 'node:assert/strict'
import { listingCountry } from '../lib/search/listing-country.ts'

test('one-country directories, registers and government sites give their country', () => {
  assert.equal(listingCountry('https://www.homeadvisor.com/rated.RoeslyPlumbing.147779274.html'), 'US')
  assert.equal(listingCountry('https://match.angi.com/rated.RoeslyPlumbing.147779274.html'), 'US')
  assert.equal(listingCountry('https://www.checkatrade.com/trades/plumbingheatingservices'), 'GB')
  assert.equal(listingCountry('https://trustedtraders.which.co.uk/plumber-in-norwich/'), 'GB')
  assert.equal(listingCountry('https://find-and-update.company-information.service.gov.uk/company/01238729'), 'GB')
  assert.equal(listingCountry('https://city.milwaukee.gov/plumbers.pdf'), 'US')
  assert.equal(listingCountry('https://homestars.com/companies/209952-hoerner-heating-plumbing'), 'CA')
  assert.equal(listingCountry('https://panoramafirm.pl/hydraulik/krakow'), 'PL')
})

test('a site that lists several countries gives the one in its address, or none', () => {
  assert.equal(listingCountry('https://www.bbb.org/us/il/algonquin/profile/plumber/norris-plumbing-llc-0654-1000106933'), 'US')
  assert.equal(listingCountry('https://www.bbb.org/ca/ns/halifax/profile/plumber/x-1'), 'CA')
  assert.equal(listingCountry('https://www.bbb.org/search?find_text=plumber'), null)
})

test('global sites, company websites and look-alike hosts give no country', () => {
  for (const url of ['https://www.yelp.com/biz/levain-bakery-new-york', 'https://www.linkedin.com/company/x', 'https://levainbakery.com/',
    'https://www.ferraracafe.co.uk/', 'https://notangi.com/rated.x', 'https://angi.com.evil.example/x', 'not a url'])
    assert.equal(listingCountry(url), null, url)
})
