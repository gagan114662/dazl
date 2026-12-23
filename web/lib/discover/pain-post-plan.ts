const POST = /\b(?:posts?|threads?|forums?|communities|social media)\b/i
const NEED = /\b(?:pain|problems?|complaints?|frustrat\w*|recommend\w*|alternatives?|looking for|buying[-\s]+intent|requests?|needs?)\b/i

export function requestAsksForPainPosts(query: string | null | undefined, reviewedSignals?: readonly string[] | null): boolean {
  return [query ?? '', ...(reviewedSignals ?? [])].some(value => POST.test(value) && NEED.test(value))
}

export function painPostPlan(): string {
  return `- For a requested pain post, search for phrases a buyer uses to describe the actual problem or need, rather than only the seller's product terms. Distinguish a present buyer need from a vendor's promotion, a hypothetical discussion or a general industry trend. Read the original post, quote its own words and use its own publication date, not a search snippet, edited date or retrieval time. Prefer posts from the latest 24 hours when the request asks for a 24- or 48-hour window, and respect that window. Do not call an undated, ambiguous, future or out-of-window post fresh. Never infer a person's identity or employer from a username or treat a company they criticize as their own employer. Name a person and company only when public evidence establishes both and their relationship; never guess an email.`
}
