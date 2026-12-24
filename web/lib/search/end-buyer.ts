// #2608: live, an offer sold to the kind of company a request asks for made the answer call that kind the seller's own category,
// and every requested company was cut. So two plain facts decide for a company of a requested kind (the plan's buyer types):
// requested_kind true and sells_offer false make it an end buyer whatever relation the answer gave. The gateway's schema holds both
// facts (ops/hermes_buyer_gateway.py buyer_candidates, and buyer_research_turn for research, #2673); without them as booleans,
// or with no buyer kinds, the relation decides.
export function endBuyer(answer: { is_competitor?: unknown; competitive_relation?: unknown; requested_kind?: unknown; sells_offer?: unknown }, buyerTypes: readonly string[]): boolean {
  if (buyerTypes.length > 0 && answer.requested_kind === true && answer.sells_offer === false) return true
  return answer.is_competitor === false && answer.competitive_relation === 'end_buyer'
}
