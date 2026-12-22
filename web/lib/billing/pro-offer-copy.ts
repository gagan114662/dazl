// What the Pro offer may say about included searches (lib/billing/trial-budget.ts proSearchOffer): the configured count,
// and whether a search Dazl pays for could run on this deployment now.
export interface ProSearchOffer { includedSearches: number; ready: boolean }

// Included searches run on the same Dazl-funded path as a free search, so while that path is off the count cannot run.
function proSearchesUnavailableLine(includedSearches: number): string {
  return `Pro includes up to ${includedSearches} ${includedSearches === 1 ? 'search' : 'searches'} a month paid for by Dazl, but Dazl isn’t paying for searches right now. Upgrading adds none until it does.`
}

// Keep checkout wording separate from the versioned disclosure used to approve outbound claims.
export function proOfferLines({ includedSearches, ready }: ProSearchOffer): string[] {
  return [
    'Import people who comment on posts.',
    includedSearches === 0
      ? ready
        ? 'Dazl still pays for your free searches. Pro doesn’t add more.'
        : 'Dazl isn’t paying for free searches right now. Pro doesn’t add any.'
      : ready
        ? `Dazl pays for up to ${includedSearches} ${includedSearches === 1 ? 'search' : 'searches'} a month if your workspace has no connected AI provider. Only searches you start yourself are included. Searches Dazl already paid for this month count toward that limit.`
        : proSearchesUnavailableLine(includedSearches),
    'To search without a monthly count limit or import domains in bulk, you need an eligible AI provider already connected to your workspace.',
    `Your provider bills you separately${includedSearches > 0 ? ', from your first search' : ''}. Spending limits still apply. You can’t add a new key.`,
  ]
}

// The pricing question "Can I buy more searches?": the answer, then the words of its link to the Pro review.
export function proBuyMoreAnswer({ includedSearches, ready }: ProSearchOffer): { text: string; link: string } {
  if (includedSearches > 0 && ready) return { text: `Yes. Pro includes ${includedSearches} searches a month that you start yourself, in a workspace with no connected provider account.`, link: 'Review the Pro plan' }
  if (includedSearches > 0) return { text: `Not at the moment. ${proSearchesUnavailableLine(includedSearches)}`, link: 'Review the optional Pro plan' }
  return { text: 'No. Pro does not increase your free search allowance.', link: 'Review the optional Pro plan' }
}
