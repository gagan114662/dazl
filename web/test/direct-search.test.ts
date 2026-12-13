// Order F4: when the search service says every source is unavailable, the web server may ask a keyless HTML search page
// itself, from its own address. Off unless DAZL_DIRECT_SEARCH=1; never a reason for a search to fail.
import test from 'node:test'
import assert from 'node:assert/strict'
process.env.HERMES_SEARCH_URL='http://search.fixture.test:8001'
process.env.HERMES_SEARCH_RETRY_MS='1';process.env.HERMES_SEARCH_BACKOFF_MS='1'
const mod=await import('../lib/search/direct-search.ts').catch(()=>null)
const hermes=await import('../lib/search/hermes-search.ts') as unknown as {freeQueries?:(queries:string[],usage:{searches:number})=>Promise<Record<string,{url:string;title:string;snippet:string}[]>>}
const page=(rows:Array<[string,string,string]>)=>'<html><body>'+rows.map(([url,title,snippet])=>`<div class="result results_links"><h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}&amp;rut=abc">${title}</a></h2><a class="result__snippet" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}">${snippet}</a></div>`).join('')+'</body></html>'
const html=(text:string,status=200)=>new Response(text,{status,headers:{'content-type':'text/html'}})
const usage=()=>({input_tokens:0,output_tokens:0,cache_read_tokens:0,cache_write_tokens:0,searches:0,requests:0,usd:0})
const withEnv=async(value:string|undefined,run:()=>Promise<void>)=>{const old=process.env.DAZL_DIRECT_SEARCH;if(value===undefined)delete process.env.DAZL_DIRECT_SEARCH;else process.env.DAZL_DIRECT_SEARCH=value;try{await run()}finally{if(old===undefined)delete process.env.DAZL_DIRECT_SEARCH;else process.env.DAZL_DIRECT_SEARCH=old;mod?.resetDirectSearch()}}

test('the result page is read into title, address and snippet, with the redirect unwrapped and markup removed',()=>{
 assert.ok(mod,'the fallback must exist')
 const rows=mod!.parseResultPage(page([['https://harbourhall.example/venue?a=1&b=2','Harbour <b>Hall</b> &amp; Rooms','Event <b>venues</b> in Fixtureville'],['https://second.example/','Second','Two']])+'<a class="result__a" href="javascript:alert(1)">bad</a><a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=x.example">ad</a>')
 assert.deepEqual(rows,[{title:'Harbour Hall & Rooms',url:'https://harbourhall.example/venue?a=1&b=2',snippet:'Event venues in Fixtureville'},{title:'Second',url:'https://second.example/',snippet:'Two'}])
 assert.deepEqual(mod!.parseResultPage('<html>If this error persists, please let us know: anomaly</html>'),[])
})

test('it is off by default: nothing is asked without the switch',async()=>{
 const real=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return html(page([['https://a.example/','A','a']]))}
 try{await withEnv(undefined,async()=>{assert.equal(mod!.directSearchEnabled(),false);assert.deepEqual(await mod!.directSearch(['venues Fixtureville'],{gapMs:0}),{});assert.equal(calls,0)})}finally{globalThis.fetch=real}
})

test('switched on, each query is asked once, one at a time with a pause, with no key and nothing but the query',async()=>{
 const real=globalThis.fetch;const at:number[]=[];const seen:string[]=[]
 globalThis.fetch=async(input,init)=>{at.push(Date.now());const u=new URL(String(input));seen.push(u.origin+u.pathname+'|'+u.searchParams.get('q'));const h=new Headers(init?.headers);assert.equal(h.has('authorization'),false);assert.equal(h.has('cookie'),false);assert.deepEqual([...u.searchParams.keys()],['q']);return html(page([['https://a.example/'+at.length,'A','a']]))}
 try{await withEnv('1',async()=>{
  const got=await mod!.directSearch(['one','two','one'],{gapMs:60})
  assert.deepEqual(seen,['https://html.duckduckgo.com/html/|one','https://html.duckduckgo.com/html/|two'],'a repeated query is asked once')
  assert.ok(at[1]-at[0]>=50,'spaced');assert.equal(got.one.length,1);assert.equal(got.two[0].url,'https://a.example/2')
 })}finally{globalThis.fetch=real}
})

test('a refusal, an empty page, a dropped connection or a slow answer gives nothing and never throws; a refusal rests the fallback',async()=>{
 const real=globalThis.fetch;let calls=0
 try{await withEnv('1',async()=>{
  globalThis.fetch=async()=>{calls++;throw new Error('offline')}
  assert.deepEqual(await mod!.directSearch(['a'],{gapMs:0}),{})
  globalThis.fetch=async()=>{calls++;return html('<html>anomaly</html>',202)}
  assert.deepEqual(await mod!.directSearch(['b','c'],{gapMs:0}),{},'a challenge page is a refusal')
  const before=calls
  globalThis.fetch=async()=>{calls++;return html(page([['https://a.example/','A','a']]))}
  assert.deepEqual(await mod!.directSearch(['d'],{gapMs:0}),{},'resting after the refusal: nobody is asked')
  assert.equal(calls,before);assert.equal(before,2,'the second query of the refused call was not sent either')
  mod!.resetDirectSearch()
  assert.equal((await mod!.directSearch(['d'],{gapMs:0})).d.length,1)
 })}finally{globalThis.fetch=real}
})

test('one call sends at most a few queries and private or odd result addresses are dropped',async()=>{
 const real=globalThis.fetch;let calls=0
 globalThis.fetch=async()=>{calls++;return html(page([['http://127.0.0.1/admin','Local','x'],['https://ok.example/','Ok','fine'],['ftp://files.example/','Ftp','x']]))}
 try{await withEnv('1',async()=>{
  const got=await mod!.directSearch(['q1','q2','q3','q4','q5','q6','q7','q8'],{gapMs:0})
  assert.equal(calls,mod!.DIRECT_SEARCH_MAX_QUERIES);assert.ok(mod!.DIRECT_SEARCH_MAX_QUERIES<=6)
  assert.deepEqual(got.q1.map(r=>r.url),['https://ok.example/'])
 })}finally{globalThis.fetch=real}
})

test('the search service refusing every source falls back to the web server asking itself, only when switched on',async()=>{
 assert.equal(typeof hermes.freeQueries,'function')
 const real=globalThis.fetch;let bridge=0,direct=0
 globalThis.fetch=async input=>{const u=new URL(String(input));if(u.hostname==='search.fixture.test'){bridge++;return Response.json({error:'search_sources_unavailable'},{status:503})}if(u.hostname==='html.duckduckgo.com'){direct++;return html(page([['https://harbourhall.example/','Harbour Hall','Event venues in Fixtureville']]))}throw new Error('unexpected '+u.hostname)}
 try{
  await withEnv('1',async()=>{
   const u=usage();const got=await hermes.freeQueries!(['event venues Fixtureville'],u)
   assert.equal(got['event venues Fixtureville'][0].url,'https://harbourhall.example/');assert.equal(bridge,1,'no minutes of retries first');assert.equal(direct,1)
  })
  bridge=0;direct=0
  await withEnv('1',async()=>{
   globalThis.fetch=async input=>{const u=new URL(String(input));if(u.hostname==='search.fixture.test'){bridge++;return Response.json({'event venues Fixtureville':[{url:'https://bridge.example/',title:'B',snippet:'b'}]})}direct++;return html('')}
   const got=await hermes.freeQueries!(['event venues Fixtureville'],usage())
   assert.equal(got['event venues Fixtureville'][0].url,'https://bridge.example/');assert.equal(direct,0,'an answering search service is never bypassed')
  })
 }finally{globalThis.fetch=real}
})

test('with the fallback switched on but refused too, the search still fails the way it did before',async()=>{
 const real=globalThis.fetch;let direct=0
 globalThis.fetch=async input=>{const u=new URL(String(input));if(u.hostname==='search.fixture.test')return Response.json({error:'search_sources_unavailable'},{status:503});direct++;return html('<html>anomaly</html>',202)}
 try{await withEnv('1',async()=>{
  await assert.rejects(()=>hermes.freeQueries!(['event venues Fixtureville'],usage()),/search_sources_unavailable/)
  assert.equal(direct,1,'asked once, then left alone through the retries')
 })}finally{globalThis.fetch=real}
})
