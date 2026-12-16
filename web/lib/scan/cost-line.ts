// The cost line under a search is shown only for a search that finished. A search that failed is not charged, and its notice says
// so ("No charge, this search failed."); one the service refused before it started used nothing. Neither shows a cost.
export function showsCostLine(status: string | null, refusal: string | null | undefined): boolean {
  return status === 'done' && !refusal
}
export const FAILED_NO_CHARGE = 'No charge, this search failed.'
