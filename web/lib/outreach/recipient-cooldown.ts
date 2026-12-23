// #855: a search run is a play, including a repeat of a saved search. The server and every surface use the same window.
export const RECIPIENT_COOLDOWN_DAYS = 30
export const RECIPIENT_COOLDOWN_WORDS = `This person was already contacted in the last ${RECIPIENT_COOLDOWN_DAYS} days from another search or an earlier run of this search, so they are not contacted again yet. Nothing was sent.`
// The cooldown is over, but the approval is older than that contact: the person reads the email again before it goes.
export const RECIPIENT_CONTACTED_SINCE_WORDS = 'This person was contacted from another search or an earlier run of this search after you approved this email. Nothing was sent. Edit the email or undo the approval, then approve it again.'
export const ACCOUNT_COOLDOWN_WORDS = `Someone at this company was already contacted in the last ${RECIPIENT_COOLDOWN_DAYS} days from another search or an earlier run of this search, or that send is still in progress or unconfirmed. This message was not sent.`
export const ACCOUNT_CONTACTED_SINCE_WORDS = 'Someone at this company was contacted from another search or an earlier run of this search after you approved this email. Nothing was sent. Edit the email or undo the approval, then approve it again.'
