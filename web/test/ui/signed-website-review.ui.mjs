// Run after an ordinary production build: node --experimental-strip-types test/ui/signed-website-review.ui.mjs
// Real signed Next endpoints, real SQLite, real estimates and queue/status, from a signed-in browser session.
// Only the public page's external transport and dummy Anthropic wire are replayed.
// GetFoolish/dazl-qa#6 removed the app's review editor and first-run screen, so the entry changed and nothing else: the
// requests those screens sent are issued by the signed-in page itself (window.fetch; the bodies are built by
// test/helpers/website-review-requests.mjs exactly as the editor built them). The same session then starts a search the
// two ways a customer can now: the request the home page's form sends (dazl-next/legacy_scan.py: offer, query, the three
// budget switches off, an Idempotency-Key), and the search box Leads shows where the home page site is not in front.
import '../helpers/net-fence.ts'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { createPasswordUser, createSession } from '../../lib/auth-db.ts'
import { sqliteDb } from '../../lib/db/client.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { saveKey } from '../../lib/llm/key-store.ts'
import { confirmEmail } from '../helpers/confirmed.ts'
import { pickUiPort } from '../helpers/ui-port.mjs'
import { add, answerWho, dismiss, estimateBody, pickOffer, restore, scanBody, send } from '../helpers/website-review-requests.mjs'

const dir=fileURLToPath(new URL('../../',import.meta.url))
const require=createRequire(join(dir,'package.json'))
assert.ok(existsSync(join(dir,'.next/BUILD_ID')),'Build the ordinary app before running this test')
const {chromium}=require(process.env.DAZL_TEST_PLAYWRIGHT_MODULE||'playwright')
const root=mkdtempSync(join(tmpdir(),'dazl-signed-website-review-')),file=join(root,'app.db')
const freshActor='first-run-website-fixture'
const alternateActor='alternate-website-review-fixture'
const boxActor='search-box-fixture'
const actor='website-review-fixture', business='Fixture Booking', offer='Fixture Booking'
const oldOffer='Former saved consulting offer'
const oldProfile={summary:'Unrelated historical buyers',who:['Prior owner'],industries:[],sizes:[],where:[],signals:[],exclude:[]}
const query='Find operators with dated hiring evidence; seller = Fixture Booking'
const site='https://seller.fixture.test/'
const OFFER_QUESTION='Which of your offers is this play for?'
const db=new Database(file),d=sqliteDb(db)
let app,browser
let logs=''
const websiteGets=[]
const web=createServer((req,res)=>{
  if(req.method!=='GET'||!['/single','/multiple'].includes(req.url)){res.writeHead(404).end();return}
  websiteGets.push(req.url)
  res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(
    '<html><head><title>Fixture seller</title></head><body><h1>Fixture seller</h1><p>We sell Fixture Booking.</p><p>We sell Fixture Analytics.</p><p>Fixture Booking helps service coordinators manage appointments.</p><p>Our products help teams organize intake and dispatch while keeping the members of their operations team up to date.</p></body></html>')
})
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
try {
  await new Promise((ok,no)=>{web.once('error',no);web.listen(0,'127.0.0.1',ok)})
  migrateAllSqlite(db)
  const account=async(id,email,name)=>{
    await createPasswordUser({id,email,name:id,business_name:name,password_hash:'unused',salt:'unused'},d)
    await confirmEmail(d,id)
    saveKey(db,id,'anthropic','sk-ant-api03-SYNTHETICFIXTUREONLY000000000000000',Buffer.alloc(32,55))
    return createSession(id,d)
  }
  const session=await account(actor,'reviewer@fixture.test',business)
  const alternateSession=await account(alternateActor,'alternate@fixture.test',business)
  const freshSession=await account(freshActor,'first-run@fixture.test','')
  const boxSession=await account(boxActor,'box@fixture.test','')
  for (const owner of [actor,alternateActor]) db.prepare('UPDATE users SET sells=?, buyer_profile=? WHERE id=?').run(oldOffer,JSON.stringify(oldProfile),owner)
  const initial=db.prepare('SELECT sells,buyer_profile FROM users WHERE id=?').get(actor)
  const port=pickUiPort(),base='http://127.0.0.1:'+port
  app=spawn(process.execPath,['--experimental-strip-types','--import',join(dir,'test/helpers/signed-website-review-wire.mjs'),
    require.resolve('next/dist/bin/next'),'start','-H','127.0.0.1','-p',String(port)],{
      cwd:dir,env:{PATH:process.env.PATH,HOME:root,DB_PATH:file,DAZL_FIXTURE_SITE_PORT:String(web.address().port),
        DAZL_ANTHROPIC_MODEL:'claude-sonnet-4-5',SCAN_MAX_CONCURRENT:'0',SITECRAWL_ENABLED:'0',NEWS_SEARCH_ENABLED:'0',NEXT_TELEMETRY_DISABLED:'1'},
      stdio:['ignore','pipe','pipe']})
  for(const side of [app.stdout,app.stderr])side.on('data',c=>{logs=(logs+c).slice(-4000)})
  let online=false
  for(let i=0;i<120&&!online&&app.exitCode===null;i++){try{online=(await fetch(base+'/sign-in')).ok}catch{} if(!online)await sleep(100)}
  assert.ok(online,'built Next app did not start')
  assert.equal((await fetch(base+'/api/settings/profile')).status,401)
  browser=await chromium.launch(process.env.DAZL_TEST_CHROMIUM?{executablePath:process.env.DAZL_TEST_CHROMIUM}:{})
  let ctx,page
  const posts=[]
  const shots=process.env.SHOTS
  const capture=async name=>{if(shots){mkdirSync(shots,{recursive:true});await page.screenshot({path:join(shots,name+'.png'),fullPage:true})}}
  // A signed-in browser page on Leads: every request below is made by this page.
  async function openLeads(sessionToken){
    ctx=await browser.newContext({serviceWorkers:'block'})
    await ctx.route(u=>u.origin!==base,r=>r.abort()) // only egress blocked; no app response interception
    await ctx.addCookies([{name:'dazl_session',value:sessionToken,url:base}])
    page=await ctx.newPage()
    page.on('request',r=>{if(r.method()==='POST'&&r.url().startsWith(base+'/api/scan'))posts.push(new URL(r.url()).pathname)})
    await page.goto(base+'/app/leads')
    assert.equal(new URL(page.url()).pathname,'/app/leads')
  }
  // The website read: the real route's draft and its receipt.
  async function build(path){
    const r=await send(page,'/api/scan/icp-from-url',{url:site+path})
    assert.equal(r.status,200,JSON.stringify(r.body))
    assert.equal(r.body.source,site+path)
    assert.equal(typeof r.body.website_draft_receipt,'string')
    assert.ok(Array.isArray(r.body.icp?.who)&&r.body.icp.research)
    return r.body
  }
  const hypOf=(icp,text)=>icp.research.hyps.find(h=>h.t===text)

  await openLeads(alternateSession)
  let read=await build('multiple')
  const sourced=hypOf(read.icp,'service coordinators')
  assert.equal(sourced?.q,'Fixture Booking helps service coordinators manage appointments.')
  assert.equal(sourced?.u,site+'multiple')
  assert.equal(read.icp.research.q,OFFER_QUESTION)
  let draft=pickOffer(add(read.icp,'service coordinators'),'Fixture Analytics')
  assert.equal(hypOf(draft,'service coordinators').u,site+'multiple')
  // Merely reading or reviewing does not price or queue a play.
  assert.deepEqual(posts,['/api/scan/icp-from-url'])
  assert.equal(db.prepare('SELECT count(*) FROM scan_jobs WHERE user_id=?').pluck().get(alternateActor),0)
  const altSent=estimateBody({query:'Find operators with dated hiring evidence',offer:'Fixture Analytics',icp:draft,receipt:read.website_draft_receipt})
  assert.equal(altSent.icp.research.ans.q,OFFER_QUESTION)
  assert.equal(altSent.icp.research.offers.find(row=>row.i===altSent.icp.research.ans.o).n,'Fixture Analytics')
  const alt=await send(page,'/api/scan/estimate',altSent)
  assert.equal(alt.status,200,JSON.stringify(alt.body))
  assert.equal(db.prepare('SELECT count(*) FROM scan_jobs WHERE user_id=?').pluck().get(alternateActor),0,'an estimate queues nothing')
  const alternateRequest=scanBody({query:altSent.query,offer:'Fixture Analytics',icp:draft,ack:alt.body.estimate.ack,approval:alt.body.website_approval_receipt})
  const alternateRun=await send(page,'/api/scan',alternateRequest)
  assert.equal(alternateRun.status,202,JSON.stringify(alternateRun.body))
  const alternateJob=alternateRun.body.job_id
  assert.match(alternateJob,/^[a-f0-9]{24}$/)
  const alternateStatus=await ctx.request.get(base+'/api/scan/status?readonly=1&job_id='+alternateJob)
  assert.equal(alternateStatus.status(),200)
  const alternateProof=await alternateStatus.json()
  assert.equal(alternateProof.website_profile_review,'confirmed')
  assert.deepEqual(alternateProof.icp.research.ans,altSent.icp.research.ans)
  assert.ok(alternateProof.icp.who.includes('service coordinators'))
  const selectedEvidence=alternateProof.icp.research.hyps.find(h=>h.t==='service coordinators')
  assert.equal(selectedEvidence?.s,'reviewed')
  assert.equal(selectedEvidence?.q,'Fixture Booking helps service coordinators manage appointments.')
  assert.equal(selectedEvidence?.u,site+'multiple')
  assert.equal(db.prepare('SELECT offer FROM scan_jobs WHERE id=? AND user_id=?').pluck().get(alternateJob,alternateActor),'Fixture Analytics')
  // 076a8e16: the offer sent with an admitted search becomes the business profile's "What you sell" line; the saved buyer
  // profile is never touched by a search.
  assert.deepEqual(db.prepare('SELECT sells,buyer_profile FROM users WHERE id=?').get(alternateActor),{...initial,sells:'Fixture Analytics'})
  // The search's own page, opened by the session that started it.
  await page.goto(base+'/app/leads?job_id='+alternateJob)
  await capture('website-offer-pick')
  await ctx.close()

  await openLeads(session)
  read=await build('single')
  assert.deepEqual(read.icp.research.offers.map(o=>o.n),[offer])
  assert.deepEqual(posts,['/api/scan/icp-from-url','/api/scan/estimate','/api/scan','/api/scan/icp-from-url'])
  // Add one, dismiss another, restore it, dismiss it again; then the typed answer to "Who buys this?".
  draft=add(read.icp,'operations managers')
  draft=dismiss(restore(dismiss(draft,'sales managers'),'sales managers'),'sales managers')
  draft=answerWho(draft,'dispatch leaders')
  const typedAnswer=draft.research.ans
  assert.equal(typedAnswer?.q,'Who buys this?')
  assert.equal(typedAnswer?.t,'dispatch leaders')
  assert.equal(draft.research.offers.find(row=>row.i===typedAnswer.o)?.n,offer)
  // An unreviewed website draft is never priced as a reviewed run, and a reviewed one is never queued without its price.
  const price=await send(page,'/api/scan/estimate',estimateBody({query,offer,icp:draft,receipt:read.website_draft_receipt}))
  assert.equal(price.status,200,JSON.stringify(price.body))
  assert.ok(price.body.website_approval_receipt)
  assert.equal(db.prepare('SELECT count(*) FROM scan_jobs WHERE user_id=?').pluck().get(actor),0)
  const request=scanBody({query,offer,icp:draft,ack:price.body.estimate.ack,approval:price.body.website_approval_receipt})
  const { estimate_ack: _ack, ...unpriced }=request; void _ack
  const refused=await send(page,'/api/scan',unpriced)
  assert.equal(refused.status,409,'the approved website run without its confirmed price is refused')
  assert.equal(refused.body.error,'estimate_changed')
  assert.equal((await send(page,'/api/scan',{...request,offer:'Fixture Analytics'})).status,409,'the approval is for exactly the offer that was priced')
  assert.equal(db.prepare('SELECT count(*) FROM scan_jobs WHERE user_id=?').pluck().get(actor),0)
  const run=await send(page,'/api/scan',request)
  assert.equal(run.status,202,JSON.stringify(run.body))
  const {job_id}=run.body
  assert.match(job_id,/^[a-f0-9]{24}$/)
  const proofResponse=await ctx.request.get(base+'/api/scan/status?readonly=1&job_id='+job_id)
  assert.equal(proofResponse.status(),200)
  const proof=await proofResponse.json()
  assert.equal(proof.website_profile_review,'confirmed')
  assert.deepEqual(proof.icp.who,['operations managers','dispatch leaders'])
  assert.deepEqual(proof.icp.research.ans,typedAnswer)
  assert.ok(proof.icp.research.hyps.some(h=>h.t==='sales managers'&&h.s==='rejected'))
  assert.equal(db.prepare('SELECT offer FROM scan_jobs WHERE id=?').pluck().get(job_id),offer)
  assert.equal(db.prepare('SELECT count(*) FROM scan_spend_calls').pluck().get(),0,'worker never dispatches a scan')
  assert.deepEqual(db.prepare('SELECT sells,buyer_profile FROM users WHERE id=?').get(actor),{...initial,sells:offer},'076a8e16: the admitted offer is the profile line; the buyer profile is unchanged')
  await page.goto(base+'/app/leads?job_id='+job_id)
  await capture('website-reviewed-estimate')
  await ctx.close()

  // A separate new account. Its website read offers both of the site's offers and queues nothing (the half of the old
  // first-run check that is a route's behaviour; the screen that showed it is gone).
  await openLeads(freshSession)
  read=await build('multiple')
  assert.equal(read.icp.research.q,OFFER_QUESTION)
  assert.deepEqual(read.icp.research.offers.map(o=>o.n).sort(),['Fixture Analytics','Fixture Booking'])
  assert.equal(db.prepare('SELECT count(*) FROM scan_jobs WHERE user_id=?').pluck().get(freshActor),0)
  assert.deepEqual(websiteGets,['/multiple','/single','/multiple'])
  assert.equal(readFileSync(join(root,'provider-transport.log'),'utf8'),'multiple\nsingle\nmultiple\n')

  // The home page form's own request, from this signed-in session: admitted once, and a repeat with the same key is
  // answered with the first job instead of a second one. Then the two reads the home page makes for it.
  const bridge={offer:'Fixture Booking',query:'Dental practices in Leeds opening a second location',budget:{paid_fallback:false,credit_enrichment:false,judge:false}}
  const key='home-form-'+'a1b2c3d4e5f6'
  const started=await send(page,'/api/scan',bridge,{'Idempotency-Key':key})
  assert.equal(started.status,202,JSON.stringify(started.body))
  assert.match(started.body.job_id,/^[a-f0-9]{24}$/)
  const again=await send(page,'/api/scan',bridge,{'Idempotency-Key':key})
  assert.equal(again.status,200,JSON.stringify(again.body))
  assert.equal(again.body.repeat,true)
  assert.equal(again.body.job_id,started.body.job_id)
  assert.equal((await send(page,'/api/scan',{...bridge,query:'Accounting firms in Bristol hiring payroll staff'},{'Idempotency-Key':key})).status,409,'the same key for a different search starts nothing')
  assert.deepEqual(db.prepare('SELECT id,offer,query FROM scan_jobs WHERE user_id=?').all(freshActor),[{id:started.body.job_id,offer:bridge.offer,query:bridge.query}])
  const bridgeStatus=await send(page,'/api/scan/status?job_id='+started.body.job_id,undefined,{},'GET')
  assert.equal(bridgeStatus.status,200,JSON.stringify(bridgeStatus.body))
  assert.equal(bridgeStatus.body.query,bridge.query)
  const bridgeLeads=await send(page,'/api/leads?job_id='+started.body.job_id,undefined,{},'GET')
  assert.equal(bridgeLeads.status,200,JSON.stringify(bridgeLeads.body))
  assert.deepEqual(bridgeLeads.body.leads,[])
  assert.equal((await send(page,'/api/scan/status?job_id='+job_id,undefined,{},'GET')).status,404,"another workspace's search is not readable")
  await ctx.close()

  // Where the home page site is not in front of the app (this server: HOME_SEARCH_FORM unset), Leads carries the search
  // box. A person types into it and the real admission answers; the browser lands on the search's own page.
  await openLeads(boxSession)
  const box=page.getByTestId('app-search-start')
  await box.waitFor()
  assert.equal(await page.getByTestId('new-search').count(),0,'no link to a home page form that is not there')
  // Why the box needs a saved offer: a sentence alone is refused for an account with no saved offer, and queues nothing.
  const bare=await send(page,'/api/scan',{query:'Dental practices in Leeds opening a second location'})
  assert.equal(bare.status,409,JSON.stringify(bare.body))
  assert.equal(bare.body.error,'offer_conflict')
  assert.equal(db.prepare('SELECT count(*) FROM scan_jobs WHERE user_id=?').pluck().get(boxActor),0)
  // Since 94bc2f43 the box no longer asks what you sell: it sends the saved line. With none saved it says so, links to the
  // setup, and cannot start; Leads stays Leads (only Home sends to the setup).
  await box.getByTestId('needs-offer').waitFor()
  assert.equal(await box.getByRole('button',{name:'Start search',exact:true}).isDisabled(),true,'no search without a saved offer')
  assert.equal(new URL(page.url()).pathname,'/app/leads')
  // The person saves what they sell (the request Settings' "What you sell" panel sends), then comes back to Leads.
  assert.equal((await send(page,'/api/settings/profile',{sells:'Fixture Booking',skip_kinds:''})).status,200)
  await page.goto(base+'/app/leads')
  await page.waitForFunction(()=>!document.querySelector('[data-testid="app-search-start"] button')?.disabled,null,{timeout:10000})
  await box.locator('#app-search-query').fill('Dental practices in Leeds opening a second location')
  const boxed=page.waitForResponse(r=>r.url()===base+'/api/scan'&&r.request().method()==='POST')
  await box.getByRole('button',{name:'Start search',exact:true}).click()
  const boxRun=await boxed
  assert.equal(boxRun.status(),202) // its body is gone once the page leaves for the search's own page, so the job is read from there
  assert.deepEqual(boxRun.request().postDataJSON(),{offer:'Fixture Booking',query:'Dental practices in Leeds opening a second location'})
  await page.waitForURL(u=>new URL(u).pathname==='/app/leads'&&/^[a-f0-9]{24}$/.test(new URL(u).searchParams.get('job_id')??''))
  const boxJob=new URL(page.url()).searchParams.get('job_id')
  assert.deepEqual(db.prepare('SELECT id,offer FROM scan_jobs WHERE user_id=?').all(boxActor),[{id:boxJob,offer:'Fixture Booking'}])
  await capture('search-box-started')
  assert.equal(db.prepare('SELECT count(*) FROM scan_spend_calls').pluck().get(),0,'worker never dispatches a scan')
  console.log('Signed session: website read -> two-offer and typed reviews -> real estimate -> confirmed queue receipt; the home page form\'s request admitted once per key; the Leads search box admitted. No provider egress or worker dispatch.')
} catch(error){console.error(logs);throw error}
finally{
  await browser?.close()
  if(app?.exitCode===null){const wait=new Promise(r=>app.once('exit',r));app.kill('SIGTERM');await Promise.race([wait,sleep(4000)]);if(app.exitCode===null)app.kill('SIGKILL')}
  await new Promise(r=>web.close(r))
  db.close();rmSync(root,{force:true,recursive:true})
}
