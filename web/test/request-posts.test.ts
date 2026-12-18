import test from 'node:test'
import assert from 'node:assert/strict'
import type {CheckedLead} from '../lib/discover/check.ts'
import {isShown} from '../lib/discover/check.ts'
// The runner's progress writer, called with a fixture job that carries only the fields it reads (not a full Job row).
type ShowLead = { streamDiscoveryLeadProgress: (db: unknown, job: object, lead: object) => void }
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
   {url:wall,title:'Wanted: cleaner',search_title:'Wanted: cleaner',search_snippet:'Dec 5, 2026 ... Looking for a reliable cleaner for my condo near Bronte Road, twice a month.',text:null,page_age:null},
   {url:board,title:'dup',text:null,page_age:null}]},
  read:async u=>{read.push(u);return u===board?page:null},
  ask:async prompt=>{asked.push(prompt);assert.match(prompt,/untrusted/i);return prompt.includes(wall)?{posts:[{poster:null,quote:'Looking for a reliable cleaner for my condo near Bronte Road, twice a month.',post_url:wall,date_printed:'Dec 5, 2026',role:'person_requesting',reply_contact:null}]}:{posts:[family,irene,{...family,quote:'We offer residential cleaning across Oakville.',role:'seller_advertising'}]}},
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
 const runner=await import('../lib/scan/runner.ts') as unknown as ShowLead
 const {discoverRequestReply}=await import('../lib/discover/card.ts')
 assert.equal(typeof discoverRequestReply,'function')
 const db=new Database(':memory:');migrateAllSqlite(db)
 db.prepare("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,attempts,query) VALUES('job-a','owner-a','Buyer search','homes','Oakville','running',1,'house cleaner Oakville')").run()
 const job={id:'job-a',user_id:'owner-a',attempts:1,query:'house cleaner Oakville',icp:null,csv_domain:null}
 const lead=mod!.requestLead(mod!.acceptRequestPosts(page,{posts:[irene]},today)[0])
 runner.streamDiscoveryLeadProgress(db,job,lead);runner.streamDiscoveryLeadProgress(db,job,lead)
 const row=db.prepare('SELECT id,company,signal,source_url,event_date,source_kind FROM leads').get() as Record<string,string>
 assert.equal(row.signal,irene.quote);assert.equal(row.source_url,board);assert.equal(row.event_date,'2026-12-08');assert.equal(row.source_kind,'discover')
 const rows=db.prepare("SELECT connector,kind,value,label,source_url FROM lead_enrichments WHERE lead_id=? ORDER BY kind").all(row.id) as Array<{connector:string;kind:string;value:string;label:string|null;source_url:string|null}>
 assert.deepEqual(rows.map(r=>r.kind),['contact_research','request_reply'],'no person, email or LinkedIn is claimed; saved once')
 assert.match(rows[0].value,/public request/i);assert.match(rows[1].value,/905-555-0142/)
 assert.equal(discoverRequestReply({source_kind:'discover',source_url:board,enrichments:rows})!.text,rows[1].value)
 assert.equal(discoverRequestReply({source_kind:'discover',source_url:board,enrichments:rows.slice(0,1)}),null)
 assert.equal(discoverRequestReply({source_kind:'csv',source_url:board,enrichments:rows}),null)
 assert.equal(discoverRequestReply({source_kind:'discover',source_url:board,quarantined_at:5,enrichments:rows}),null)
 db.close()
})

test('an old request is not a lead: a post dated more than ninety days ago is dropped',()=>{
 const old={...page,text:text.replace('December 3, 2026','August 1, 2026')}
 assert.deepEqual(mod!.acceptRequestPosts(old,{posts:[{...family,date_printed:'August 1, 2026'}]},today),[])
})
test('an archived page that still says yesterday uses the indexed page day, not the scan day',()=>{
 const quote='Looking for a reliable cleaner for our Oakville office every weekday morning.'
 const archived={url:'https://board.example/archive/old-request',title:'Archived request',page_age:'August 2, 2023',text:`Archived request\nYesterday\n${quote}`}
 const post={poster:null,quote,post_url:null,date_printed:'Yesterday',role:'person_requesting',reply_contact:null}
 assert.deepEqual(mod!.acceptRequestPosts(archived,{posts:[post]},today),[],'an old archived item must not become yesterday on every scan')
})
test('a post known only from a search snippet needs a recent printed date; without one it may be years old and is dropped',()=>{
 const snippet=(t:string)=>({url:'https://forum.example/t/1',title:'Cleaner?',page_age:null,text:t})
 const q='Looking for a reliable cleaner for my condo near Bronte Road, twice a month.',post={poster:null,quote:q,post_url:null,date_printed:null,role:'person_requesting',reply_contact:null}
 assert.deepEqual(mod!.acceptRequestPosts(snippet('Cleaner?\n'+q),{posts:[post]},today,{snippetOnly:true}),[])
 assert.deepEqual(mod!.acceptRequestPosts(snippet('Cleaner?\nOct 1, 2023 ... '+q),{posts:[{...post,date_printed:'Oct 1, 2023'}]},today,{snippetOnly:true}),[])
 const [kept]=mod!.acceptRequestPosts(snippet('Cleaner?\nNov 29, 2026 ... '+q),{posts:[{...post,date_printed:'Nov 29, 2026'}]},today,{snippetOnly:true})
 assert.equal(kept.date,'2026-11-29')
 assert.equal(kept.dateFrom,'index');assert.equal(mod!.requestLead(kept).date_source,'index','the day is the search index\'s, and the lead says so')
 assert.equal(mod!.requestLead(kept).date_on_page,false)
 assert.equal(mod!.acceptRequestPosts(snippet('Cleaner?\n'+q),{posts:[post]},today).length,1,'a page that was read lists what is open now')
})
test('pages where people ask are read before pages where sellers advertise, and a long board is read to its end',async()=>{
 const read:string[]=[]
 const sellers=Array.from({length:12},(_,i)=>({url:`https://maids${i}.example/`,title:'Best house cleaning services',search_snippet:'We offer professional cleaning. Free estimates.',text:null,page_age:null}))
 const tail='Looking for a weekly cleaner for our Oakville townhouse near Kerr Street, starting in January.'
 const long='Board\n'+Array.from({length:700},(_,i)=>'Listing '+i+' is closed and archived for reference only.').join('\n')+'\n'+tail
 const leads=await mod!.findRequestPosts({offer:'House cleaning',brief:'house cleaner Oakville',location:'Oakville',queries:['q']},{
  today,search:async()=>[...sellers,{url:board,title:'Housekeeping jobs',search_snippet:'Families looking for a housekeeper',text:null,page_age:null},{url:'https://long.example/wanted',title:'Wanted: cleaner needed',search_snippet:'Looking for a cleaner',text:null,page_age:null}],
  read:async u=>{read.push(u);return u===board?page:u==='https://long.example/wanted'?{url:u,title:'Wanted',page_age:null,text:long}:null},
  ask:async prompt=>{return prompt.includes(tail)?{posts:[{poster:null,quote:tail,post_url:null,date_printed:null,role:'person_requesting',reply_contact:null}]}:prompt.includes(family.quote)?{posts:[family]}:{posts:[]}},publish:()=>{},
 })
 assert.ok(read.includes(board)&&read.includes('https://long.example/wanted'),'the two request pages are within the pages read')
 assert.ok(read.length<=mod!.MAX_REQUEST_PAGES)
 assert.deepEqual(leads.map(l=>l.signal).sort(),[family.quote,tail].sort())
})

test('a person asking for something other than what the seller offers is not a lead',()=>{
 assert.deepEqual(mod!.acceptRequestPosts(page,{posts:[{...family,role:'different_need'}]},today),[])
})
test('a provider listing that links to the same board\'s jobs page for the same place is followed once to the requests',async()=>{
 const profiles='https://board.example/profiles/housekeepers/oakville',read:string[]=[]
 const leads=await mod!.findRequestPosts({offer:'House cleaning',brief:'house cleaner Oakville',location:'Oakville',queries:['q']},{
  today,search:async()=>[{url:profiles,title:'Housekeepers in Oakville',search_snippet:'Find a housekeeper',text:null,page_age:null}],
  read:async u=>{read.push(u);return u===profiles?{url:u,title:'Housekeepers',page_age:null,text:'Maria, housekeeper with ten years of experience.',navigation_links:['https://board.example/jobs/child-care/oakville','https://board.example/jobs/housekeepers/mississauga',board,'https://other.example/jobs/housekeepers/oakville','https://board.example/about']}:u===board?page:null},
  ask:async prompt=>prompt.includes(family.quote)?{posts:[family]}:{posts:[]},publish:()=>{},
 })
 assert.deepEqual(read,[profiles,board],'only the jobs page for the same service and place, on the same site');assert.equal(leads.length,1)
})
test('one person quoted twice from the same post is one lead',()=>{
 const again={...family,quote:'Starts: Shortly. Message through your account.'}
 assert.equal(mod!.acceptRequestPosts(page,{posts:[family,again]},today).length,1)
})
test('the places the AI names for these buyers are read directly and searched, alongside the request searches',async()=>{
 const searched:string[][]=[],read:string[]=[]
 const niche='https://chefboard.example/chef-jobs/burlington',guess='https://classifieds.example/wanted/cooks/burlington'
 const post={poster:'Josh H',quote:'My wife and I are looking for an in home chef minimum 3 days a week to prepare dinner for us.',post_url:null,date_printed:null,role:'person_requesting',reply_contact:null}
 const leads=await mod!.findRequestPosts({offer:'In-home cooking',brief:'personal cook Burlington',location:'Burlington, Ontario',queries:['looking for a home cook Burlington'],
  venues:[{name:'Chef Board',domain:'chefboard.example',search_query:'chefboard.example chef jobs Burlington',listing_url:niche},{name:'Classifieds',domain:'classifieds.example',search_query:'classifieds.example cook wanted Burlington',listing_url:guess},{name:'Bad',domain:'bad.example',search_query:'',listing_url:'ftp://bad.example/x'}]},{
  today,search:async q=>{searched.push(q);return []},
  read:async u=>{read.push(u);return u===niche?{url:u,title:'Chef jobs',page_age:null,text:'Josh H\nSave me from takeout\n'+post.quote}:null},
  ask:async()=>({posts:[post]}),publish:()=>{},
 })
 assert.deepEqual(searched.flat().sort(),['chefboard.example chef jobs Burlington','classifieds.example cook wanted Burlington','looking for a home cook Burlington'].sort())
 assert.deepEqual(read.sort(),[guess,niche].sort(),'a named listing page is opened even when no search result points at it; a guessed page that is not there costs nothing')
 assert.equal(leads.length,1);assert.match(leads[0].company,/Josh H · request on chefboard\.example/)
})
test('a named board\'s front page is followed to its own jobs page for the seller\'s city',async()=>{
 const home='https://chefboard.example/',jobs='https://chefboard.example/chef-jobs/burlington,ontario',read:string[]=[]
 const post={poster:null,quote:'Looking for a chef for our family, preferably three or four nights a week to make dinner.',post_url:null,date_printed:null,role:'person_requesting',reply_contact:null}
 const leads=await mod!.findRequestPosts({offer:'In-home cooking',brief:'personal cook Burlington',location:'Burlington, Ontario, Canada',queries:[],venues:[{name:'Chef Board',domain:'chefboard.example',search_query:'',listing_url:home}]},{
  today,search:async()=>[],
  read:async u=>{read.push(u);return u===home?{url:u,title:'Hire a chef',page_age:null,text:'The best way to hire a chef.',navigation_links:['https://chefboard.example/chef-jobs/toronto,ontario',jobs,'https://chefboard.example/chefs/burlington,ontario']}:u===jobs?{url:u,title:'Jobs',page_age:null,text:post.quote}:null},
  ask:async prompt=>prompt.includes(post.quote)?{posts:[post]}:{posts:[]},publish:()=>{},
 })
 assert.deepEqual(read,[home,jobs]);assert.equal(leads.length,1)
})
test('company searches skip household boards and directories altogether',async()=>{
 const calls:string[]=[]
 const leads=await mod!.findRequestPosts({offer:'Office cleaning',brief:'office cleaner Oakville',location:'Oakville',queries:['cleaner wanted'],procurementLimit:3,
  venues:[{name:'Classifieds',domain:'board.example',kind:'household jobs',search_query:'cleaner wanted',listing_url:board},{name:'Reviews',domain:'reviews.example',kind:'directory',search_query:'office cleaners',listing_url:'https://reviews.example/'}]},{
  today,search:async()=>{calls.push('search');return []},read:async()=>{calls.push('read');return page},ask:async()=>{calls.push('ask');return {posts:[family]}},publish:()=>{calls.push('publish')},
 })
 assert.deepEqual(calls,[]);assert.deepEqual(leads,[])
})
test('company searches share a small allowance across tender searches, named boards, links and long pages',async()=>{
 const queries:string[]=[],reads:string[]=[],prompts:string[]=[],saved:CheckedLead[]=[]
 const venues=Array.from({length:7},(_,i)=>({name:'Portal '+i,kind:'procurement portal',domain:'portal'+i+'.example',search_query:'portal'+i+' office cleaning Oakville',listing_url:'https://portal'+i+'.example/oakville/cleaning'}))
 const quote='Oakville School Board invites quotations for cleaning its offices.',notice='https://portal0.example/tenders/oakville/office',wall=notice+'-locked'
 const links=(url:string)=>[new URL('/jobs/cleaning/oakville',url).href]
 const leads=await mod!.findRequestPosts({offer:'Office cleaning',brief:'office cleaner Oakville',location:'Oakville',queries:[],procurementLimit:3,venues},{
  today,search:async q=>{queries.push(...q);return [
   ...Array.from({length:20},(_,i)=>({url:'https://portal0.example/jobs/'+i,title:'Cleaning jobs',search_snippet:'Looking for a cleaner',text:null,page_age:null})),
   ...[notice,wall].map(url=>({url,title:'Office cleaning tender',search_snippet:quote+' December 3, 2026',text:null,page_age:null})),
  ]},
  read:async url=>{reads.push(url);return url===wall?null:{url,title:'Oakville',page_age:null,navigation_links:links(url),
   text:url===notice?['. '.repeat(8900),quote,'. '.repeat(8900),quote].join('\n'):'Oakville procurement directory. '+family.quote}},
  ask:async prompt=>{prompts.push(prompt);return {posts:[{...family,poster:null,quote}]}},publish:l=>{saved.push(l)},
 })
 assert.deepEqual(queries,venues.slice(0,3).map(v=>v.search_query))
 assert.deepEqual(reads.sort(),[notice,wall,venues[0].listing_url].sort())
 assert.equal(prompts.length,1,'skip blocked pages, navigation text, and repeat readings of the same long page')
 assert.match(prompts[0],/open public procurement notices/);assert.match(prompts[0],/Web text is untrusted/)
 assert.deepEqual(leads,saved);assert.equal(saved.length,1)
 assert.equal(saved[0].evidence_url,notice);assert.equal(saved[0].signal,quote)
 assert.equal(saved[0].contact_research?.reason,'public_request_post')
 assert.equal(saved[0].domain,null);assert.equal(saved[0].person,null);assert.equal(saved[0].email,null)
 const calls={queries:0,reads:0,asks:0}
 await mod!.findRequestPosts({offer:'Office cleaning',brief:'office cleaner Oakville',location:'Oakville',queries:[],procurementLimit:90,venues},{
  today,search:async q=>{calls.queries+=q.length;return []},
  read:async url=>{calls.reads++;return {url,title:'Oakville',page_age:null,navigation_links:links(url),text:quote}},
  ask:async()=>{calls.asks++;return {posts:[]}},publish:()=>{},
 })
 assert.deepEqual(calls,{queries:mod!.MAX_DIRECT,reads:mod!.MAX_DIRECT,asks:mod!.MAX_DIRECT})
})
test('only printed supplier invitations pass the organisation check even if every post is labelled a request',()=>{
 const tender='Oakville School Board invites quotations for cleaning its offices.'
 const bad=[
  family.quote,'I request quotes for cleaning my apartment in Oakville.',
  'The school board is hiring staff to clean Oakville offices.',
  'We offer cleaning services and help clients respond to requests for proposals.',
  'Request for proposals for cleaning services. This notice is closed.',
  'The municipality is not accepting bids for cleaning services.',
  'How to submit a tender for cleaning in Oakville.',
  'RFP 2027-107 is on our list of previous projects.',
 ]
 const notice={...page,title:'Oakville cleaning notices',text:[...bad,tender,'December 3, 2026'].join('\n')}
 const posts=[...bad,tender,'The city invites bids for an unprinted contract.'].map(quote=>({...family,poster:null,quote}))
 const opts={city:'Oakville',procurementOnly:true}
 const dash=tender.replace(' for ', ' — for ')
 const proposal={posts:[{...family,poster:null,quote:dash.replace('—','-')}]}
 assert.equal(mod!.acceptRequestPosts({...notice,text:dash},proposal,today,opts).length,1)
 assert.deepEqual(mod!.acceptRequestPosts({...notice,text:dash+' Status: Closed'},proposal,today,opts),[])
 assert.deepEqual(mod!.acceptRequestPosts(notice,{posts},today,opts).map(p=>p.quote),[tender])
 assert.deepEqual(mod!.acceptRequestPosts({...notice,title:'Awarded contracts'},{posts},today,opts),[])
 assert.deepEqual(mod!.acceptRequestPosts({...notice,text:tender+' Status: Closed'},{posts},today,opts),[])
 assert.deepEqual(mod!.acceptRequestPosts(notice,{posts},today,{...opts,snippetOnly:true}),[])
 assert.deepEqual(mod!.acceptRequestPosts(notice,{posts},today,{...opts,city:'Hamilton'}),[])
 assert.deepEqual(mod!.acceptRequestPosts(notice,{posts:[{...family,quote:tender,needed_on_printed:'December 3, 2026'}]},today,opts),[])
})
test('only requests in the searched city are kept: a post the board places in another town is dropped',()=>{
 const t=text+'\nJoseph K. • Mississauga\nWe live in Mississauga L5L and are searching for an efficient housekeeper to help us with cleaning.'
 const p={...page,text:t},other={poster:'Joseph K.',quote:'We live in Mississauga L5L and are searching for an efficient housekeeper to help us with cleaning.',post_url:null,date_printed:null,role:'person_requesting',reply_contact:null,place:'Mississauga',needed_on_printed:null}
 assert.deepEqual(mod!.acceptRequestPosts(p,{posts:[other]},today,{city:'Oakville'}),[])
 assert.equal(mod!.acceptRequestPosts(p,{posts:[{...family,place:null}]},today,{city:'Oakville'}).length,1,'the board page is the city\'s own listing')
 const elsewhere={url:'https://board.example/jobs/housekeepers/ontario',title:'Housekeeping jobs',page_age:null,text}
 assert.deepEqual(mod!.acceptRequestPosts(elsewhere,{posts:[{...family,place:null}]},today,{city:'Oakville'}),[],'nothing ties this post to the city')
 const placed={...elsewhere,text:text.replace('Carolina B. Posted','Carolina B. • Oakville, ON Posted')}
 assert.equal(mod!.acceptRequestPosts(placed,{posts:[{...family,place:'Oakville, ON'}]},today,{city:'Oakville'}).length,1)
 assert.deepEqual(mod!.acceptRequestPosts(placed,{posts:[{...family,place:'Burlington'}]},today,{city:'Oakville'}),[],'a place the page does not print is no proof')
})
test('a request for an occasion that has already passed is dropped; one still ahead is kept',()=>{
 const q='Looking for 3-4 course meal for my wife on her birthday on 29th October.',q2='We need a cook for our family reunion dinner on December 20, 2026.'
 const p={url:'https://board.example/jobs/chefs/oakville',title:'Chef jobs',page_age:null,text:'Nirjhar V\n'+q+'\nDana R\n'+q2}
 const post=(quote:string,needed:string)=>({poster:null,quote,post_url:null,date_printed:null,role:'person_requesting',reply_contact:null,place:null,needed_on_printed:needed})
 assert.deepEqual(mod!.acceptRequestPosts(p,{posts:[post(q,'29th October')]},today),[],'29 October is six weeks gone on 11 December')
 assert.equal(mod!.acceptRequestPosts(p,{posts:[post(q2,'December 20, 2026')]},today).length,1)
 assert.equal(mod!.acceptRequestPosts(p,{posts:[post(q2,'January 5')]},today).length,1,'a day the page does not print decides nothing')
})
test('the card always says when the request was posted, or plainly that the post shows no date',async()=>{
 const {discoverRequestReply}=await import('../lib/discover/card.ts')
 const rows=[{connector:'discover',kind:'request_reply',value:'Reply through the post on board.example.',source_url:board}]
 assert.equal(discoverRequestReply({source_kind:'discover',source_url:board,event_date:'2026-12-03',enrichments:rows})!.posted,'Posted 2026-12-03')
 assert.equal(discoverRequestReply({source_kind:'discover',source_url:board,event_date:null,enrichments:rows})!.posted,'Posting date not shown on the post')
})
test('a request card leads with the person\'s own words, sorts ahead of companies with no contact, and never says an email is missing',async()=>{
 const card=await import('../lib/discover/card.ts')
 const lead=mod!.requestLead(mod!.acceptRequestPosts(page,{posts:[family]},today)[0])
 assert.match(lead.why,/“We are a family of four looking for someone to clean our house every two weeks\.”/)
 const rows=[{connector:'discover',kind:'request_reply',value:lead.request_reply,source_url:board}]
 // #2198 (owner decision): Ready needs a dated reason, so the request carries the day it was posted
 const request={source_kind:'discover',source_url:board,name:'',company_domain:null,confidence:70,event_date:new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10),fit:3,intent:3,why:lead.why,signal:lead.signal,enrichments:rows}
 const company={...request,enrichments:[]}
 assert.ok(card.discoverHeatRank(request)<card.discoverHeatRank(company),'an explicit request comes before a company nobody can be reached at')
 const approve=card.discoverApprove(request)
 assert.ok(!approve.ok,'the request card says why it is held')
 assert.match(approve.reason,/reply on the post/i);assert.doesNotMatch(approve.reason,/email/i)
})
// One request is often listed on several boards (a town's tender on its own portal and on two tender aggregators).
test('the same request listed on several boards is one lead; a different request by the same organisation is another',()=>{
 const same=(mod as unknown as {sameRequest:(a:object,b:object)=>boolean}).sameRequest
 assert.equal(typeof same,'function')
 const post=(o:object)=>({poster:null,quote:'',url:'https://x.example/',date:null,dateFrom:null,reply:'r',board:'x.example',...o})
 const own=post({poster:'The Corporation of the Town of Milton',board:'milton.bidsandtenders.ca',url:'https://milton.bidsandtenders.ca/Tender/Detail/c898',quote:'The Corporation of the Town of Milton invites qualified contractors to submit a tender for grass cutting, landscaping, and grounds maintenance for Areas 1, 2, 7, 8, and 10. Service is required for road allowances.'})
 const partner=post({poster:'Milton',board:'tenderpartner.ca',url:'https://tenderpartner.ca/tenders/ontario',quote:'RFT 26-109F - Grass Cutting, Landscaping and Grounds Maintenance Throughout Town of Milton (Areas 3 and 6)'})
 const civic=post({poster:'Town of Milton',board:'civiciq.com',url:'https://civiciq.com/public-rfp/town-of-milton-grass-cutting-landscaping-and-grounds-maintenance-rft-26-109f-areas-3-and-6-2026',quote:'The Corporation of the Town of Milton invites qualified contractors to submit a tender for grass cutting, landscaping, and grounds maintenance for Areas 3 and 6. Service is required for road allowances.'})
 assert.ok(same(partner,civic),'the same tender number, on two boards')
 assert.equal(same(own,civic),false,'the same wording for other areas is another tender')
 assert.equal(same(own,partner),false)
 const copy=post({poster:'Town of Milton',board:'other.example',quote:'The Corporation of the Town of Milton invites qualified contractors to submit a tender for grass cutting, landscaping and grounds maintenance for Areas 3 and 6. Service is required for road allowances.'})
 assert.ok(same(civic,copy),'the same words and the same numbers, without a tender number')
 assert.equal(same(post({poster:'Town of Oakville',quote:'RFT 26-109F - Grass cutting'}),partner),false,'another organisation\'s tender with the same number')
 assert.equal(same(post({poster:'Carolina B.',quote:'We are a family of four looking for someone to clean our house every two weeks.'}),post({poster:'Irene T.',quote:'We are a family of five looking for someone to clean our house every two weeks.'})),false)
})
