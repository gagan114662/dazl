import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..')
const require=createRequire(process.env.DAZL_UI_TOOLS+'/package.json')
const {build}=require('esbuild'),{chromium}=require('playwright-core')
const compiled=await build({stdin:{contents:`import React from 'react';import{createRoot}from'react-dom/client';import RetrySearch from '@/app/app/leads/retry-search';createRoot(document.getElementById('root')).render(<RetrySearch jobId={'a'.repeat(24)}/>);`,resolveDir:root,loader:'tsx'},bundle:true,write:false,format:'iife',platform:'browser',jsx:'automatic',alias:{'@':root},define:{'process.env.NODE_ENV':'"development"'},logLevel:'error'})
const browser=await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE,args:['--no-sandbox']})
const pending=[],posts=[],errors=[]
try {
 const page=await browser.newPage();page.on('pageerror',e=>errors.push(e.message))
 await page.route('**/*',async route=>{
  const req=route.request(),u=new URL(req.url())
  if(u.pathname==='/bundle.js')return route.fulfill({contentType:'text/javascript',body:compiled.outputFiles[0].text})
  if(u.pathname==='/api/scan/retry'){
   posts.push({body:req.postDataJSON(),key:req.headers()['idempotency-key']})
   if(posts.length===1){await new Promise(r=>pending.push(r));return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Temporarily unavailable'})})}
   return route.fulfill({contentType:'application/json',body:JSON.stringify({job_id:'b'.repeat(24)})})
  }
  if(req.resourceType()==='document')return route.fulfill({contentType:'text/html',body:'<div id="root"></div><script src="/bundle.js"></script>'})
  throw Error('Unexpected request '+u.pathname)
 })
 await page.goto('https://dazl.fixture.test/app/leads')
 const button=page.getByRole('button',{name:'Try again',exact:true});await button.waitFor()
 await button.evaluate(b=>{b.click();b.click()});await page.waitForTimeout(150)
 assert.equal(posts.length,1,'same-tick clicks must not duplicate a paid admission')
 assert.deepEqual(posts[0].body,{job_id:'a'.repeat(24)})
 pending.splice(0).forEach(f=>f());await page.getByRole('alert').waitFor()
 await button.click();await page.waitForURL('**/app/leads?job_id='+'b'.repeat(24))
 assert.equal(posts.length,2);assert.equal(posts[0].key,posts[1].key,'network/refusal retry retains the operation key')
 assert.deepEqual(errors,[])
 console.log('PASS real Chromium: one admission per click burst; original job referenced; same key on retry; successful result navigation. Mock API only.')
} finally {pending.splice(0).forEach(f=>f());await browser.close()}
