import test from 'node:test'
import assert from 'node:assert/strict'
import { readThroughPublicReader } from '../lib/search/public-reader.ts'

test('#2727 records bounded public reader failure reasons and preserves the null result', async () => {
  const before = globalThis.fetch
  const reasons: string[] = []
  const url = 'https://board.example/list'
  try {
    for (const [status, reason] of [[401, 'blocked'], [403, 'blocked'], [429, 'blocked'], [404, 'not_found'], [413, 'too_large'], [503, 'other']] as const) {
      globalThis.fetch = async () => new Response(null, { status })
      assert.equal(await readThroughPublicReader(url, { gapMs: 0, onFailure: code => reasons.push(code) }), null)
      assert.equal(reasons.pop(), reason)
    }
    globalThis.fetch = async () => new Response('public text without a rendered page')
    assert.equal(await readThroughPublicReader(url, { gapMs: 0, onFailure: code => reasons.push(code) }), null)
    assert.equal(reasons.pop(), 'not_html')
    globalThis.fetch = async () => new Response('Markdown Content:\nVerify you are a human')
    assert.equal(await readThroughPublicReader(url, { gapMs: 0, onFailure: code => reasons.push(code) }), null)
    assert.equal(reasons.pop(), 'blocked')
    globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) }) }
    assert.equal(await readThroughPublicReader(url, { gapMs: 0, onFailure: code => reasons.push(code) }), null)
    assert.equal(reasons.pop(), 'timeout')
    globalThis.fetch = async () => { throw new DOMException('deadline', 'TimeoutError') }
    assert.equal(await readThroughPublicReader(url, { gapMs: 0, onFailure: code => reasons.push(code) }), null)
    assert.equal(reasons.pop(), 'timeout')
    globalThis.fetch = async () => { throw new TypeError('fetch failed') }
    assert.equal(await readThroughPublicReader(url, { gapMs: 0, onFailure: code => reasons.push(code) }), null)
    assert.equal(reasons.pop(), 'network')
    assert.equal(await readThroughPublicReader('http://localhost/', { gapMs: 0, onFailure: code => reasons.push(code) }), null)
    assert.equal(reasons.pop(), 'skipped_by_rule')
  } finally { globalThis.fetch = before }
})
process.env.DAZL_PUBLIC_READER='1'
const mod=await import('../lib/search/public-reader.ts').catch(()=>null)
const body=(text:string)=>new Response(text,{status:200,headers:{'content-type':'text/plain'}})
const rendered='Title: Private Chef Jobs in Burlington\n\nURL Source: https://board.example/chef-jobs/burlington,ontario\n\nMarkdown Content:\n### Josh H\n\nSave me from takeout\n\nMy wife and I are looking for an in home chef minimum 3 days a week to prepare dinner for us. '+'More detail about the household and its kitchen. '.repeat(6)+'\n\n[Next page](https://board.example/chef-jobs/burlington,ontario?page=2) [Other](/chef-jobs/oakville,ontario) [mail](mailto:x@y.example)'
test('a page that refuses the direct reader is read through the keyless public reader, with its title, text and links',async()=>{
 assert.ok(mod,'the fallback reader must exist')
 const real=globalThis.fetch;const asked:string[]=[]
 globalThis.fetch=async(input,init)=>{asked.push(String(input));assert.equal(new Headers(init?.headers).has('authorization'),false,'no key is ever sent');return body(rendered)}
 try{
  const page=await mod!.readThroughPublicReader('https://board.example/chef-jobs/burlington,ontario',{gapMs:0})
  assert.deepEqual(asked,['https://r.jina.ai/https://board.example/chef-jobs/burlington,ontario'])
  assert.equal(page?.url,'https://board.example/chef-jobs/burlington,ontario');assert.equal(page?.title,'Private Chef Jobs in Burlington')
  assert.match(page?.text??'',/looking for an in home chef minimum 3 days a week/);assert.doesNotMatch(page?.text??'',/Markdown Content|URL Source/)
  assert.deepEqual(page?.navigation_links,['https://board.example/chef-jobs/burlington,ontario?page=2','https://board.example/chef-jobs/oakville,ontario'])
 }finally{globalThis.fetch=real}
})
test('a blocked, empty or failed rendering is no page at all, and private or credentialed addresses are never sent out',async()=>{
 const real=globalThis.fetch;let calls=0
 try{
  globalThis.fetch=async()=>{calls++;return body('Title: \n\nURL Source: https://x.example/\n\nWarning: Target URL returned error 403: Forbidden\n\nMarkdown Content:\nYou have been blocked by network security. '+'x'.repeat(400))}
  assert.equal(await mod!.readThroughPublicReader('https://x.example/',{gapMs:0}),null)
  globalThis.fetch=async()=>{calls++;return body('Title: A\n\nMarkdown Content:\nshort')}
  assert.equal(await mod!.readThroughPublicReader('https://x.example/',{gapMs:0}),null)
  globalThis.fetch=async()=>{calls++;return new Response('nope',{status:429})}
  assert.equal(await mod!.readThroughPublicReader('https://x.example/',{gapMs:0}),null)
  globalThis.fetch=async()=>{calls++;throw new Error('offline')}
  assert.equal(await mod!.readThroughPublicReader('https://x.example/',{gapMs:0}),null)
  const before=calls
  for(const u of ['http://localhost/admin','http://127.0.0.1:3131/api','https://user:pw@x.example/','http://10.0.0.5/','https://intranet/','ftp://x.example/','http://192.168.1.4/x','https://x.local/'])assert.equal(await mod!.readThroughPublicReader(u,{gapMs:0}),null)
  assert.equal(calls,before)
 }finally{globalThis.fetch=real}
})
test('the reader can be switched off, and its requests are spaced',async()=>{
 const real=globalThis.fetch;const at:number[]=[]
 try{
  globalThis.fetch=async()=>{at.push(Date.now());return body(rendered)}
  await Promise.all([mod!.readThroughPublicReader('https://a.example/1',{gapMs:60}),mod!.readThroughPublicReader('https://a.example/2',{gapMs:60}),mod!.readThroughPublicReader('https://a.example/3',{gapMs:60})])
  assert.equal(at.length,3);assert.ok(at[1]-at[0]>=50&&at[2]-at[1]>=50,'one at a time with a pause: '+at.map(t=>t-at[0]))
  process.env.DAZL_PUBLIC_READER='0';const n=at.length
  assert.equal(await mod!.readThroughPublicReader('https://a.example/4',{gapMs:0}),null);assert.equal(at.length,n)
 }finally{globalThis.fetch=real;process.env.DAZL_PUBLIC_READER='1'}
})
