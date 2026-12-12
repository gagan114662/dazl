// What may be researched as a buyer: one real organisation, backed by a sentence about it. A list of businesses, a public
// dataset or a scrap of contact data is not a company, and the same organisation is researched once.
export type Rejection='directory_or_list'|'dataset'|'junk_evidence'
const words=(s:string)=>s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/\([^)]*\)/g,' ').replace(/\b(?:inc|ltd|llc|corp|co|limited|incorporated|corporation)\b\.?/g,' ').replace(/[^\p{L}\p{N}]+/gu,' ').trim().split(' ').filter(Boolean)
// "Event planners in Oakville", "venues and event planners", "Top 10 ... near Milton": a category of businesses, not one.
const LIST_NAME=/^(?:[Tt]op|[Bb]est)\s+\d+\b|^\d+\s+[Bb]est\b|\b(?:[a-z]+(?:ers|ors|ies|ants|ages|ues|ms|ts))\s+(?:in|near|around)\s+[A-Z][\p{L}'.-]+(?:[ ,]+[A-Z][\p{L}'.-]+)*$|\b[a-z]+s\s+and\s+(?:[a-z]+\s+)?[a-z]+s$/u
const DATASET=/\b(?:this dataset|open data|data catal|datasets?\b)/i
export function candidateRejection(name:string,signal:string,evidence:{url:string;title:string;snippet:string},entity?:unknown):Rejection|null {
 if(entity==='directory_or_list')return 'directory_or_list'
 if(entity==='government_dataset')return 'dataset'
 if(LIST_NAME.test(name.trim()))return 'directory_or_list'
 let path='';try{path=new URL(evidence.url).pathname}catch{/* not a URL */}
 if(DATASET.test(signal)||/\/datasets?\//i.test(path)||/\bdatasets?\b/i.test(evidence.title))return 'dataset'
 // Evidence must say something: a bare address, link or progress scrap is not a statement about the organisation.
 const said=signal.replace(/\S+@\S+|https?:\/\/\S+|\d+(?:\.\d+)?%\s*complete/gi,' ').split(/\s+/).filter(w=>/^[\p{L}'’-]{2,}$/u.test(w.replace(/[.,;:!?()"“”]/g,'')))
 if(said.length<2||/\d+(?:\.\d+)?%\s*complete/i.test(signal))return 'junk_evidence'
 return null
}
export function sameOrganisation(a:string,b:string):boolean {
 const x=words(a),y=words(b)
 if(!x.length||!y.length)return false
 if(x.join('')===y.join(''))return true
 const [short,long]=x.length<=y.length?[x,y]:[y,x]
 // One name continuing the other ("Town of Oakville" / "Town of Oakville Special Events Services") is a unit of the same body.
 return short.length>=2&&short.every((w,i)=>long[i]===w)
}
