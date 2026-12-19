// #855 (part of #727): how long a recipient one play contacted is left alone by the workspace's other plays, and the
// words every page says about it. Pure (no store), so pages and the server read the same number. The rule itself is
// otherPlayContactHold in service.ts. A play is one run of a search, so a later run of the same saved search is another
// play, and a contact is an email dazl sent, or an email or WhatsApp message the person recorded as sent: the words say both.
export const RECIPIENT_COOLDOWN_DAYS = 30
export const RECIPIENT_COOLDOWN_WORDS = `This person was already contacted in the last ${RECIPIENT_COOLDOWN_DAYS} days from another search or an earlier run of this search, so they are not contacted again yet. Nothing was sent.`
// The cooldown is over, but the approval is older than that contact: the person reads the email again before it goes.
export const RECIPIENT_CONTACTED_SINCE_WORDS = 'This person was contacted from another search or an earlier run of this search after you approved this email. Nothing was sent. Edit the email or undo the approval, then approve it again.'
