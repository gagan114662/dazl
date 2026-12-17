import test from 'node:test'
import assert from 'node:assert/strict'
const mod=await import('../lib/search/buyer-candidate-filter.ts').catch(()=>null)
const ev=(url:string,title:string,snippet='')=>({url,title,snippet})
const ok=(name:string,signal:string,e=ev('https://buyer.example/about','About'),entity?:string)=>mod!.candidateRejection(name,signal,e,entity)
test('a single real organisation with a sentence of evidence is kept',()=>{
 assert.ok(mod,'the candidate filter must exist')
 assert.equal(ok('Mosaic Events','Stephanie Barkley founded Mosaic Events, a corporate event management company.'),null)
 assert.equal(ok('Town of Oakville','The CAO oversees four commissions including Community Services.',ev('https://www.oakville.ca/town-hall/','Town hall'),'single_organisation'),null)
 assert.equal(ok('Best Western Oakville','Best Western Oakville hosts meetings for up to sixty guests.'),null,'a company whose name starts with a common word is still a company')
})
test('directory and list pages are not companies',()=>{
 assert.equal(ok('Event planners in Oakville','TEC\'s Creative Director, Temi Apara, is a distinctive planner.'),'directory_or_list')
 assert.equal(ok('EventSource.ca venues and event planners','Wendy T is the office manager of a venue.'),'directory_or_list')
 assert.equal(ok('Top 10 Property Managers near Milton','A ranked list of property management firms.'),'directory_or_list')
 assert.equal(ok('Acme Events','Acme Events plans corporate events in Oakville.',undefined,'directory_or_list'),'directory_or_list','the classifier\'s own judgement is respected')
})
test('government datasets and junk lines are dropped',()=>{
 assert.equal(ok('Government of Ontario (Ministry of Public Service)','This dataset includes a list of Government of Ontario staff and ministry contact information.',ev('https://data.ontario.ca/dataset/staff-directory','Staff directory - Datasets')),'dataset')
 assert.equal(ok('IKEA Canada Ltd. Partnership','IKEA Canada Ltd. Partnership 33.33% Complete 2'),'junk_evidence')
 assert.equal(ok('Iroquois Ridge High School','careyj@hdsb.ca'),'junk_evidence','an address alone says nothing about the organisation')
 assert.equal(ok('Acme','Acme Ltd. serves 400 staff lunches daily at its Oakville head office.',undefined,'government_dataset'),'dataset')
})
test('the same organisation under a longer or bracketed name is one company; different organisations are not merged',()=>{
 const same=mod!.sameOrganisation
 assert.ok(same('Town of Oakville','Town of Oakville Special Events Services'));assert.ok(same('Town of Oakville (Special Events)','Town of Oakville'))
 assert.ok(same('OEC','O.E.C.'));assert.ok(same('Royal LePage','Royal LePage Inc.'))
 assert.equal(same('RE/MAX Realty Enterprises','RE/MAX President Realty'),false);assert.equal(same('Garth Webb Secondary School','Iroquois Ridge High School'),false)
 assert.equal(same('Halton Region','Halton District School Board'),false);assert.equal(same('Oakville Realty','Oakville Chamber of Commerce'),false)
 assert.equal(same('Bell','Bell Media Studios'),false,'one shared word is not enough to merge')
})
test('a name spelled the regional way, with a legal suffix or with "and" for "&" is the same organisation',()=>{
 const same=mod!.sameOrganisation
 assert.ok(same('Oakville Conference Centre','Oakville Conference Center'));assert.ok(same('Meridian Theatre Group','Meridian Theater Group'))
 assert.ok(same('Halton Labour Organisation','Halton Labor Organization'));assert.ok(same('Smith & Jones Events','Smith and Jones Events'))
 assert.ok(same('Oakville Realty Ltd. Brokerage','Oakville Realty'),'a trailing kind-of-firm word after the legal suffix adds nothing')
 assert.equal(same('Oakville Conference Centre','Burlington Conference Centre'),false,'another city is another organisation')
 assert.equal(same('Oakville Centre for the Performing Arts','Oakville Conference Centre'),false)
 assert.equal(same('Centre Street Deli','Center Point Mall'),false)
})
test('two names on one website are one organisation; a shared host or no website is never a reason to merge',async()=>{
 const {sameWebsite}=mod as unknown as {sameWebsite:(a:string|null|undefined,b:string|null|undefined)=>boolean}
 assert.equal(typeof sameWebsite,'function')
 assert.ok(sameWebsite('rockstarbrokerage.com','www.RockStarBrokerage.com'));assert.ok(sameWebsite('https://oakvilleconference.com/events','oakvilleconference.com'))
 assert.equal(sameWebsite('oakvilleconference.com','oakvillelegacy.com'),false)
 assert.equal(sameWebsite(null,null),false);assert.equal(sameWebsite('','x.com'),false)
 for(const host of ['linkedin.com','facebook.com','instagram.com','wixsite.com','business.site','google.com','yelp.ca','eventbrite.ca'])assert.equal(sameWebsite(host,host),false,host+' hosts many organisations')
 assert.equal(sameWebsite('acme.wixsite.com','other.wixsite.com'),false)
})
test('one organisation written in another word order, with its name in brackets, or with the searched region added is the same organisation',()=>{
 const same=mod!.sameOrganisation as (a:string,b:string,place?:string)=>boolean
 assert.ok(same('Halton Region','Region of Halton'))
 assert.ok(same('Town of Milton','Milton, Ontario (Town of Milton)'))
 assert.ok(same('FirstService Residential Canada','FirstService Residential Ontario','Milton, Ontario, Canada'))
 assert.ok(same('FirstService Residential','FirstService Residential Ontario','Milton, Ontario, Canada'))
 assert.equal(same('FirstService Residential Canada','FirstService Residential Ontario'),false,'only the searched place is known to add nothing')
 assert.equal(same('Halton Region','Halton Hills'),false);assert.equal(same('Region of Peel','Region of Halton'),false)
 assert.equal(same('Milton Mall','Milton Ontario','Milton, Ontario, Canada'),false,'a place word is never taken off a two-word name')
 assert.equal(same('Royal Bank','Bank Royal Trust'),false)
})
test('a one-word name with a kind-of-business word added is the same organisation; a different second word is not',()=>{
 const same=mod!.sameOrganisation as (a:string,b:string,place?:string)=>boolean
 assert.ok(same('LandLord','LandLord Realty'));assert.ok(same('Kipling Group Inc.','Kipling'));assert.ok(same('Invidiata','Invidiata Real Estate'))
 assert.equal(same('LandLord','LandLord Insurance'),false);assert.equal(same('Oakville','Oakville Realty'),true,'known limit: a bare place name is never a company name on its own')
 assert.equal(same('Royal','Royal Bank'),false)
})
test('an encyclopaedia article, a video, a hosted blog or someone else\'s blog post is not proof that an organisation is a buyer',()=>{
 const refused=(url:string,title='Something',name='Columbia College')=>mod!.candidateRejection(name,'Columbia College has four hundred staff in Vancouver.',{url,title,snippet:'s'})
 for(const url of ['https://en.wikipedia.org/wiki/David_Thompson_Secondary_School','https://www.youtube.com/watch?v=cjNQBcQkTUE','https://youtu.be/abc','https://cityhallwatch.wordpress.com/2025/04/x','https://someone.medium.com/post','https://name.blogspot.com/2026/x'])assert.equal(refused(url),'weak_source',url)
 assert.equal(refused('https://www.lwleducation.com/blog/top-private-schools','Top private schools in Vancouver'),'weak_source','a list post on another site')
 assert.equal(refused('https://columbiacollege.example/blog/new-campus','Columbia College opens a new campus'),null,'a post that names the organisation in its title stays')
 assert.equal(refused('https://columbiacollege.example/about','About'),null)
 assert.equal(refused('https://wordpress.example/about','About'),null,'only the hosted-blog service, not a site that merely has the word in its name')
})

test('a venue listed under near-names is one place: the searched town, a word for a kind of premises and a plural ending add nothing',()=>{
 const same=(a:string,b:string,place='Oakville, Ontario, Canada')=>mod!.sameOrganisation(a,b,place)
 assert.equal(same('Legacy Banquet & Convention Centre','Oakville Legacy Banquets and Convention'),true)
 assert.equal(same('Oakville Legacy Banquets and Convention','Oakville Legacy Banquet Hall & Convention Center'),true)
 assert.equal(same('Legacy Banquet & Convention Centre','Oakville Legacy Banquet Hall & Convention Center'),true)
 for(const [a,b] of [['Halton District School Board','Halton Catholic District School Board'],['OE Banquet & Conference Centre','Oakville Conference & Banquet Centre'],['Burlington Convention Centre','Oakville Convention Centre'],['Oakville Conference Centre','Oakville Soccer Centre'],['The Atrium Banquet & Conference Centre','ERA Event Venue']])assert.equal(same(a,b),false,a+' / '+b)
 assert.equal(mod!.sameOrganisation('Legacy Banquet & Convention Centre','Oakville Legacy Banquets and Convention'),false,'only with the searched place given')
})

test('a company and its arm in the searched country, or a part of its own website, is one organisation',()=>{
 const same=(a:string,b:string)=>mod!.sameOrganisation(a,b,'Fixtureville, Ontario, Canada')
 assert.equal(same('Brightwell','Brightwell Canada'),true)
 assert.equal(same('Brightwell Canada','Brightwell'),true)
 // any other added word names a different body; a region word alone is not a company
 for(const [a,b] of [['Brightwell','Brightwell Insurance'],['Brightwell','Brightwell Urban Ministries'],['Ontario','Ontario Canada'],['Brightwell Dental','Brightwell Legal']])assert.equal(same(a,b),false,a+' / '+b)
 assert.equal(mod!.sameOrganisation('Brightwell','Brightwell Canada'),false,'only with the searched place given')
 assert.equal(mod!.sameWebsite('conferences.example-college.org','example-college.org'),true)
 assert.equal(mod!.sameWebsite('https://www.example-college.org/visit','conferences.example-college.org'),true)
 for(const [a,b] of [['clinic.on.ca','on.ca'],['firm.co.uk','co.uk'],['one.wixsite.com','wixsite.com'],['a.example.org','b.example.org'],['notexample.org','example.org']])assert.equal(mod!.sameWebsite(a,b),false,a+' / '+b)
})

test('a street or a street address is not an organisation',()=>{
 for(const n of ['Upper Middle Road','123 Main Street','3540 Wyecroft Road Unit 4','Rue de la Paix','Calle Mayor','Lakeshore Blvd'])assert.equal(mod!.isStreetName(n),true,n)
 for(const n of ['Abbey Lane Public School','Bay Street Capital Partners','Park Place','Safe Way Movers','Road Runner Couriers','Drive Clean','Harbour Hall','Wall Street Journal','Lane'])assert.equal(mod!.isStreetName(n),false,n)
 assert.equal(mod!.candidateRejection('Upper Middle Road','An office at Upper Middle Road serves forty staff.',{url:'https://offices.example/oakville',title:'Offices in Oakville',snippet:'s'}),'junk_evidence')
})

test('two names share a word when one writes it shorter',()=>{
 const n=(a:string,b:string)=>mod!.sharedNameWords(a,b,'Oakville, Ontario, Canada')
 assert.equal(n('ACE Cowork','ACE Coworking Oakville'),2)
 assert.equal(n('Brightwell Inn Oakville At Harbour','Brightwell Inn & Suites Oakville @ Harbour by Northgroup'),3)
 assert.equal(n('Harbour Hall','Maple Hall'),1)
 assert.equal(n('Art House','Arthur Lane'),0,'a short word is not a shorter form of a longer one')
})

test('the place searched is not an organisation in it',()=>{
 const place='Fixtureville, Ontario, Canada'
 for(const n of ['Fixtureville, Ontario','Fixtureville','Fixtureville Ontario Canada','ontario'])assert.equal(mod!.isPlaceSearched(n,place),true,n)
 for(const n of ['Town of Fixtureville','Fixtureville Fairgrounds','City of Fixtureville','Ontario Realty Group','Fixtureville Ontario Dental'])assert.equal(mod!.isPlaceSearched(n,place),false,n)
 assert.equal(mod!.isPlaceSearched('Fixtureville',null),false)
 assert.equal(mod!.candidateRejection('Fixtureville, Ontario','Fixtureville, Ontario has forty offices.',{url:'https://offices.example/x',title:'Offices',snippet:'s'},undefined,place),'junk_evidence')
})

test('a label for a part of the place, or of an unnamed organisation there, is not an organisation',()=>{
 const place='Fixtureville, Ontario, Canada'
 for(const n of ['Fixtureville Campus','Fixtureville Office','Fixtureville - Glen Harbour','Fixtureville – Winston Park','Fixtureville Branch'])assert.equal(mod!.isPlaceSearched(n,place),true,n)
 for(const n of ['Fixtureville Place','Fixtureville Centre','Harbour College - Fixtureville Campus','Fixtureville-Trafalgar Lions Club','Brightwell - Fixtureville','Campus Dental','Fixtureville Soccer Club','Office Depot'])assert.equal(mod!.isPlaceSearched(n,place),false,n)
})

test('telephone numbers a page prints are read in one form, whatever the punctuation; dates, years and short numbers are not telephones', async () => {
  const { phonesIn, phonesBeside } = await import('../lib/search/buyer-candidate-filter.ts')
  assert.deepEqual(phonesIn('Call (905) 555-0142 or +1 905.555.0142. Fax 905 555 0199. Est. 1987. Suite 200, 2020-11-07. Ref 12345.'), ['9055550142', '9055550199'])
  assert.deepEqual(phonesIn('Tel +351 21 555 0142'), ['351215550142'.slice(-10)])
  assert.deepEqual(phonesIn(''), [])
  const listing = 'Venues. Fixture Hall. 12 Fixture Road. 905-555-0142. Book now. ' + 'x '.repeat(200) + 'Other Hall. 905-555-0177.'
  assert.deepEqual(phonesBeside(listing, 'Fixture Hall'), ['9055550142'], 'only the number printed just after the name')
  assert.deepEqual(phonesBeside(listing, 'Absent Hall'), [])
})

test('words a name carries in brackets count toward the words two names share, so such a pair reaches the same-place question', async () => {
  const { sharedNameWords } = await import('../lib/search/buyer-candidate-filter.ts')
  assert.equal(sharedNameWords('Parcelco FIXTURE (Smalltown, Ontario healthcare warehouse)', 'FIXTURE (Parcelco Company) Smalltown Warehouse', 'Smalltown, Ontario, Canada') >= 2, true)
  assert.equal(sharedNameWords('Fixture Hall (Smalltown)', 'Other Rooms (Smalltown)', 'Smalltown, Ontario, Canada'), 0, 'the town in brackets is still not a word of their own')
})

test('a one-name organisation and a longer name that contains it are near enough to ask about; unrelated names are not', async () => {
  const { namesNear } = await import('../lib/search/buyer-candidate-filter.ts')
  const near = (a: string, b: string) => namesNear(a, b, 'Smalltown, Ontario, Canada')
  assert.equal(near('FIXTURECO', 'Parcelco FIXTURECO (Smalltown, Ontario healthcare warehouse)'), true)
  assert.equal(near('Fixture Banquet Hall', 'Fixture Banquet & Conference Centre'), true, 'two words in common, as before')
  assert.equal(near('Fixtureco', 'Otherco Logistics'), false)
  assert.equal(near('Smalltown', 'Smalltown Mall'), false, 'the town alone is no name')
  assert.equal(near('Abc', 'Abc Logistics'), false, 'a very short word is too little to go on')
})
