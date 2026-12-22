// Keep checkout wording separate from the versioned disclosure used to approve outbound claims.
export function proOfferLines(includedSearches: number): string[] {
  return [
    'Import people who comment on posts.',
    includedSearches > 0
      ? `Dazl pays for up to ${includedSearches} ${includedSearches === 1 ? 'search' : 'searches'} a month if your workspace has no connected AI provider. Only searches you start yourself are included. Searches Dazl already paid for this month count toward that limit.`
      : 'Dazl still pays for your free searches. Pro doesn’t add more.',
    'To search without a monthly count limit or import domains in bulk, you need an eligible AI provider already connected to your workspace.',
    `Your provider bills you separately${includedSearches > 0 ? ', from your first search' : ''}. Spending limits still apply. You can’t add a new key.`,
  ]
}
