// #2591 row 6, LinkedIn: dazl finds and drafts, the customer sends. A discovery lead whose named buyer's own LinkedIn profile
// the search found (lib/discover/card.ts discoverLinkedIn) gets a connection note and a message for the customer to copy, edit and
// send from their own LinkedIn account. dazl sends, posts and connects nothing on LinkedIn and makes no request to it: the profile
// opens only in the customer's own browser.
//
// The words come from the email draft's composer (lib/outreach/draft-copy.ts composeDraftCopy), through the same lead checks and
// offer rule (lib/outreach/service.ts linkedinDraft), so they claim nothing an email draft for the lead could not. The note is
// the #1039 sequence step's connect wording, which fits LinkedIn's shortest note limit. Nothing is stored: each request composes the words afresh.
//
// Off unless DAZL_LINKEDIN_DRAFTS=1. Off, the route answers not found and the leads list offers no draft.
import { LINKEDIN_NOTE_MAX, linkedinStepText } from './linkedin-steps.ts'

export const linkedinDraftsOn = (): boolean => process.env.DAZL_LINKEDIN_DRAFTS === '1'

export interface LinkedinDraft { name: string; profile: string; note: string; message: string; note_max: number }

export function linkedinDraftText(name: string, emailBody: string): Pick<LinkedinDraft, 'note' | 'message' | 'note_max'> {
  return { note: linkedinStepText('connect', name, emailBody), message: emailBody, note_max: LINKEDIN_NOTE_MAX }
}
