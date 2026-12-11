/** Search suggestions only; a candidate address is never a verified contact. */
export function buyerContactQueries(company:string,domain:string|null,person:string|null,roles:string[]):string[]{
  const quoted=(value:string)=>JSON.stringify(value.slice(0,200))
  const companyQuery=quoted(company),name=person?quoted(person):'staff directory'
  const host=domain?.trim().toLowerCase().replace(/^www\./,'')
  const validHost=host&&/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)?host:null
  const scope=validHost?`site:${validHost}`:companyQuery
  const queries=[`${scope} ${name} work email`,`${scope} team staff contact email ${roles.slice(0,2).map(quoted).join(' ')}`,`site:linkedin.com/in ${companyQuery} ${person?name:roles.slice(0,2).map(quoted).join(' OR ')||'purchasing contact'} LinkedIn`,`${companyQuery} ${name} email`]
  const parts=person?.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().split(/\s+/).map(p=>p.replace(/[^a-z'-]/g,'').replace(/['-]/g,'')).filter(Boolean)??[]
  if(validHost&&parts.length>=2){
    const first=parts[0],last=parts.at(-1)!
    const patterns=[`${first}.${last}`,`${first[0]}${last}`,`${first}${last}`,first]
    queries.push([...new Set(patterns)].map(local=>quoted(`${local}@${validHost}`)).join(' OR '))
  }
  return queries
}
