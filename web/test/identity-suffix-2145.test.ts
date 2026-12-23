import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as sc from '../lib/connectors/sitecrawl.ts'

// #2145: the homepage identity check refused a firm's own correct site because the lead name carried a professional-form suffix
// (LLP, Professional Corporation) that the homepage drops. Fictional firms; the page is a sample shaped like a small firm's homepage.
const page = (name: string, extra = '') => `<html><body><h1>${name}</h1><p>Chartered professional accountants. 400, 123 8 Ave SW, Calgary, AB T2P 1B3</p>${extra}<a href="/contact">Contact</a></body></html>`
const reasonFor = async (company: string, homeName: string) => {
  const home = page(homeName)
  const get: sc.Get = async url => {
    const u = new URL(url)
    if (u.pathname === '/robots.txt') return { status: 200, body: 'User-agent: *\nAllow: /', finalUrl: url }
    return u.pathname === '/' ? { status: 200, body: home, finalUrl: url } : { status: 404, body: '', finalUrl: url }
  }
  return (await sc.crawlSite('example-firm.ca', get, 0, company)).reason
}

test('#2145 a lead name with a professional-form suffix matches the homepage that drops it', async () => {
  assert.notEqual(await reasonFor('Birchwood Tax LLP', 'Birchwood Tax'), 'name_mismatch')
  assert.notEqual(await reasonFor('Birchwood Tax Professional Corporation', 'Birchwood Tax'), 'name_mismatch')
  assert.notEqual(await reasonFor('Birchwood Tax, CPA', 'Birchwood Tax'), 'name_mismatch')
  assert.notEqual(await reasonFor('Lindqvist Professional Corporation', 'Lindqvist'), 'name_mismatch')
})

test('#2145 control: a homepage naming a different firm is still refused', async () => {
  assert.equal(await reasonFor('Birchwood Tax LLP', 'Northline Marketing'), 'name_mismatch')
  assert.equal(await reasonFor('Birchwood Tax LLP', 'Birchwood Dental'), 'name_mismatch')
})

test('#2145 control: a short stem keeps the whole name, so "Ace LLP" is not matched by any page that says "Ace"', async () => {
  assert.equal(await reasonFor('Ace LLP', 'Ace Hardware'), 'name_mismatch')
  assert.equal(sc.identityNorm('Ace LLP'), 'acellp')
})

test('#2145 control: names without a trailing form behave as before, and a form word inside the name is kept', () => {
  assert.equal(sc.identityNorm('Birchwood Tax'), 'birchwoodtax')
  assert.equal(sc.identityNorm('PC Solutions Group'), 'pcsolutions')
  assert.equal(sc.identityNorm('Birchwood Tax LLP'), 'birchwoodtax')
  assert.equal(sc.identityNorm('Birchwood Tax LLC'), 'birchwoodtax')
})

test('#2145 control: a stem that is only the start of a different firm\'s name is refused (Summit Partners LLP vs Summit Partners Wealth Management)', async () => {
  assert.equal(await reasonFor('Summit Partners LLP', 'Summit Partners Wealth Management'), 'name_mismatch')
  assert.notEqual(await reasonFor('Summit Partners LLP', 'Summit Partners'), 'name_mismatch')
  assert.notEqual(await reasonFor('Summit Partners LLP', 'Calgary Tax | Summit Partners'), 'name_mismatch')
  assert.notEqual(await reasonFor('Summit Partners LLP', 'Summit Partners LLP'), 'name_mismatch')
})

test('#2145 control: the stem only in running text, not in a name field, is refused; the full name in running text is accepted as before', async () => {
  const body = (t: string) => `<html><head><title>Welcome</title></head><body><h1>Home</h1><p>${t}</p><p>400, 123 8 Ave SW, Calgary, AB</p></body></html>`
  const rf = async (html: string) => {
    const get: sc.Get = async url => { const u = new URL(url); if (u.pathname === '/robots.txt') return { status: 200, body: 'User-agent: *\nAllow: /', finalUrl: url }; return u.pathname === '/' ? { status: 200, body: html, finalUrl: url } : { status: 404, body: '', finalUrl: url } }
    return (await sc.crawlSite('example-firm.ca', get, 0, 'Summit Partners LLP')).reason
  }
  assert.equal(await rf(body('We work with Summit Partners Wealth Management.')), 'name_mismatch')
  assert.notEqual(await rf(body('Summit Partners LLP, chartered accountants.')), 'name_mismatch')
})

test('#2145 control: a matching name field a visitor cannot see (commented, scripted, templated, hidden) does not satisfy the stem rule', async () => {
  const rf = async (head: string) => {
    const html = `<html><head><title>Welcome</title>${head}</head><body><h1>Home</h1>${head.startsWith('<') ? '' : head}<p>400, 123 8 Ave SW, Calgary, AB</p></body></html>`
    const get: sc.Get = async url => { const u = new URL(url); if (u.pathname === '/robots.txt') return { status: 200, body: 'User-agent: *\nAllow: /', finalUrl: url }; return u.pathname === '/' ? { status: 200, body: html, finalUrl: url } : { status: 404, body: '', finalUrl: url } }
    return (await sc.crawlSite('example-firm.ca', get, 0, 'Summit Partners LLP')).reason
  }
  for (const h of ['<!-- <h1>Summit Partners</h1> -->', '<script>var t = "<h1>Summit Partners</h1>"</script>', '<template><h1>Summit Partners</h1></template>', '<h1 hidden>Summit Partners</h1>', '<div aria-hidden="true"><h1>Summit Partners</h1></div>', '<div style="display:none"><title>Summit Partners</title></div>']) {
    assert.equal(await rf(h), 'name_mismatch', h)
  }
  assert.notEqual(await rf('<h1>Summit Partners</h1>'), 'name_mismatch')
})

test('a tagline after the listed name is not part of the name', () => {
  const name = 'Harbour Electricals - Licensed Electrical Contractor'
  assert.equal(sc.nameOnPage(name, 'x', 'Certified Electricians - HARBOUR ELECTRICALS | Hire us'), true)
  assert.equal(sc.nameOnPage('Harbour Electricals | Panel Upgrades', 'x', 'Harbour Electricals'), true)
  assert.equal(sc.nameOnPage(name, 'weoncehiredharbourelectricals', 'Northline Marketing'), false, 'named only in passing')
  assert.equal(sc.nameOnPage(name, 'x', 'Harbour Electricals Supply Depot'), false, 'a longer name is another business')
  assert.equal(sc.nameOnPage('Harbour - Licensed Electrical Contractor', 'x', 'Harbour'), false, 'one shared word is not a name')
  assert.equal(sc.nameOnPage('Smith-Jones Roofing', 'x', 'Smith'), false, 'a hyphen inside a name is no tagline')
})
