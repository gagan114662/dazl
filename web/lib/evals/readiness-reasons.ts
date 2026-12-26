const READINESS_REASONS = [
  'rejected', 'needs_review', 'public_post_reply', 'required_check', 'public_body',
  'no_event', 'outside_window', 'no_usable_date', 'date_too_old', 'fit_ungraded', 'no_specific_reason', 'research',
  'undated', 'older', 'customer', 'place', 'closed', 'unsupported', 'need', 'unfit', 'ungraded', 'no_reason', 'contact',
  'not_the_buyer', 'role_unconfirmed', 'still_researching', 'linkedin_only',
  'email_cannot_receive_mail', 'email_unconfirmed', 'email_not_eligible',
  'likely_email_only', 'office_phone_only', 'shared_inbox_only', 'address_not_theirs', 'no_contact_found', 'no_named_person',
] as const

export type ReadinessReason = typeof READINESS_REASONS[number]

export function exportedReadinessReason(value: unknown): ReadinessReason | 'unknown' | 'other' {
  if (value == null || (typeof value === 'string' && !value.trim())) return 'unknown'
  // Stored JSON is untyped. A code-shaped value can still contain a private hostname or slug.
  return READINESS_REASONS.find(reason => reason === value) ?? 'other'
}
