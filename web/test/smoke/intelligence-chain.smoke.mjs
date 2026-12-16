// Signed-in browser session -> actual route admission+ledger -> unrelated play -> actual website handler recall.
// The entry changed with GetFoolish/dazl-qa#6: the app's review editor is gone, so the requests it sent are issued by the
// signed-in page itself (window.fetch on /app/leads; test/helpers/website-review-requests.mjs builds the same bodies). The
// browser forwards the three API endpoints to the fixture RPC process, not hand-built success JSON: the real route
// handlers, real SQLite transactions and the real decision ledger. No runner flush, outbound transport or paid call.
// The test DB and authenticated actor are fixtures, never a live account.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import readline from 'node:readline'
import {mkdirSync,writeFileSync} from 'node:fs'
import path from 'node:path'
import {loadPlaywright,newContext,startServer,root} from './harness.mjs'
import {add,dismiss,restore,estimateBody,scanBody,send} from '../helpers/website-review-requests.mjs'
const {chromium}=loadPlaywright();const out=path.join(root,'preview','intelligence-chain');mkdirSync(out,{recursive:true})
const child=spawn(process.execPath,['--experimental-strip-types','--no-warnings','--import','./test/helpers/net-fence.ts','--loader','./test/helpers/intelligence-chain-loader.mjs','./test/helpers/intelligence-chain-runtime.mts'],{cwd:root,env:{...process.env},stdio:['pipe','pipe','pipe']})
let seq=0,stderr='';const pending=new Map();child.stderr.on('data',d=>stderr+=d)
readline.createInterface({input:child.stdout}).on('line',l=>{try{const j=JSON.parse(l);const p=pending.get(j.id);if(!p)throw Error(l);pending.delete(j.id);p.resolve(j.result)}catch{for(const p of pending.values())p.reject(Error(l+stderr))}})
const rpc=(op,body)=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});child.stdin.write(JSON.stringify({id,op,body})+'\n')})
child.on('exit',code=>{for(const p of pending.values())p.reject(Error(`RPC exit${code} ${stderr}`))})
const srv=await startServer();let browser
try{
 browser=await chromium.launch();const ctx=await newContext(browser,srv);const page=await ctx.newPage();await page.setViewportSize({width:1280,height:1000})
 const forwarded=[]
 for(const [endpoint,op] of [['icp-from-url','website'],['estimate','estimate'],['','admit']])await page.route(`**/api/scan${endpoint?'/'+endpoint:''}`,async r=>{forwarded.push(op);const result=await rpc(op,r.request().postDataJSON());await r.fulfill({status:result.status,json:result.body})})
 await page.goto(srv.base+'/app/leads');assert.equal(new URL(page.url()).pathname,'/app/leads','the session is signed in')
 const keep=(name,value)=>writeFileSync(path.join(out,name+'.json'),JSON.stringify(value,null,1))
 // The website read: the real handler's answer, with the draft receipt a reviewed run needs.
 async function read(){const r=await send(page,'/api/scan/icp-from-url',{url:'https://seller.example'});assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(typeof r.body.website_draft_receipt,'string');assert.ok(r.body.icp?.research);return r.body}
 // The reviewed run: the real estimate (its price and the approval of exactly this draft), then the real admission.
 async function submit(query,site,icp){
  const quote=await send(page,'/api/scan/estimate',estimateBody({query,offer:site.sells,icp,receipt:site.website_draft_receipt}));assert.equal(quote.status,200,JSON.stringify(quote.body))
  const run=await send(page,'/api/scan',scanBody({query,offer:site.sells,icp,ack:quote.body.estimate.ack,approval:quote.body.website_approval_receipt}));assert.equal(run.status,202,JSON.stringify(run.body));assert.match(run.body.job_id,/^[a-f0-9]{24}$/)
  await rpc('finish');return run.body.job_id}
 let site=await read();let icp=restore(dismiss(add(site.icp,'Clinic managers'),'Clinic managers'),'Clinic managers');const first=await submit('Find clinic managers',site,icp)
 let state=await rpc('inspect');assert.equal(state.decisions.length,1);assert.equal(state.decisions[0].action,'confirm');assert.equal(state.decisions[0].actor_id,'chain-actor');assert.equal(state.decisions[0].job_id,first)
 const unrelated=await rpc('admit',{query:'Find software developers',offer:'A different service'});assert.equal(unrelated.status,202);await rpc('finish')
 site=await read();assert.ok(site.icp.who.includes('Clinic managers'),'the confirmed statement is recalled into the next draft after an unrelated play');keep('confirmed-recalled-after-unrelated',{who:site.icp.who,research:site.icp.research,intelligence:site.intelligence})
 await submit('Find clinics without the dismissed persona',site,dismiss(site.icp,'Clinic managers'))
 state=await rpc('inspect');assert.equal(state.decisions.length,2);assert.equal(state.decisions[1].action,'reject')
 site=await read();assert.ok(!site.icp.who.includes('Clinic managers'),'the rejected statement stays out of the next draft');assert.ok(site.icp.research.hyps.some(h=>h.t==='Clinic managers'&&h.s==='rejected'),'and is kept as rejected, so it can be restored explicitly');keep('rejected-recalled',{who:site.icp.who,research:site.icp.research,intelligence:site.intelligence})
 assert.deepEqual(forwarded,['website','estimate','admit','website','estimate','admit','website'],'every request went from the page to the real handlers')
 assert.equal(state.jobs.length,3)
 console.log('PASS signed-in page -> real estimate -> real admission ledger -> unrelated play -> actual website recall; confirmation and rejection. No paid transport/runner.')
 await ctx.close()
}finally{await browser?.close();srv.stop();child.stdin.end();if(child.exitCode===null)await new Promise(r=>child.once('exit',r))}
