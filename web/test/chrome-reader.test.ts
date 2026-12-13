// Order F5: the third page reader. A page the direct reader and the keyless public reader both failed on is asked for
// from the headless-Chrome service (ops/chrome_reader.mjs), when DAZL_CHROME_READER_URL names one. Unset = off.
import test from 'node:test'
import assert from 'node:assert/strict'
const mod=await import('../lib/search/chrome-reader.ts').catch(()=>null)
const answer={ok:true,url:'https://brokerage.example/team',final_url:'https://www.brokerage.example/team',status:200,title:'Our team | Fixture Brokerage',text:'Jordan Fixture, Broker of Record. '+'Fixture Brokerage serves Fixtureville. '.repeat(8),links:['https://www.brokerage.example/contact','mailto:x@brokerage.example'],truncated:false,cached:false}
const withEnv=async(env:Record<string,string|undefined>,run:()=>Promise<void>)=>{const old:Record<string,string|undefined>={};for(const k in env){old[k]=process.env[k];if(env[k]===undefined)delete process.env[k];else process.env[k]=env[k]}try{await run()}finally{for(const k in old){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k]}}}
const ON={DAZL_CHROME_READER_URL:'http://reader.fixture.test:48904/',DAZL_CHROME_READER_TOKEN:undefined}

test('with no service named the reader is off and nothing is asked',async()=>{
 assert.ok(mod,'the client must exist')
 const real=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return Response.json(answer)}
 try{await withEnv({DAZL_CHROME_READER_URL:undefined},async()=>{assert.equal(mod!.chromeReaderEnabled(),false);assert.equal(await mod!.readThroughChromeReader('https://brokerage.example/team'),null);assert.equal(calls,0)})}finally{globalThis.fetch=real}
})

test('the page comes back as title, text and web links; the service is sent the address and nothing else',async()=>{
 const real=globalThis.fetch;const seen:Array<{url:string;body:unknown;auth:string|null}>=[]
 globalThis.fetch=async(input,init)=>{seen.push({url:String(input),body:JSON.parse(String(init?.body)),auth:new Headers(init?.headers).get('authorization')});assert.equal(init?.method,'POST');return Response.json(answer)}
 try{
  await withEnv(ON,async()=>{
   const page=await mod!.readThroughChromeReader('https://brokerage.example/team')
   assert.deepEqual(seen,[{url:'http://reader.fixture.test:48904/read',body:{url:'https://brokerage.example/team'},auth:null}])
   assert.equal(page?.url,'https://brokerage.example/team');assert.equal(page?.title,'Our team | Fixture Brokerage');assert.match(page?.text??'',/Jordan Fixture, Broker of Record/);assert.equal(page?.page_age,null)
   assert.deepEqual(page?.navigation_links,['https://www.brokerage.example/contact'])
  })
  await withEnv({...ON,DAZL_CHROME_READER_TOKEN:'fixture-reader-token'},async()=>{await mod!.readThroughChromeReader('https://brokerage.example/about');assert.equal(seen.at(-1)?.auth,'Bearer fixture-reader-token')})
 }finally{globalThis.fetch=real}
})

test('a refusal, a thin page, a broken answer, an error status or a dead service is no page, never an exception',async()=>{
 const real=globalThis.fetch
 try{await withEnv(ON,async()=>{
  for(const reply of [()=>Response.json({ok:false,error:'blocked',status:403,cached:false}),()=>Response.json({ok:false,error:'robots',cached:false}),()=>Response.json({...answer,text:'too short'}),()=>Response.json({...answer,text:7}),()=>Response.json([1,2]),()=>new Response('<html>bad gateway</html>',{status:502}),()=>new Response('not json',{status:200}),()=>{throw new Error('ECONNREFUSED')}]){
   globalThis.fetch=async()=>reply()
   assert.equal(await mod!.readThroughChromeReader('https://brokerage.example/x'+Math.random()),null)
  }
 })}finally{globalThis.fetch=real}
})

test('a private, credentialed or non-web address is never sent to the service',async()=>{
 const real=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return Response.json(answer)}
 try{await withEnv(ON,async()=>{
  for(const u of ['http://localhost/admin','http://127.0.0.1:3131/api','https://user:pw@x.example/','http://10.0.0.5/','https://intranet/','ftp://x.example/','http://192.168.1.4/x','https://x.local/','not a url'])assert.equal(await mod!.readThroughChromeReader(u),null)
  assert.equal(calls,0)
 })}finally{globalThis.fetch=real}
})

test('the hard-page reader tries the public reader first and the Chrome service only when that gave nothing',async()=>{
 const real=globalThis.fetch;const asked:string[]=[]
 const jina='Title: Fixture Board\n\nURL Source: https://board.example/\n\nMarkdown Content:\n'+'A request posted on the board by a household in Fixtureville. '.repeat(8)
 try{await withEnv({...ON,DAZL_PUBLIC_READER:'1'},async()=>{
  globalThis.fetch=async input=>{const u=String(input);asked.push(new URL(u).hostname);return u.startsWith('https://r.jina.ai/')?new Response(jina,{status:200}):Response.json(answer)}
  const first=await mod!.readHardPage('https://board.example/',{gapMs:0})
  assert.equal(first?.title,'Fixture Board');assert.deepEqual(asked,['r.jina.ai'],'the Chrome service is not asked when the public reader read the page')
  asked.length=0
  globalThis.fetch=async input=>{const u=String(input);asked.push(new URL(u).hostname);return u.startsWith('https://r.jina.ai/')?new Response('Title: \n\nWarning: Target URL returned error 403: Forbidden\n\nMarkdown Content:\nblocked',{status:200}):Response.json(answer)}
  const second=await mod!.readHardPage('https://brokerage.example/team',{gapMs:0})
  assert.equal(second?.title,'Our team | Fixture Brokerage');assert.deepEqual(asked,['r.jina.ai','reader.fixture.test'])
 })
 await withEnv({DAZL_CHROME_READER_URL:undefined,DAZL_PUBLIC_READER:'1'},async()=>{
  asked.length=0;globalThis.fetch=async input=>{asked.push(new URL(String(input)).hostname);return new Response('nope',{status:429})}
  assert.equal(await mod!.readHardPage('https://brokerage.example/other',{gapMs:0}),null);assert.deepEqual(asked,['r.jina.ai'],'with no service named, exactly the behaviour there was before')
 })
 }finally{globalThis.fetch=real}
})

test('the buyer search uses the hard-page reader in both places where it used the public reader alone',async()=>{
 const {readFileSync}=await import('node:fs')
 const source=readFileSync(new URL('../lib/search/hermes-search.ts',import.meta.url),'utf8')
 assert.equal((source.match(/readHardPage/g)??[]).length,3,'one import and two uses')
 assert.equal((source.match(/readThroughPublicReader/g)??[]).length,0,'no call left that skips the third reader')
})
