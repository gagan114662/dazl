import { isPersonName } from '../people/job-title-name.ts'
// What may be researched as a buyer: one real organisation, backed by a sentence about it. A list of businesses, a public
// dataset or a scrap of contact data is not a company, and the same organisation is researched once.
export type Rejection='directory_or_list'|'dataset'|'junk_evidence'|'weak_source'
// One spelling per word, so the same name written the British or the American way is one name: centre/center, theatre/theater,
// labour/labor, organisation/organization. "and" says no more than "&", which the split already drops.
const spelling=(w:string)=>w.length<5?w:w.replace(/isation$/,'ization').replace(/([^aeiou])re$/,'$1er').replace(/our$/,'or')
const words=(s:string)=>s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/\([^)]*\)/g,' ').replace(/\b(?:inc|ltd|llc|corp|co|limited|incorporated|corporation)\b\.?/g,' ').replace(/[^\p{L}\p{N}]+/gu,' ').trim().split(' ').filter(w=>w&&w!=='and').map(spelling)
// "Event planners in Oakville", "venues and event planners", "Top 10 ... near Milton": a category of businesses, not one.
const LIST_NAME=/^(?:[Tt]op|[Bb]est)\s+\d+\b|^\d+\s+[Bb]est\b|\b(?:[a-z]+(?:ers|ors|ies|ants|ages|ues|ms|ts))\s+(?:in|near|around)\s+[A-Z][\p{L}'.-]+(?:[ ,]+[A-Z][\p{L}'.-]+)*$|\b[a-z]+s\s+and\s+(?:[a-z]+\s+)?[a-z]+s$/u
const DATASET=/\b(?:this dataset|open data|data catal|datasets?\b)/i
const REFERENCE_HOST=/(?:^|\.)(?:wikipedia|wikimedia|wikidata|youtube|youtu|vimeo|blogspot|medium|substack)\.[a-z.]+$|\.wordpress\.com$/
// Words for a street, in several languages (a table of words, not a rule about any place). Words that are as often part of a
// business's name (way, place, square, court) are left out on purpose.
const STREET=new Set(['road','rd','street','avenue','ave','boulevard','blvd','drive','lane','crescent','highway','hwy','parkway','rue','chemin','strasse','straße','calle','avenida','rua','viale','straat','ulica','jalan'])
const STREET_FIRST=new Set(['rue','chemin','calle','avenida','rua','viale','ulica','jalan'])
/** A name that is a street or a street address, not an organisation: "Upper Middle Road", "123 Main Street", "Rue de la Paix". */
export function isStreetName(name:string):boolean {
 const w=name.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu,' ').trim().split(' ').filter(Boolean)
 if(w.length<2||w.length>6)return false
 if(/^\d+[a-z]?$/.test(w[0])&&w.some(v=>STREET.has(v)))return true
 if(w.length<=4&&STREET.has(w.at(-1)!))return true
 return w.length<=5&&STREET_FIRST.has(w[0])
}
// Words for a part of a larger organisation, in several languages (a table of words): with the place and nothing else they
// label one of somebody's premises ("Fixtureville Campus", "Fixtureville Office") and leave out whose it is.
const PART=new Set(['campus','branch','location','office','offices','site','division','department','unit','outlet','headquarters','hq','sucursal','filiale','niederlassung','standort','sede','agence','oficina'])
/** A name that is only the place searched, or a label for a part of it or of some unnamed organisation there, not an organisation:
 *  "Milton, Ontario"; "Oakville Campus"; "Oakville - Glen Abbey" (the place, a dash, a district). */
export function isPlaceSearched(name:string,place?:string|null):boolean {
 if(!place)return false
 const fold=(t:string)=>t.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu,' ').trim().split(' ').filter(Boolean)
 const n=fold(name),where=new Set(fold(place)),town=fold(place.split(',')[0])
 if(!n.length||n.length>6)return false
 if(n.every(w=>where.has(w)))return true
 if(n.some(w=>where.has(w))&&n.every(w=>where.has(w)||PART.has(w)))return true
 // The place, then a dash, then more: a label for one of several premises, with the organisation's own name left out.
 const head=name.split(/\s+[-–—]\s+/)[0]
 return head!==name&&town.length>0&&fold(head).join(' ')===town.join(' ')
}
export function candidateRejection(name:string,signal:string,evidence:{url:string;title:string;snippet:string},entity?:unknown,place?:string|null):Rejection|null {
 if(entity==='directory_or_list')return 'directory_or_list'
 if(isStreetName(name)||isPlaceSearched(name,place))return 'junk_evidence'
 if(entity==='government_dataset')return 'dataset'
 if(LIST_NAME.test(name.trim()))return 'directory_or_list'
 let path='';try{path=new URL(evidence.url).pathname}catch{/* not a URL */}
 if(DATASET.test(signal)||/\/datasets?\//i.test(path)||/\bdatasets?\b/i.test(evidence.title))return 'dataset'
 // A page that is only about the organisation from outside (an encyclopaedia article, a video, a hosted blog) or a blog post
 // on someone else's site whose title does not even name it is not proof that it is a buyer.
 let host='';try{host=new URL(evidence.url).hostname.toLowerCase().replace(/^www\./,'')}catch{/* not a URL */}
 if(REFERENCE_HOST.test(host))return 'weak_source'
 if(/(?:^|\/)blogs?(?:\/|$)/i.test(path)&&!words(evidence.title).join(' ').includes(words(name).join(' ')))return 'weak_source'
 // Evidence must say something: a bare address, link or progress scrap is not a statement about the organisation.
 const said=signal.replace(/\S+@\S+|https?:\/\/\S+|\d+(?:\.\d+)?%\s*complete/gi,' ').split(/\s+/).filter(w=>/^[\p{L}'’-]{2,}$/u.test(w.replace(/[.,;:!?()"“”]/g,'')))
 if(said.length<2||/\d+(?:\.\d+)?%\s*complete/i.test(signal))return 'junk_evidence'
 return null
}
const KIND=new Set(['realty','real','estate','brokerage','group','holdings','enterprises','associates','partners','services','solutions','agency','team','company'])
const PREMISES=new Set(['hall','center','venue','facility','building','complex','place'])
// place: the searched location ("Milton, Ontario, Canada"). Its region and country words at the end of a name add nothing
// ("FirstService Residential Canada" / "... Ontario"), as long as two words of the name remain.
// A listing can file an organisation under one of its people ("Nadia Maharaj, Royal LePage Real Estate Services Ltd., Brokerage"):
// the organisation is what follows the person's name.
export function organisationName(name:string):string {
 // "Name, Company" or "Name – Company" / "Name - Company" / "Name | Company" (a dash or bar with a space on both sides).
 const m=/^([^,–—|]{3,60}?)(?:,\s*|\s+[-–—|]\s+)(.{3,})$/.exec(name.trim())
 // A team or firm named after people ("Goodale Miller Team", "Smith & Jones") is not a person.
 const firm=/&|\b(?:team|group|associates|partners|realty|homes|properties|brokerage|inc|ltd|llc|corp|company|co)\b/i
 return m&&isPersonName(m[1])&&!firm.test(m[1])&&m[1].trim().split(/\s+/).length<=3&&!/^(?:inc|ltd|llc|corp|co|limited|incorporated|brokerage|llp|pllc)\b\.?$/i.test(m[2].trim())&&m[2].trim().split(/\s+/).length>=2?m[2].trim():name
}
/** How many words of their own two names share: the searched town, joining words and a plural ending aside. Used to check an
 *  answer that two names are one place: names with fewer than two such words in common are never merged on that answer. */
export function sharedNameWords(a:string,b:string,place?:string):number {
 const town=new Set(place?words(place.split(',')[0]):[])
 // Words inside brackets count here: a name often carries its other name, its owner or its premises in them
 // ("Brand (Owner Company) Warehouse"), and this only decides which names are asked about, never what is joined.
 const own=(n:string)=>new Set(words(n.replace(/[()]/g,' ')).filter(w=>!town.has(w)&&!['of','the','at','by','for','in'].includes(w)).map(w=>w.length>4&&w.endsWith('s')&&!w.endsWith('ss')?w.slice(0,-1):w))
 const x=own(a),y=[...own(b)]
 // A word also counts when one name writes it shorter ("Cowork" / "Coworking"): the shorter form, four letters or more, opens the longer.
 const same=(v:string,w:string)=>v===w||(Math.min(v.length,w.length)>=4&&(v.startsWith(w)||w.startsWith(v)))
 return [...x].filter(v=>y.some(w=>same(v,w))).length
}
// Telephone numbers printed in a text, each as its last ten digits (so a number written with and without its country code is
// one number). A run of digits counts only at nine to thirteen digits with nothing but spaces, dots, dashes and brackets inside:
// that leaves out years, dates written with dashes (their groups are too few digits), suite numbers and references.
export function phonesIn(text:string):string[] {
 const out:string[]=[]
 for(const m of text.matchAll(/(?<![\p{L}\p{N}])\+?\(?\d[\d\s().\-]{7,18}\d(?![\p{L}\p{N}])/gu)){
  const raw=m[0],digits=raw.replace(/\D/g,'')
  if(digits.length<9||digits.length>13||/^\d{4}-\d{1,2}-\d{1,2}$/.test(raw.trim())||/\s{2,}|\n/.test(raw))continue
  const key=digits.slice(-10)
  if(!out.includes(key))out.push(key)
 }
 return out
}
// The numbers a page prints just after it names an organisation: on a listing of several, the one that belongs to this entry.
export function phonesBeside(text:string,company:string):string[] {
 const at=text.toLowerCase().indexOf(company.trim().toLowerCase())
 return at<0||!company.trim()?[]:phonesIn(text.slice(at,at+company.length+220)).slice(0,1)
}
// Whether two names are near enough to ask whether they are one organisation at one premises: two words of their own in common,
// or one name's own words all found in the other ("Fixture" and "Parcelco Fixture (Smalltown warehouse)"). This only decides what
// is asked; the answer, and the two-websites rule, decide what is joined.
export function namesNear(a:string,b:string,place?:string):boolean {
 if(sharedNameWords(a,b,place)>=2)return true
 const town=new Set(place?words(place.split(',')[0]):[])
 const own=(n:string)=>[...new Set(words(n.replace(/[()]/g,' ')).filter(w=>!town.has(w)&&!['of','the','at','by','for','in'].includes(w)))]
 const x=own(a),y=own(b),[small,big]=x.length<=y.length?[x,y]:[y,x]
 return small.length>=1&&small.every(w=>w.length>=4&&big.includes(w))
}
export function sameOrganisation(a:string,b:string,place?:string):boolean {
 const region=new Set(place?words(place.split(',').slice(1).join(' ')):[])
 const town=new Set(place?words(place.split(',')[0]):[])
 const trim=(w:string[])=>{const out=[...w];while(out.length>2&&region.has(out.at(-1)!))out.pop();return out}
 // A name can carry its other name in brackets: "Milton, Ontario (Town of Milton)".
 const forms=(n:string)=>[organisationName(n),...[...n.matchAll(/\(([^)]{3,})\)/g)].map(m=>m[1])].map(v=>trim(words(v))).filter(w=>w.length)
 const one=(x:string[],y:string[])=>{
  if(x.join('')===y.join(''))return true
  // The same words in another order ("Halton Region" / "Region of Halton").
  const bag=(w:string[])=>w.filter(v=>v!=='of'&&v!=='the').sort().join(' ')
  if(x.length>=2&&y.length>=2&&bag(x)===bag(y))return true
  // A kind-of-business word at the end adds nothing to a name ("LandLord" / "LandLord Realty", "Kipling Group" / "Kipling").
  const bare=(w:string[])=>{const out=[...w];while(out.length>1&&KIND.has(out.at(-1)!))out.pop();return out.join(' ')}
  if(bare(x)===bare(y))return true
  // A venue is listed under many near-names ("Legacy Banquet & Convention Centre" / "Oakville Legacy Banquets and Convention" /
  // "Oakville Legacy Banquet Hall & Convention Center"): without the searched town, the words for a kind of premises and a
  // plural ending, the same two or more words are the same place.
  const core=(w:string[])=>w.filter(v=>!town.has(v)&&!PREMISES.has(v)&&v!=='of'&&v!=='the').map(v=>v.length>4&&v.endsWith('s')&&!v.endsWith('ss')?v.slice(0,-1):v).sort().join(' ')
  if(town.size&&core(x).split(' ').length>=2&&core(x)===core(y))return true
  // A legal form inside a name ("... Services Ltd., Brokerage" / "... Services Success Team, Brokerage") says nothing about which body
  // it is: the continuing-name rule below reads the names without them, so a team of a brokerage is that brokerage.
  const LEGAL=new Set(['ltd','limited','inc','incorporated','corp','corporation','llc','llp','co','brokerage'])
  const plainX=x.filter(w=>!LEGAL.has(w)),plainY=y.filter(w=>!LEGAL.has(w))
  const [short,long]=plainX.length<=plainY.length?[plainX,plainY]:[plainY,plainX]
  // One name continuing the other ("Town of Oakville" / "Town of Oakville Special Events Services") is a unit of the same body.
  if(short.length>=2&&short.every((w,i)=>long[i]===w))return true
  // A one-word name and the same name with only the searched region or country after it ("Brightwell" / "Brightwell Canada"):
  // a company and its arm in that country. Any other added word names a different body ("LandLord" / "LandLord Insurance").
  return short.length===1&&long.length>1&&long[0]===short[0]&&!town.has(short[0])&&!region.has(short[0])&&long.slice(1).every(w=>region.has(w))
 }
 return forms(a).some(x=>forms(b).some(y=>one(x,y)))
}

// Hosts that carry many organisations' pages: two names found there are not thereby one organisation.
const SHARED_HOSTS=new Set(['linkedin','facebook','instagram','twitter','x','youtube','tiktok','google','yelp','eventbrite','wixsite','wix','squarespace','weebly','wordpress','blogspot','business','godaddysites','webflow','myshopify','carrd','notion','medium','substack','github','yellowpages','canada411','zoominfo','glassdoor','indeed','kijiji','tripadvisor','opentable','weddingwire','theknot','booking','expedia'])
const host=(v:string|null|undefined):string|null=>{
 if(!v||!v.trim())return null
 try{return new URL(/^[a-z]+:\/\//i.test(v)?v:'https://'+v).hostname.toLowerCase().replace(/^www\./,'')||null}catch{return null}
}
/** Two names whose own website is the same site are one organisation. A host shared by many organisations proves nothing. */
export function sameWebsite(a:string|null|undefined,b:string|null|undefined):boolean {
 const x=host(a),y=host(b)
 if(!x||!y)return false
 // A part of a website (conferences.example.org) is that website (example.org). The shorter address must be a website's own
 // name, never a public ending many organisations sit under ("on.ca", "co.uk": a short label before a two-letter one).
 const [short,long]=x.length<=y.length?[x,y]:[y,x],parts=short.split('.')
 const own=parts.length>=2&&!(parts.at(-1)!.length===2&&parts.at(-2)!.length<=3)
 if(x!==y&&!(own&&long.endsWith('.'+short)))return false
 return !long.split('.').some(l=>SHARED_HOSTS.has(l))
}
