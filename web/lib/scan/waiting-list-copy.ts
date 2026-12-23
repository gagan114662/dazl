export const WAITING_LIST_COPY = 'Searches are limited to a few early accounts while dazl is in testing. You are on the waiting list, and your account stays open. Nothing was started or charged.'

// #1728: sign-up and sign-in, before an account exists. While the list applies, no free search is promised there.
export const WAITING_LIST_SIGN_UP = 'While dazl is in testing, searches are limited to a few early accounts. New accounts join the waiting list.'
export const waitingListSignUpLine = (listed: boolean, otherwise: string) => listed ? WAITING_LIST_SIGN_UP : otherwise
