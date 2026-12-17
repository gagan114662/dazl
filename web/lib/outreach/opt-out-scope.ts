// Who an opt-out protects (Quest's decision, Dec 14): an unsubscribe blocks every dazl customer from emailing
// that address, not only the sender it came from. An unsubscribe is a suppressions row with reason
// 'unsubscribe' (the link, the List-Unsubscribe header, or a reply asking to stop). A workspace's own
// do-not-contact entries ('manual') and its bounces ('bounce') stay with that workspace.
//
// Every check that decides whether an address may be emailed uses these, so a new gate can't fall back to a
// per-workspace match by accident. The matched row's tenant is never returned, so one customer can't learn
// which other customer the person unsubscribed from.

// One address. Params: optedOutParams(tenantId, email). Returns the reason; the workspace's own row wins
// over another's, so its own label ('Email bounced', 'Do not contact') still shows.
export const OPTED_OUT_SQL =
  "SELECT reason FROM suppressions WHERE email = ? AND (tenant_id = ? OR reason = 'unsubscribe') ORDER BY CASE WHEN tenant_id = ? THEN 0 ELSE 1 END LIMIT 1"
export const optedOutParams = (tenantId: string, email: string): [string, string, string] => [email, tenantId, tenantId]

// Many addresses: put this in a WHERE clause before the email filter, with tenantId as its one param.
export const OPTED_OUT_SCOPE = "(tenant_id = ? OR reason = 'unsubscribe')"

// The same rule by phone number (contact depth): phone_suppressions, keyed by the number's digits (E.164 without the +).
// Params: optedOutParams(tenantId, digits).
export const PHONE_OPTED_OUT_SQL =
  "SELECT reason FROM phone_suppressions WHERE phone = ? AND (tenant_id = ? OR reason = 'unsubscribe') ORDER BY CASE WHEN tenant_id = ? THEN 0 ELSE 1 END LIMIT 1"
