import fs from 'node:fs'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
const {chromium}=require(process.env.DAZL_UI_PLAYWRIGHT)
const root=process.env.DAZL_PROGRESS_PROOF_ROOT
assert.ok(root,'DAZL_PROGRESS_PROOF_ROOT must name an authorized proof directory')
const job='eeeeeeeeeeeeeeeeeeeeeeee',company='Incremental UI fixture company'
const saved=JSON.parse(fs.readFileSync(root+'/progress-ui-template.json','utf8'))
const original=saved.leads[0]
const lead={...original,id:'dddddddddddddddddddddddd',scan_job_id:job,company,name:'Preview Buyer',company_domain:'buyer.example',source_kind:'discover',source_url:'https://buyer.example/about',why:'Forty office employees receive catered breakfast every week.',signal:'Forty office employees receive catered breakfast every week.',fit:4,review_reason:null,seen_before:0,discover_state:'ready_email',ready_tier:'READY',enrichments:[{connector:'discover',kind:'person',value:'Preview Buyer, Office Manager',source_url:'https://buyer.example/team'},{connector:'discover',kind:'email',value:'preview.buyer@buyer.example',label:'email verified on source page',source_url:'https://buyer.example/team'}]}
const browser=await chromium.launch({executablePath:'/opt/google/chrome/chrome',headless:true,args:['--no-sandbox']})
const context=await browser.newContext({viewport:{width:1280,height:1000}})
await context.addCookies(JSON.parse(fs.readFileSync(root+'/candidate-cookies.json','utf8')))
let reads=0,blockedWrites=0
await context.route('**/*',async route=>{
 const req=route.request(),u=new URL(req.url())
 if(req.method()!=='GET'){blockedWrites++;return route.abort()}
 if(u.hostname!=='dazl.ai')return route.abort()
 if(u.pathname==='/api/scan/status')return route.fulfill({json:{job_id:job,status:'running',attempts:1,max_attempts:3,query:'UI progress test',created_at:Math.floor(Date.now()/1000),lead_count:reads>1?1:0,run_report:[]}})
 if(u.pathname==='/api/leads'&&u.searchParams.get('job_id')===job){reads++;return route.fulfill({json:{...saved,job_id:job,status:'running',company_first:false,held:[],leads:reads===1?[]:[lead]}})}
 if(process.env.CANDIDATE_RELAY){
  const response=await route.fetch({url:process.env.CANDIDATE_RELAY+u.pathname+u.search,headers:{...req.headers(),host:'dazl.ai','x-forwarded-proto':'https'}})
  return route.fulfill({response})
 }
 return route.continue()
})
try{
 const page=await context.newPage();await page.goto('https://dazl.ai/app/leads?job_id='+job,{waitUntil:'domcontentloaded'})
 await page.getByText(company,{exact:false}).first().waitFor({state:'visible',timeout:16000})
 assert.ok(reads>=2,'the running search must refresh its saved results')
 await page.screenshot({path:root+'/progress-ui-'+(process.env.PROOF_LABEL||'baseline')+'.png',fullPage:true})
 console.log(JSON.stringify({fixture:'synthetic UI only; no database writes or real search',pass:true,reads,blockedWrites,label:process.env.PROOF_LABEL||'baseline'}))
}finally{await context.unrouteAll({behavior:'ignoreErrors'});await browser.close()}
