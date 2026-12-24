import {HONORIFIC} from '../outreach/generic-inbox.ts'
/** Search suggestions only; a candidate address is never a verified contact. */
export function buyerContactQueries(company:string,domain:string|null,person:string|null,roles:string[]):string[]{
  const quoted=(value:string)=>JSON.stringify(value.slice(0,200))
  const companyQuery=quoted(company),name=person?quoted(person):'staff directory'
  const host=domain?.trim().toLowerCase().replace(/^www\./,'')
  const validHost=host&&/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)?host:null
  const scope=validHost?`site:${validHost}`:companyQuery
  const queries=[`${scope} ${name} work email`,`${scope} team staff contact email ${roles.slice(0,2).map(quoted).join(' ')}`,`site:linkedin.com/in ${companyQuery} ${person?name:roles.slice(0,2).map(quoted).join(' OR ')||'purchasing contact'} LinkedIn`,`${companyQuery} ${name} email`]
  const parts=person?.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().split(/\s+/).map(p=>p.replace(/[^a-z'-]/g,'').replace(/['-]/g,'')).filter(Boolean)??[]
  // #2670: a form of address before the name (Dr., Prof.) is not the first name, as nameBound reads it: "Dr. Amira Haddad" is asked
  // for as amira.haddad@ and amira@, and as printed only in the two shapes a title makes (dr.haddad@, drhaddad@), never dr@. As printed,
  // nameBound reads the first title as the first name, so "Prof. Dr. Amira Haddad" is asked for as prof.haddad@.
  let at=0
  while(at<parts.length-1&&HONORIFIC.test(parts[at]!))at++
  const own=parts.slice(at),last=parts.at(-1)!,title=at?parts[0]:undefined
  const patterns=own.length>=2?[`${own[0]}.${last}`,`${own[0]![0]}${last}`,`${own[0]}${last}`,own[0]!]:[]
  if(title)patterns.push(`${title}.${last}`,`${title}${last}`)
  if(validHost&&patterns.length)queries.push([...new Set(patterns)].map(local=>quoted(`${local}@${validHost}`)).join(' OR '))
  return queries
}
