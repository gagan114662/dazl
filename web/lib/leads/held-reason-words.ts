// Why a found company is held, in plain words, for the "Set aside by dazl's checks" list on Leads. The list used to print the
// stored code with its underscores turned into spaces ("no verified buying role person"). Every code a held row can carry
// (a lead's review reason, or the final-check reason GET /api/leads works out) has its own sentence here, and a code this
// table has never seen reads as one general sentence: a code is never shown as itself. Pure and browser-safe.
const WORDS: Record<string, string> = {
  // the person and the way to reach them
  no_verified_buying_role_person: 'No named person in a buying role could be confirmed',
  no_verified_email_or_linkedin: 'A person is named, but no email or LinkedIn profile could be confirmed for them',
  linkedin_only_no_verified_work_email: 'Their LinkedIn profile is confirmed, but no work email was found',
  own_name_email_role_unconfirmed: 'A contact was found, but their role is not confirmed',
  no_named_buyer_with_contact_route: 'No named buyer with a way to reach them yet',
  no_contact: 'No way to reach anyone there was found',
  // the company and its website
  company_domain_unconfirmed: "The company's website is not confirmed",
  domain_unconfirmed: "The company's website is not confirmed",
  no_company_domain: 'No company website was found',
  no_domain: 'No company website was found',
  no_company_site_established: 'No company website was found',
  competitor_excluded: 'Sells the same thing you do, so it is left out',
  public_sector_non_buyer: 'A public-sector body, not a buyer for this offer',
  buyer_not_confirmed: 'Could not confirm this company is a buyer',
  counterparty_signal: "The news is about someone else's customer, not this company",
  first_party_signal: 'Came from your own form, not a public source',
  self_description: 'The only evidence is text the company wrote about itself',
  condition_contradicted: 'The evidence appears to contradict something you asked for',
  location_unconfirmed: 'Where the company is could not be confirmed',
  location_mismatch: 'The company is in a different place than you asked for',
  // the date
  outside_requested_window: 'The event is older than the time window you asked for',
  outside_window: 'The event is older than the time window you asked for',
  outside_window_undated: 'No date could be read, so it may be outside your time window',
  event_date_unproven: 'The date of the event could not be confirmed',
  event_timing_unconfirmed: 'The date of the event could not be confirmed',
  timing_unproven: 'The date of the event could not be confirmed',
  timing_proof_not_recorded: 'The date of the event could not be confirmed',
  event_date_bad_date: 'The date on the source could not be read',
  event_date_stale: 'The event is too old to act on',
  event_date_future_date: 'The date on the source is in the future',
  no_date_window: 'No time window was set for this search',
  no_date: 'No date could be read on the source',
  // the proof page
  quote_unconfirmed: 'The quoted line could not be found on the source page',
  source_review_required: 'The source page needs a look before this can be used',
  research_unverified: 'The source page does not prove the date or the person',
  buyer_evidence_not_verified: 'The source names the company, but the proof did not pass the check',
  no_event_evidence: 'No event was found on the source page',
  no_readable_source: 'No readable public source was found',
  login_required: 'The source page needs a sign-in, so it could not be read',
  blocked_by_site: 'The source site refused to be read',
  needs_javascript: 'The source page could not be read',
  posting_not_specific: 'The source is a listing page, not one posting',
  job_role_mismatch: 'The posting is for a different role than you asked for',
  job_closed: 'The posting has closed',
  no_sales_hiring_evidence: 'No matching open role was found',
  sales_hiring_check_failed: 'The open-role check could not finish',
  // the checks themselves
  required_gate_failed: 'A required check did not pass',
  gate_failed: 'A required check did not pass',
  held_by_final_checks: 'Set aside by the final checks',
  verification_unavailable: 'The contact check could not finish',
  research_budget_stopped: 'Research stopped before this one was finished',
  trial_budget_reached: 'The search reached its limit before this one was checked',
  legacy_currentness_review: 'Found by an older search and not checked again',
}
export const HELD_REASON_FALLBACK = "Set aside by dazl's checks"
/** One plain sentence for a held row. Own keys only, so a stored 'constructor' is an unknown code, not a prototype member. */
export const heldReasonWords = (code: string | null | undefined): string =>
  typeof code === 'string' && Object.hasOwn(WORDS, code) ? WORDS[code] : HELD_REASON_FALLBACK
export const HELD_REASON_CODES: readonly string[] = Object.keys(WORDS)
