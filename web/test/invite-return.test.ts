import test from 'node:test'
import assert from 'node:assert/strict'
import {keepInvite,afterSignIn,keepClaim,claimIntent,googleStartHref,clearClaim,keepFromHome,fromHome} from '../lib/invite-return.ts'
test('invitation continuation is tab-local, fragment-only, single use and rejects non-token destinations',()=>{
 const store=new Map<string,string>();let replaced='';const old={window:globalThis.window,history:globalThis.history,sessionStorage:globalThis.sessionStorage}
 Object.assign(globalThis,{window:{location:{hash:'#t='+'a'.repeat(64),pathname:'/sign-in',search:''}},history:{replaceState:(_a:unknown,_b:string,p:string)=>{replaced=p}},sessionStorage:{getItem:(k:string)=>store.get(k)??null,setItem:(k:string,v:string)=>store.set(k,v),removeItem:(k:string)=>store.delete(k)}})
 try{keepInvite();assert.equal(replaced,'/sign-in');assert.equal(afterSignIn(),'/app/join#t='+'a'.repeat(64));assert.equal(afterSignIn(),'/app');store.set('dazl_invite','https://external.test');assert.equal(afterSignIn(),'/app')}finally{Object.assign(globalThis,old)}
})

test('a failed sign-in preserves claim intent; routing never consumes it (#416)',()=>{
 const store=new Map<string,string>();const old={window:globalThis.window,history:globalThis.history,sessionStorage:globalThis.sessionStorage}
 Object.assign(globalThis,{window:{location:{hash:'',pathname:'/sign-in',search:''}},history:{replaceState:()=>{}},sessionStorage:{getItem:(k:string)=>store.get(k)??null,setItem:(k:string,v:string)=>store.set(k,v),removeItem:(k:string)=>store.delete(k)}})
 try{
  keepClaim('a'.repeat(32)+'.'+'b'.repeat(32),'Clinic Co')
  // a failed attempt never calls afterSignIn: the intent is still whole for the retry
  assert.deepEqual(claimIntent(),{token:'a'.repeat(32)+'.'+'b'.repeat(32),business:'Clinic Co'})
  assert.equal(afterSignIn(),'/preview/claim','success routes to the claim')
  assert.ok(claimIntent()!==null,'routing did not consume the claim - only the claim page clears it')
  keepClaim('not-a-token','X'); // malformed intent is never kept
  assert.equal(claimIntent()===null || claimIntent()!.business==='Clinic Co',true)
 }finally{Object.assign(globalThis,old)}
})

test('every auth path keeps the claim: Google from sign-in/sign-up goes through the preview start, a resume enum routes to the claim (#416)',()=>{
 const store=new Map<string,string>();const old={window:globalThis.window,history:globalThis.history,sessionStorage:globalThis.sessionStorage}
 Object.assign(globalThis,{window:{location:{hash:'',pathname:'/sign-up',search:''}},history:{replaceState:()=>{}},sessionStorage:{getItem:(k:string)=>store.get(k)??null,setItem:(k:string,v:string)=>store.set(k,v),removeItem:(k:string)=>store.delete(k)}})
 try{
  assert.equal(googleStartHref(),'/api/auth/google','no claim: the plain Google start')
  const tok='c'.repeat(32)+'.'+'d'.repeat(32)
  keepClaim(tok,'Clinic Soft')
  assert.equal(googleStartHref(),'/api/preview/'+tok+'/google','a tab carrying a claim starts Google through the validating preview route')
  assert.equal(afterSignIn(),'/preview/claim','password sign-up/sign-in lands on the claim')
  clearClaim()
  assert.equal(afterSignIn('preview'),'/preview/claim','the Google-path cookie intent (resume enum) is honoured after a password sign-in')
  for(const v of ['https://evil.test','/app/settings','//evil.test',undefined,null,1]) assert.equal(afterSignIn(v),'/app','anything but the enum is the generic landing, never a redirect target')
 }finally{Object.assign(globalThis,old)}
})

// GetFoolish/dazl-qa#6: the landing is the sign-in answer's `redirect`, honoured only when it is one of the two fixed
// landings; a visitor the home page sent over (?from=home) is remembered for this tab and for one sign-in.
// 1b84be2f: signed-in customers search inside the app, so the second landing is the app's own form (/app#new-search); the
// home page's /#app is no longer a landing and is answered with the app like any other address.
test('the landing after sign-in is the server\'s answer when it is /app or /app#new-search and nothing else; from=home is kept for one sign-in',()=>{
 const store=new Map<string,string>();const old={window:globalThis.window,history:globalThis.history,sessionStorage:globalThis.sessionStorage}
 const win={location:{hash:'',pathname:'/sign-in',search:''}}
 Object.assign(globalThis,{window:win,history:{replaceState:()=>{}},sessionStorage:{getItem:(k:string)=>store.get(k)??null,setItem:(k:string,v:string)=>store.set(k,v),removeItem:(k:string)=>store.delete(k)}})
 try{
  assert.equal(afterSignIn(undefined,'/app#new-search'),'/app#new-search','the search form, when the server says so')
  assert.equal(afterSignIn(undefined,'/app'),'/app')
  for(const v of ['https://evil.test','//evil.test','/#app','/#app/../x','/app#new-search/../x','/app/settings','/#APP','/',undefined,null,1,{}]) assert.equal(afterSignIn(undefined,v),'/app','never a free address')
  assert.equal(afterSignIn('preview','/app#new-search'),'/preview/claim','a carried preview claim still wins')
  store.set('dazl_invite','a'.repeat(64));assert.equal(afterSignIn(undefined,'/app#new-search'),'/app/join#t='+'a'.repeat(64),'an invitation still wins')
  // not sent by the home page: nothing kept, the plain Google start
  keepFromHome();assert.equal(fromHome(),false);assert.equal(googleStartHref(),'/api/auth/google')
  for(const q of ['?from=away','?from=https%3A%2F%2Fevil.test','?from=HOME']){win.location.search=q;keepFromHome();assert.equal(fromHome(),false,q)}
  win.location.search='?from=home';keepFromHome()
  assert.equal(fromHome(),true);assert.equal(store.get('dazl_from'),'home','only the fixed word is kept')
  assert.equal(googleStartHref(),'/api/auth/google?from=home','Google carries the marker to the start route')
  keepClaim('c'.repeat(32)+'.'+'d'.repeat(32),'Clinic Soft');assert.equal(googleStartHref(),'/api/preview/'+'c'.repeat(32)+'.'+'d'.repeat(32)+'/google','a preview claim still starts through its own route');clearClaim()
  assert.equal(afterSignIn(undefined,'/app#new-search'),'/app#new-search');assert.equal(fromHome(),false,'used once: the next sign-in in this tab is not marked')
 }finally{Object.assign(globalThis,old)}
})
