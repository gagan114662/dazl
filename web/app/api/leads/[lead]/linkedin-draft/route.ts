import { NextRequest, NextResponse } from 'next/server'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { readBusinessName } from '@/lib/auth-db'
import { getDb } from '@/lib/db/client'
import { linkedinDraft, OutreachError } from '@/lib/outreach/service'
import { linkedinDraftsOn } from '@/lib/outreach/linkedin-draft'
import { captureError } from '@/lib/ops/errors'
import { denied } from '@/lib/workspace-access'
import { requestIdOf } from '@/lib/ops/request-log'

// #2591 row 6: the connection note and message for a lead the customer reaches on LinkedIn (lib/outreach/linkedin-draft.ts).
// Read only, and off unless DAZL_LINKEDIN_DRAFTS=1, when it answers not found as if it did not exist.
const MSG: Record<string, [number, string]> = {
  not_found: [404, 'Lead not found'],
  no_linkedin_profile: [409, 'No LinkedIn profile is known for a person named at this company, so there is nothing to draft for LinkedIn.'],
  lead_quarantined: [409, 'You rejected this lead. Restore it on Leads before drafting.'],
  lead_excluded: [409, 'This company is on your reviewed exclusions, so it is not drafted.'],
  lead_existing_customer: [409, 'This company is on the customer list you gave dazl, so it is not drafted.'],
  fixture_recipient: [409, 'This is a test-only fixture lead, so it is not drafted.'],
  suppressed: [409, 'This person unsubscribed or is on your do-not-contact list, so dazl does not draft a LinkedIn message to them.'],
  sales_hiring_check_failed: [409, 'The required sales-hiring check failed for this lead, so it is not drafted.'],
  lead_not_verified: [409, 'dazl has not confirmed this lead\'s proof page yet. Check the source under Needs your review first.'],
  lead_currentness_unconfirmed: [409, 'The date of this lead\'s reason is not confirmed, so it is not drafted. Review the source on Leads first.'],
  lead_ungraded: [409, 'This lead could not be graded against your search, so it is not drafted. Run the search again to grade it.'],
  public_sector_non_buyer: [409, 'This is a public-sector organization, which is not a buyer for what you sell, so it is not drafted.'],
  seller_context_required: [422, 'Add your company name in Business before drafting.'],
  seller_offer_required: [422, 'Add a short description of what you offer (Memory or onboarding) before drafting. dazl will not invent one.'],
  offer_conflict: [409, 'This play\'s request names a different offer than the one it was created with. Choose what this play sells on its campaign page first.'],
  offer_unreadable: [503, 'What this play sells could not be read just now, so nothing was drafted. Try again in a moment.'],
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ lead: string }> }) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  // Writing outreach words is an operator's job, as for an email draft (app/api/outreach/route.ts), though nothing is stored.
  const no = denied(user, 'operate'); if (no) return no
  if (!linkedinDraftsOn()) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const { lead } = await params
  if (!/^[a-f0-9]{24}$/.test(lead)) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  try {
    // Only a company name introduces the seller, as in the email draft (app/api/outreach/route.ts).
    const businessName = (await readBusinessName(await getDb(), user.tenantId)).trim() || user.business_name.trim()
    return NextResponse.json(linkedinDraft(getScanDb(), user.tenantId, lead, businessName))
  } catch (e) {
    if (e instanceof OutreachError) {
      const [status, error] = MSG[e.code] ?? [409, 'This lead cannot be drafted for LinkedIn right now.']
      return NextResponse.json({ error, code: e.code, ...(e.code === 'seller_context_required' ? { fix_href: '/app/business' } : {}) }, { status })
    }
    captureError(e, { source: 'route', where: '/api/leads/[lead]/linkedin-draft', method: 'GET', tenantId: user.tenantId, requestId: requestIdOf(req) })
    return NextResponse.json({ error: 'Could not write the LinkedIn draft just now. Try again in a moment.' }, { status: 500 })
  }
}
