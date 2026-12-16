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

test('a branch of a brand on the brand\'s own website is named by it; another website or a missing branch word is not',()=>{
 const page='Intelligent Office. Virtual offices and meeting rooms in Oakville, Ontario. Meet the Team Bibi Raghubar Office Manager'
 assert.equal(siteNamesCompany('Intelligent Office Oakville','intelligentoffice.com',page),true)
 assert.equal(siteNamesCompany('Intelligent Office Oakville','intelligentoffice.com',page.replace('in Oakville, Ontario','in Ontario')),false,'the branch word must be printed')
 assert.equal(siteNamesCompany('Intelligent Office Oakville','officelistings.example',page),false,'not the brand\'s website')
 assert.equal(siteNamesCompany('Intelligent Office Oakville','intelligentoffice.com','Smart, intelligent design. Office space in Oakville.'),false,'the brand must be printed as one phrase')
 assert.equal(siteNamesCompany('Bay Inn Oakville','bayinn.example','Bay Inn hotel. Rooms in Oakville.'),false,'a short website name says too little')
})
