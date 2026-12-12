import {fitCheckAccess} from '@/lib/llm/subscription-provider'
import {NextRequest,NextResponse} from 'next/server'
import {getScanDb,requireUser} from '@/lib/scan/service'
import {readSellerLine} from '@/lib/auth-db'
import {getDb} from '@/lib/db/client'
import {rateLimit} from '@/lib/rate-limit'
import {qualifyPreview} from '@/lib/scan/qualify-preview'
import {storedQualifications} from '@/lib/scan/qualify-run'
import {fetchPageDetailed} from '@/lib/scan/fetch-page'
import {providers} from '@/lib/llm/provider'
import {pickVendor} from '@/lib/scan/runner'

// Read-only. Fetches public pages only. Never calls a model and has no paid path.
export async function GET(req:NextRequest){
 const user=await requireUser()
 if(!user)return NextResponse.json({error:'Not signed in'},{status:401})
 const id=req.nextUrl.searchParams.get('lead_id')??''
 if(!/^[0-9a-f]{24}$/.test(id))return NextResponse.json({error:'Bad request'},{status:400})
 if(!(await rateLimit(`qualify-preview:${user.tenantId}`,20,60*60*1000)).ok)return NextResponse.json({error:'Too many previews. Try again later.'},{status:429})
 // The model shown (and approved) is the one that would answer: the subscription link's when configured.
 const access=fitCheckAccess(()=>{const v=pickVendor(getScanDb(),user.tenantId);return {vendor:v,provider:v?providers[v]:null,apiKey:null}})
 const p=await qualifyPreview(getScanDb(),user.tenantId,id,await readSellerLine(await getDb(),user.tenantId),fetchPageDetailed,access.vendor,access.provider?.configuredModel?.()??null)
 if(!p)return NextResponse.json({error:'Not found'},{status:404})
 const {input,...pub}=p;void input
 return NextResponse.json({...pub,model_call:false,enabled:process.env.DAZL_QUALIFY_ENABLED==='1',stored:storedQualifications(getScanDb(),user.tenantId,id)})
}
