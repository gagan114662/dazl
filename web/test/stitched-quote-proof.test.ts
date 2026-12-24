import test from 'node:test'
import assert from 'node:assert/strict'
import {verifyBuyerEvidence} from '../lib/search/hermes-verify.ts'
import {isShown,type CheckedLead} from '../lib/discover/check.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const url='https://lumen.example/about'
const a='Lumen Properties has 28 agents working across the Oakville region.'
const b='Lumen Properties was founded in 2020 by Renee Martin.'
const page={url,title:'About Lumen Properties',page_age:null,text:'Welcome. '+a+' We love what we do and our clients tell us so every week. '+b+' Renee Martin, Office Manager. renee.martin@lumen.example.'}
const lead={company:'Lumen Properties',domain:null,person:null,title:null,email:null,signal:'Lumen Properties is a brokerage',why:'Staff breakfasts',evidence_url:url,proof:'listed',confidence:'medium'} as unknown as CheckedLead
const answer=(quote:string)=>({domain:'lumen.example',person:'Renee Martin',title:'Office Manager',person_source_url:url,email:'renee.martin@lumen.example',email_source_url:url,evidence_url:url,evidence_quote:quote,signal:'Lumen Properties is a brokerage with 28 agents, a fit for wholesale pastry supply',why:'Staff breakfasts',competitive_relation:'end_buyer'})
test('a quote stitched with an ellipsis is repaired to its longest passage that is literally on the page',async()=>{
 for(const joiner of [' … ',' ... ',' [...] ',' […] ']){
  const got=await verifyBuyerEvidence(lead,[page],answer('28 agents working across the Oakville region'+joiner+b))
  assert.equal(got.proof,'confirmed',joiner);assert.equal(isShown(got),true,'a verified contact must not be held for quote formatting: '+joiner)
  assert.equal(got.evidence_quote,b,'the saved quote is one continuous passage from the page, never the stitched text')
  assert.ok(page.text.includes(got.evidence_quote!));assert.equal(got.email,'renee.martin@lumen.example')
 }
})
test('a stitched quote with no passage on the page stays held, and short fragments cannot stand in as proof',async()=>{
 for(const quote of ['Lumen Properties caters weekly breakfasts … for two hundred staff in Oakville','28 agents … Renee Martin … founded in 2020']){
  const got=await verifyBuyerEvidence(lead,[page],answer(quote))
  assert.equal(isShown(got),false,quote);assert.equal(got.quote_on_page,false)
 }
})
test('an unstitched quote that is not on the page is never rewritten into a different passage',async()=>{
 const got=await verifyBuyerEvidence(lead,[page],answer('Lumen Properties orders pastries for its 28 agents every Friday.'))
 assert.equal(isShown(got),false);assert.equal(got.quote_on_page,false)
})
test('a verbatim quote that runs over two sentences on a page naming the company proves itself',async()=>{
 const got=await verifyBuyerEvidence(lead,[page],{...answer(b+' Renee Martin, Office Manager.'),signal:'Lumen Properties was founded in 2020 and employs an office manager'},undefined,{narrowQuote:true})
 assert.equal(got.quote_on_page,true);assert.equal(got.proof,'confirmed')
 assert.equal(isShown(got),true,'one continuous passage copied from the page cannot fail for being longer than a sentence')
 assert.equal(got.evidence_quote,b,'the proof is narrowed to one sentence the page prints; sentences are never pooled (#1726)');assert.equal(got.signal,b)
 assert.equal(got.linkedin_url??null,null);assert.equal(got.email,'renee.martin@lumen.example')
})
test('two separate places on a page are still never added together to state a claim',async()=>{
 const {checkLead}=await import('../lib/discover/check.ts')
 const got=await checkLead({...lead,signal:'Lumen Properties has 28 agents and was founded in 2020',evidence_quote:'28 agents working across the Oakville region'} as never,[page])
 assert.equal(got.quote_on_page,true);assert.equal(got.signal_seen,false,'the founding year stands in a different place from the quoted one')
})
test('narrowing never lets a neighbouring sentence about another company, or its date, stand as this company\'s proof',async()=>{
 const text='Lumen Properties announced an expansion in Oakville. Another company holds an opening on Sept. 10, 2026 at 1 p.m.'
 const got=await verifyBuyerEvidence(lead,[{...page,text}],{...answer(text),signal:text,signal_date:'2026-09-10'},new Date('2026-12-11T00:00:00Z'),{narrowQuote:true})
 assert.equal(got.evidence_quote,'Lumen Properties announced an expansion in Oakville.');assert.ok(!got.signal.includes('Another company'))
 assert.equal(got.date_on_page,false,'the other company\'s date is not this company\'s date')
})

const opened = 'Lumen Properties opened its new office in Oakville on December 5, 2026.'
const description = 'Lumen Properties provides families with expert real estate advice and a personalized approach to finding a home.'
const today = new Date('2026-12-11T00:00:00Z')
const openingDay = '2026-12-05'
async function verifyPassage(text: string, quote: string, signal: string, signal_date: string | null) {
 return verifyBuyerEvidence(lead, [{ ...page, text: text + ' Renee Martin, Office Manager. renee.martin@lumen.example.' }],
   { ...answer(quote), signal, signal_date }, today, { narrowQuote: true })
}

test('#2250 a longer company description cannot displace the quoted event and its own day', async t => {
 t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }))
 for (const [event, separator, signal_date, fullSignal] of [
   [opened, ' ', openingDay, false],
   [opened.replace('December', 'Dec.'), ' ', null, false],
   [opened, ' […] ', openingDay, false],
   [opened.replace('December', 'Dec.'), ' ', openingDay, true],
 ] as const) {
   const text = event + (separator === ' ' ? ' ' : ' Our team welcomed visitors. ') + description
   const result = await verifyPassage(text, event + separator + description, fullSignal ? text : event, signal_date)
   assert.equal(result.evidence_quote, event)
   assert.equal(result.signal, event)
   assert.equal(result.date, openingDay)
   assert.equal(result.date_on_page, true)
   assert.equal(isShown(result), true)
   assert.equal(result.email, 'renee.martin@lumen.example')
 }
})

test('#2250 a date cannot rescue a missing passage, foreign event or conflicting extraction', async t => {
 t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }))
 const quoted = opened + ' ' + description
 const other = opened.replace('Lumen Properties', 'Another Company')
 const denied = 'It is false that ' + opened
 const ambiguous = quoted + ' Lumen Properties won an award on December 8, 2026.'
 for (const result of [
   await verifyPassage(quoted, quoted, opened, '2026-12-04'),
   await verifyPassage(other + ' ' + description, other + ' ' + description, other, openingDay),
   await verifyPassage(denied + ' ' + description, denied + ' ' + description, opened, openingDay),
   await verifyPassage(quoted, quoted, description, openingDay),
   await verifyPassage(ambiguous, ambiguous, ambiguous, openingDay),
 ]) {
   assert.equal(result.date_on_page, false)
   assert.equal(result.evidence_quote, description)
 }
 const missing = await verifyPassage(quoted, opened + ' A claim the source does not actually print.', opened, openingDay)
 assert.equal(isShown(missing), false)
 for (const year of ['2024', '2027']) {
   const event = opened.replace('2026', year)
   const text = event + ' ' + description
   const result = await verifyPassage(text, text, event, null)
   assert.equal(result.date_on_page, false)
   assert.equal(result.date, null)
 }
})
