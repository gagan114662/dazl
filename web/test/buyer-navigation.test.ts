import test from 'node:test'
import assert from 'node:assert/strict'
import * as reader from '../lib/scan/fetch-page.ts'

const links=(html:string,base:string):string[] => (reader as unknown as {buyerNavigationLinks?:(html:string,base:string)=>string[]}).buyerNavigationLinks?.(html,base)??[]
test('buyer navigation retains actual same-origin staff and news URLs instead of guessing paths',()=>{
 const html='<a href="/about/staff-members/">Our staff</a><a href="/news/launch?year=2026&amp;region=ca">News</a><a href="/about/staff-members/">Staff again</a>'
 assert.deepEqual(links(html,'https://company.example/'),['https://company.example/about/staff-members/','https://company.example/news/launch?year=2026&region=ca'])
})
test('navigation cannot introduce off-origin, credential-bearing, non-HTTPS or executable targets',()=>{
 const html='<a href="https://other.example/team">Other company</a><a href="https://u:***@company.example/team">Credentials</a><a href="javascript:alert(1)">Team</a><a href="http://company.example/team">HTTP</a><a href="https://company.example:444/team">Port</a><a href="/staff/">Staff</a>'
 assert.deepEqual(links(html,'https://company.example/'),['https://company.example/staff/'])
})

test('data attributes and script strings are not observed navigation anchors',()=>{
 assert.deepEqual(links(`<a data-href="/staff/">Fake staff</a><script>const s='<a href="/team/">Fake</a>'</script>`,'https://company.example/'),[])
})


// Seen on a staging search: research opened these three links under the news
// article's path, where each answers 404, while the page's base address puts
// them under /en/, where each answers 200.
test('buyer navigation resolves relative links against the page\'s declared base address',()=>{
 const page='https://giorno-dentale.pl/en/aktualnosci/druga-stomatologia-giorno-dentale-zostala-otwarta-w-krakowie'
 const html=`<head><base href="https://giorno-dentale.pl/en/"></head><body><ul class="menu-list">
    <li ><a href="o-nas">About us</a></li>
    <li ><a href="uslugi">Services</a></li>
    <li ><a href="zespol">Doctors</a></li>
    <li ><a href="kontakt">Dentistry and contacts</a></li>
  </ul></body>`
 assert.deepEqual(links(html,page),[
  'https://giorno-dentale.pl/en/o-nas',
  'https://giorno-dentale.pl/en/zespol',
  'https://giorno-dentale.pl/en/kontakt',
 ])
})
