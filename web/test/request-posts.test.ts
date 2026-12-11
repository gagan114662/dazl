import test from 'node:test'
import assert from 'node:assert/strict'
import type {CheckedLead} from '../lib/discover/check.ts'
import {isShown} from '../lib/discover/check.ts'
const mod=await import('../lib/search/request-posts.ts').catch(()=>null)
const today=new Date('2026-12-11T12:00:00Z')
const board='https://board.example/jobs/housekeepers/oakville'
const text=[
 'Housekeeping jobs in Oakville',
 'Carolina B. Posted December 3, 2026',
 'We are a family of four looking for someone to clean our house every two weeks.',
 'Starts: Shortly. Message through your account.',
 'Sparkle Pros Cleaning',
 'We offer residential cleaning across Oakville. Free estimates, call us today at 905-555-0199.',
 'Irene T. 3 days ago',
 'Looking for a cleaner for general cleaning and windows, about ten hours a week. Text me at 905-555-0142.',
 'Maple Maids Inc. is hiring cleaners for our growing team in Oakville.',
 'Need help? Call board support at 1-800-555-0100.',
].join('\n')
const page={url:board,title:'Housekeeping jobs in Oakville',page_age:null,text,navigation_links:['https://board.example/jobs/carolina-b-12345','https://board.example/help']}
const family={poster:'Carolina B.',quote:'We are a family of four looking for someone to clean our house every two weeks.',post_url:'https://board.example/jobs/carolina-b-12345',date_printed:'December 3, 2026',role:'person_requesting',reply_contact:null}
const irene={poster:'Irene T.',quote:'Looking for a cleaner for general cleaning and windows, about ten hours a week.',post_url:null,date_printed:'3 days ago',role:'person_requesting',reply_contact:'905-555-0142'}

test('a household request is kept with its quote, post link, printed date and how to reply',()=>{
 assert.ok(mod,'the request-board lane must exist')
 const [post]=mod!.acceptRequestPosts(page,{posts:[family]},today)
 assert.equal(post.quote,family.quote);assert.equal(post.poster,'Carolina B.')
 assert.equal(post.url,'https://board.example/jobs/carolina-b-12345','a post link the page itself carries')
 assert.equal(post.date,'2026-12-03');assert.equal(post.board,'board.example')
 assert.match(post.reply,/reply through the post on board\.example/i)
})
test('sellers advertising themselves and companies hiring staff are never leads, whatever the model calls them',()=>{
 const ad='We offer residential cleaning across Oakville.',hiring='Maple Maids Inc. is hiring cleaners for our growing team in Oakville.'
 const got=mod!.acceptRequestPosts(page,{posts:[
  {...family,poster:'Sparkle Pros Cleaning',quote:ad,role:'seller_advertising'},
  {...family,poster:'Sparkle Pros Cleaning',quote:ad,role:'person_requesting'},
  {...family,poster:'Maple Maids Inc.',quote:hiring,role:'business_hiring_staff'},
  {...family,poster:'Maple Maids Inc.',quote:hiring,role:'person_requesting'},
 ]},today)
 assert.deepEqual(got,[])
})
test('nothing the page does not print is kept: an invented quote drops the post; an invented name, link or date is blanked',()=>{
 assert.deepEqual(mod!.acceptRequestPosts(page,{posts:[{...family,quote:'Urgently need a weekly cleaner for our five bedroom home.'}]},today),[])
 const [post]=mod!.acceptRequestPosts(page,{posts:[{...family,poster:'Jennifer Lopez',post_url:'https://elsewhere.example/made-up',date_printed:'November 30, 2026'}]},today)
 assert.equal(post.poster,null);assert.equal(post.url,board);assert.equal(post.date,null)
})
test('a relative date printed by the post is counted back from today; a future or unreadable one is left blank',()=>{
 assert.equal(mod!.acceptRequestPosts(page,{posts:[irene]},today)[0].date,'2026-12-08')
 const later={...page,text:text.replace('December 3, 2026','March 3, 2031')}
 assert.equal(mod!.acceptRequestPosts(later,{posts:[{...family,date_printed:'March 3, 2031'}]},today)[0].date,null)
 assert.equal(mod!.acceptRequestPosts(page,{posts:[{...family,date_printed:'Shortly'}]},today)[0].date,null)
})
test('a phone number is offered only when the post itself prints it, never the board\'s own number',()=>{
 assert.match(mod!.acceptRequestPosts(page,{posts:[irene]},today)[0].reply,/905-555-0142/)
 const wrong=mod!.acceptRequestPosts(page,{posts:[{...family,reply_contact:'1-800-555-0100'}]},today)[0].reply
 assert.doesNotMatch(wrong,/555/);assert.match(wrong,/reply through the post/i)
 const unprinted=mod!.acceptRequestPosts(page,{posts:[{...family,reply_contact:'905-555-7777'}]},today)[0].reply
 assert.doesNotMatch(unprinted,/555/)
})
test('the same request is one lead, and a request becomes a shown lead that carries its quote, link, date and reply route',()=>{
 const posts=mod!.acceptRequestPosts(page,{posts:[family,{...family},irene]},today)
 assert.equal(posts.length,2)
 const lead:CheckedLead=mod!.requestLead(posts[0])
 assert.ok(isShown(lead)&&lead.proof==='confirmed');assert.equal(lead.signal,family.quote);assert.equal(lead.evidence_quote,family.quote)
 assert.equal(lead.evidence_url,'https://board.example/jobs/carolina-b-12345');assert.equal(lead.date,'2026-12-03');assert.equal(lead.date_source,'page')
 assert.match(lead.company,/Carolina B\./);assert.match(lead.company,/board\.example/)
 assert.equal(lead.person,null,'a first name on a board is not a verified contact');assert.equal(lead.email,null)
 assert.match(lead.request_reply??'',/reply through the post/i);assert.equal(lead.contact_research?.reason,'public_request_post')
 const anonymous=mod!.requestLead({...posts[0],poster:null}),other=mod!.requestLead({...posts[1],poster:null})
 assert.notEqual(anonymous.company,other.company,'two unnamed requests on one board stay two leads')
})
test('the lane searches the request queries once, reads each board once, and falls back to the search snippet for a page it cannot read',async()=>{
 const searched:string[][]=[],read:string[]=[],asked:string[]=[],saved:CheckedLead[]=[]
 const wall='https://walled.example/wanted/oakville'
 const leads=await mod!.findRequestPosts({offer:'House cleaning',brief:'house cleaner Oakville',location:'Oakville, Ontario',queries:['looking for house cleaner Oakville','housekeeper wanted Oakville']},{
  today,
  search:async q=>{searched.push(q);return [
   {url:board,title:'Housekeeping jobs in Oakville',search_title:'Housekeeping jobs in Oakville',search_snippet:'Families hiring housekeepers.',text:null,page_age:null},
   {url:wall,title:'Wanted: cleaner',search_title:'Wanted: cleaner',search_snippet:'Looking for a reliable cleaner for my condo near Bronte Road, twice a month.',text:null,page_age:null},
   {url:board,title:'dup',text:null,page_age:null}]},
  read:async u=>{read.push(u);return u===board?page:null},
  ask:async prompt=>{asked.push(prompt);assert.match(prompt,/untrusted/i);return prompt.includes(wall)?{posts:[{poster:null,quote:'Looking for a reliable cleaner for my condo near Bronte Road, twice a month.',post_url:wall,date_printed:null,role:'person_requesting',reply_contact:null}]}:{posts:[family,irene,{...family,quote:'We offer residential cleaning across Oakville.',role:'seller_advertising'}]}},
  publish:l=>{saved.push(l)},
 })
 assert.deepEqual(searched,[['looking for house cleaner Oakville','housekeeper wanted Oakville']])
 assert.deepEqual(read.sort(),[board,wall].sort());assert.equal(asked.length,2,'one reading per board page')
 assert.equal(leads.length,3);assert.equal(saved.length,3,'each request is saved as it is found')
 assert.ok(leads.every(l=>isShown(l)))
})
test('a board that fails or a model answer that is unreadable costs that page only',async()=>{
 const leads=await mod!.findRequestPosts({offer:'House cleaning',brief:'house cleaner Oakville',location:'Oakville',queries:['q']},{
  today,search:async()=>[{url:board,title:'a',text:null,page_age:null},{url:'https://other.example/wanted',title:'b',search_snippet:'x',text:null,page_age:null}],
  read:async u=>{if(u!==board)throw new Error('fetch failed');return page},
  ask:async prompt=>prompt.includes('other.example')?'nonsense':{posts:[family]},publish:()=>{},
 })
 assert.equal(leads.length,1)
})
test('a saved request keeps how to reply beside the lead, and the lead row reads it back; other leads have none',async()=>{
 const Database=(await import('better-sqlite3')).default
 const {migrateAllSqlite}=await import('../lib/db/sqlite-migrations.ts')
 const runner=await import('../lib/scan/runner.ts') as unknown as Record<string,Function>
 const {discoverRequestReply}=await import('../lib/discover/card.ts') as unknown as Record<string,Function>
 assert.equal(typeof discoverRequestReply,'function')
 const db=new Database(':memory:');migrateAllSqlite(db)
 db.prepare("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,attempts,query) VALUES('job-a','owner-a','Buyer search','homes','Oakville','running',1,'house cleaner Oakville')").run()
 const job={id:'job-a',user_id:'owner-a',attempts:1,query:'house cleaner Oakville',icp:null,csv_domain:null}
 const lead=mod!.requestLead(mod!.acceptRequestPosts(page,{posts:[irene]},today)[0])
 runner.streamDiscoveryLeadProgress(db,job,lead);runner.streamDiscoveryLeadProgress(db,job,lead)
 const row=db.prepare('SELECT id,company,signal,source_url,event_date,source_kind FROM leads').get() as Record<string,string>
 assert.equal(row.signal,irene.quote);assert.equal(row.source_url,board);assert.equal(row.event_date,'2026-12-08');assert.equal(row.source_kind,'discover')
 const rows=db.prepare("SELECT connector,kind,value,label,source_url FROM lead_enrichments WHERE lead_id=? ORDER BY kind").all(row.id) as Array<Record<string,string>>
 assert.deepEqual(rows.map(r=>r.kind),['contact_research','request_reply'],'no person, email or LinkedIn is claimed; saved once')
 assert.match(rows[0].value,/public request/i);assert.match(rows[1].value,/905-555-0142/)
 assert.equal(discoverRequestReply({source_kind:'discover',source_url:board,enrichments:rows}).text,rows[1].value)
 assert.equal(discoverRequestReply({source_kind:'discover',source_url:board,enrichments:rows.slice(0,1)}),null)
 assert.equal(discoverRequestReply({source_kind:'csv',source_url:board,enrichments:rows}),null)
 assert.equal(discoverRequestReply({source_kind:'discover',source_url:board,quarantined_at:5,enrichments:rows}),null)
 db.close()
})
