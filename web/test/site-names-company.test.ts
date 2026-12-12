// A site is the company's own once one of its pages names the company. A name given with a branch or a description at its end
// is named by a page that prints the rest as one phrase and each left-out word somewhere.
import test from 'node:test'
import assert from 'node:assert/strict'
import { siteNamesCompany } from '../lib/discover/enrich.ts'
test('a name given with a branch or description at its end is named by its own site; shared or scattered words never are',()=>{
 const page='Jes Aguiar, Office Administrator at Royal LePage Realty Plus, brings over 20 years of experience. Our Oakville office. Royal LePage Realty Plus, Brokerage, independently owned and operated.'
 assert.equal(siteNamesCompany('Royal LePage Realty Plus Oakville, Brokerage','rlprealtyplus.com',page),true)
 assert.equal(siteNamesCompany('Royal LePage Realty Plus Oakville, Brokerage','rlprealtyplus.com',page.replace('Our Oakville office. ','')),false,'the left-out word must be printed too')
 assert.equal(siteNamesCompany('Royal Bank Oakville','other.example','The Royal Bank building. Oakville.'),false,'two words are not enough')
 assert.equal(siteNamesCompany('Royal LePage Realty Plus Oakville, Brokerage','other.example','Royal homes. LePage street. Realty news. Plus more. Oakville. Brokerage.'),false,'scattered words prove nothing')
 assert.equal(siteNamesCompany('Harbour HR','harbourhr.example','Harbour HR helps Oakville employers.'),true)
})
