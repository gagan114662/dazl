/** Untrusted public structured records. These are candidates, not an approval or a delivery verdict. */
export interface PublicPerson { name:string; role:string|null; email:string|null; employer:string|null }
export function publicPeople(blocks:string[]):PublicPerson[]{
 const nodes:Record<string,unknown>[]=[],ids=new Map<string,Record<string,unknown>>()
 const walk=(value:unknown,depth=0)=>{
  if(depth>12||nodes.length>=500)return
  if(Array.isArray(value)){for(const child of value)walk(child,depth+1);return}
  if(!value||typeof value!=='object')return
  const node=value as Record<string,unknown>;nodes.push(node)
  if(typeof node['@id']==='string'&&(!ids.has(node['@id'])||Object.keys(node).length>1))ids.set(node['@id'],node)
  for(const child of Object.values(node))if(child&&typeof child==='object')walk(child,depth+1)
 }
 for(const block of blocks.slice(0,8)){if(block.length>40000)continue;try{walk(JSON.parse(block))}catch{ /* malformed data is not evidence */ }}
 const text=(v:unknown,max=200)=>typeof v==='string'&&v.trim()?v.trim().slice(0,max):null
 // A field may be written as a list. Every role counts; an address only when the list holds exactly one.
 const list=(v:unknown)=>Array.isArray(v)?v.filter(x=>typeof x==='string'&&x.trim()):[v]
 const people:PublicPerson[]=[],seen=new Set<string>()
 for(const node of nodes){
  const types=Array.isArray(node['@type'])?node['@type']:[node['@type']]
  if(!types.includes('Person'))continue
  const name=text(node.name,120);if(!name)continue
  let org=node.worksFor
  if(org&&typeof org==='object'&&!Array.isArray(org)){
   const o=org as Record<string,unknown>;org=typeof o.name==='string'?o.name:typeof o['@id']==='string'?ids.get(o['@id'])?.name:null
  }
  const emails=list(node.email),roles=list(node.jobTitle)
  const email=text(emails.length===1?emails[0]:null,260)?.replace(/^mailto:/i,'')??null
  const person={name,role:text(roles.length>1?roles.join(', '):roles[0],150),email:email&&/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)?email:null,employer:text(org)}
  const key=JSON.stringify(person);if(!seen.has(key)){seen.add(key);people.push(person)}
  if(people.length>=100)break
 }
 return people
}
