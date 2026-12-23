import { autopilotAvailable } from '@/lib/outreach/autopilot'
import { NextRequest, NextResponse } from 'next/server'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { readBusinessName } from '@/lib/auth-db'
import { getDb } from '@/lib/db/client'
import { createDraft, listMessages, OutreachError } from '@/lib/outreach/service'
import { withCopyOut } from '@/lib/outreach/copy-out'
import { ACCOUNT_COOLDOWN_WORDS, RECIPIENT_COOLDOWN_WORDS } from '@/lib/outreach/recipient-cooldown'
import { draftFailure } from '@/lib/outreach/draft-error'
import { captureError } from '@/lib/ops/errors'
import { requestIdOf } from '@/lib/ops/request-log'
import { sameOriginJson } from '@/lib/same-origin'
import { rateLimit } from '@/lib/rate-limit'
import { denied } from '@/lib/workspace-access'

const MSG: Record<string, [number, string]> = {
  domain_unconfirmed: [409, 'Check that this website is the right company on Leads ("This website is the right company") before drafting. That check is not need, consent or a send approval.'],
  seller_context_required: [422, 'Add your name or company name in Business before creating a draft.'],
  offer_unreadable: [503, 'What this play sells could not be read just now, so nothing was drafted. Try again in a moment.'],
  offer_conflict: [409, 'This play\'s request names a different offer than the one it was created with. Choose what this play sells on its campaign page (or Home) before drafting.'],
  seller_offer_required: [422, 'Add a short description of what you offer (Memory or onboarding) before creating a draft. dazl will not invent one.'],
  sales_hiring_check_failed: [409, 'The required sales-hiring check failed for this lead, so it cannot be drafted or sent. Confirming the lead or its website does not clear it; run the scan again.'],
  lead_currentness_unconfirmed: [409, 'This is quote-backed research with unknown event timing. Review the source on Leads before using it for drafting; that is not a freshness or consent verdict.'],
  not_found: [404, 'Lead not found'],
  public_sector_non_buyer: [422, 'This is a public-sector organization, which is not a buyer for what you sell, so it cannot be drafted.'],
  lead_quarantined: [409, 'You rejected this lead. Restore it on Leads before creating a draft.'],
  lead_not_verified: [422, 'Only leads verified by dazl can be emailed'],
  no_email_contact: [422, 'This lead has no email address dazl can draft to: none is published, or only a shared inbox such as info@ or sales@.'],
  not_sales_contact: [422, 'The only published address is a recruitment, press, support, privacy or other restricted-purpose inbox - not a sales contact'],
  undeliverable: [422, 'This address cannot receive mail: its domain is invalid or a recorded mailbox check failed. Find another published contact.'],
  undeliverable_address: [422, 'This mailbox is reserved for automated or undeliverable messages. Find another published contact.'],
  test_tenant_recipient: [422, 'This test workspace can only contact its approved test inbox.'],
  personal_email: [422, 'This is a personal email address (Gmail, Yahoo, etc.), so dazl will not email it'],
  fixture_recipient: [422, 'This is a test-only fixture contact (an .invalid address), so dazl will never email it'],
  lead_ungraded: [422, 'This lead could not be ICP-graded (scoring failed), so it cannot be emailed. Re-run the scan to grade it.'],
  lead_excluded: [422, 'This company is on your reviewed exclusions, so it cannot be emailed.'],
  lead_existing_customer: [422, 'This company is on the customer list you gave dazl, so it is not emailed.'],
  suppressed: [409, 'This address unsubscribed or is on your suppression list'],
  recipient_cooldown: [409, RECIPIENT_COOLDOWN_WORDS],
  account_cooldown: [409, ACCOUNT_COOLDOWN_WORDS],
  already_drafted: [409, 'A draft for this lead already exists'],
}

// #1711: ?message_id, ?lead_id and ?job_id name what a link points at. The list stays the newest 200; an older email
// that the link names is added to it (lib/outreach/service.ts listMessages), always within the signed-in workspace.
const linked = (req: NextRequest | undefined, key: string) => {
  const v = req?.nextUrl.searchParams.get(key)
  return v && /^[a-f0-9]{24}$/.test(v) ? v : undefined
}

export async function GET(req?: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const db = getScanDb()
  // #1711 (Qodo review): the messages list is capped at the newest 200, so a waiting count filtered from it
  // misses older drafts. The count is its own aggregate, independent of the list limit.
  const waiting = db.prepare("SELECT COUNT(*) AS n FROM outreach_messages WHERE tenant_id = ? AND status IN ('draft', 'approved')").get(user.tenantId) as { n: number }
  // autopilot_available: false during the beta (lib/outreach/autopilot.ts autopilotAvailable); the page then offers no autopilot.
  // mailbox_ready and each message's copy_out / manual_followup: what the page offers when no mailbox can send (Refs #2198).
  const { mailbox_ready, messages } = await withCopyOut(db, user.tenantId, listMessages(db, user.tenantId, {}, { messageId: linked(req, 'message_id'), leadId: linked(req, 'lead_id'), jobId: linked(req, 'job_id') }))
  return NextResponse.json({ messages, waiting_count: waiting.n, autopilot_available: autopilotAvailable(), mailbox_ready })
}

export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'operate'); if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  if (!(await rateLimit(`draft:${user.tenantId}`, 60, 60 * 60 * 1000)).ok) return NextResponse.json({ error: 'Too many requests' }, { status: 429 })
  const body = await req.json().catch(() => null)
  if (typeof body?.lead_id !== 'string' || !/^[a-f0-9]{24}$/.test(body.lead_id)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  try {
    const db = await getDb()
    let businessName = (await readBusinessName(db, user.tenantId)).trim()
    if (!businessName) {
      businessName = user.business_name.trim()
      // A personal workspace can introduce the solo seller by name. A team
      // member's account name cannot stand in for the workspace's identity.
      if (!businessName && user.actorId === user.tenantId) {
        businessName = (await db.get<{ name: string | null }>('SELECT name FROM users WHERE id = ?', [user.actorId]))?.name ?? ''
      }
    }
    // likely: the person pressed "Draft to likely email" on the lead. Only that button sends it; Approve never does.
    const id = createDraft(getScanDb(), user.tenantId, body.lead_id, businessName, { manual: true, likely: body.likely === true })
    // Drafts are template-only here: an LLM rewrite bills the tenant's provider key,
    // so it happens only via an explicit click on POST /api/outreach/polish.
    return NextResponse.json({ id }, { status: 201 })
  } catch (e) {
    if (e instanceof OutreachError) { const [s, m] = MSG[e.code] ?? [400, 'Could not create the draft']; return NextResponse.json({ error: m, code: e.code, ...(e.code === 'seller_context_required' ? { fix_href: '/app/business' } : {}) }, { status: s }) }
    // Not a known business refusal (for example SQLITE_BUSY under a second writer). Fixed body, so the client always gets JSON.
    const f = draftFailure(e)
    captureError(e, { source: 'route', where: '/api/outreach', method: 'POST', tenantId: user.tenantId, requestId: requestIdOf(req) })
    return NextResponse.json(f.body, { status: f.status })
  }
}
