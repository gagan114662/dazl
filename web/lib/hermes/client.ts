/**
 * Hermes Client - Gives Dazl access to ALL Hermes superpowers
 * 
 * Features:
 * - Web search (via hermes-search, zero cost)
 * - AI analysis (via your Claude subscription)
 * - Browser automation (navigate, click, fill, screenshot)
 * - Email (send/receive)
 * - SMS (send)
 * - Social media (post, dm, comment, follow)
 * - Async tasks (create autonomous Hermes tasks)
 */

const HERMES_GATEWAY = process.env.HERMES_GATEWAY_URL || 'https://51.38.235.130:8901'

export interface SearchResult {
  title: string
  url: string
  snippet: string
  date?: string
}

export interface AnalyzeResponse {
  response: string
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
}

export interface BrowseResponse {
  result: string
}

async function hermesRequest<T>(endpoint: string, body: object): Promise<T> {
  const response = await fetch(`${HERMES_GATEWAY}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  
  if (!response.ok) {
    const error = await response.text()
    throw new Error(`Hermes error: ${response.status} - ${error}`)
  }
  
  return response.json()
}

// ============ WEB SEARCH ============
/**
 * Search the web using hermes-search (zero cost, browser-based)
 */
export async function hermesSearch(query: string, limit = 10): Promise<SearchResult[]> {
  const data = await hermesRequest<{ results: SearchResult[]; count: number }>(
    '/api/hermes/search',
    { query, limit }
  )
  return data.results
}

// ============ AI ANALYSIS ============
/**
 * Analyze with AI using your Claude subscription (via Hermes)
 */
export async function hermesAnalyze(prompt: string, context?: string): Promise<string> {
  const data = await hermesRequest<AnalyzeResponse>(
    '/api/hermes/analyze',
    { prompt, context }
  )
  return data.response
}

// ============ BROWSER AUTOMATION ============
/**
 * Navigate to a URL and get page info
 */
export async function hermesBrowseNavigate(url: string): Promise<string> {
  const data = await hermesRequest<BrowseResponse>(
    '/api/hermes/browse',
    { action: 'navigate', url }
  )
  return data.result
}

/**
 * Take a screenshot of current page
 */
export async function hermesBrowseScreenshot(): Promise<string> {
  const data = await hermesRequest<BrowseResponse>(
    '/api/hermes/browse',
    { action: 'screenshot' }
  )
  return data.result
}

/**
 * Click an element
 */
export async function hermesBrowseClick(selector: string): Promise<string> {
  const data = await hermesRequest<BrowseResponse>(
    '/api/hermes/browse',
    { action: 'click', selector }
  )
  return data.result
}

/**
 * Fill an input field
 */
export async function hermesBrowseFill(selector: string, value: string): Promise<string> {
  const data = await hermesRequest<BrowseResponse>(
    '/api/hermes/browse',
    { action: 'fill', selector, value }
  )
  return data.result
}

/**
 * Extract text from page
 */
export async function hermesBrowseExtract(selector?: string): Promise<string> {
  const data = await hermesRequest<BrowseResponse>(
    '/api/hermes/browse',
    { action: 'extract', selector: selector || 'body' }
  )
  return data.result
}

// ============ EMAIL ============
/**
 * Send an email
 */
export async function hermesEmail(
  to: string,
  subject: string,
  body: string,
  fromName = 'Dazl'
): Promise<{ sent: boolean; response: string }> {
  return hermesRequest<{ sent: boolean; response: string }>(
    '/api/hermes/email',
    { to, subject, body, from_name: fromName }
  )
}

// ============ SMS ============
/**
 * Send an SMS message
 */
export async function hermesSms(
  to: string,
  message: string
): Promise<{ sent: boolean; response: string }> {
  return hermesRequest<{ sent: boolean; response: string }>(
    '/api/hermes/sms',
    { to, message }
  )
}

// ============ SOCIAL MEDIA ============
export type SocialPlatform = 'instagram' | 'twitter' | 'linkedin' | 'facebook'
export type SocialAction = 'post' | 'dm' | 'comment' | 'like' | 'follow'

/**
 * Perform a social media action
 */
export async function hermesSocial(
  platform: SocialPlatform,
  action: SocialAction,
  content?: string,
  target?: string
): Promise<{ completed: boolean; response: string }> {
  return hermesRequest<{ completed: boolean; response: string }>(
    '/api/hermes/social',
    { platform, action, content, target }
  )
}

// Convenience methods
export const hermesInstagramPost = (content: string) => 
  hermesSocial('instagram', 'post', content)

export const hermesInstagramDm = (target: string, content: string) => 
  hermesSocial('instagram', 'dm', content, target)

export const hermesTwitterPost = (content: string) => 
  hermesSocial('twitter', 'post', content)

export const hermesLinkedInPost = (content: string) => 
  hermesSocial('linkedin', 'post', content)

// ============ ASYNC TASKS ============
/**
 * Create an autonomous Hermes task
 * 
 * Example:
 * await hermesTask(`
 *   Find 10 dental practices in Miami that are hiring.
 *   For each, find the owner's email.
 *   Draft personalized outreach emails.
 *   Save results to leads database.
 * `)
 */
export async function hermesTask(
  goal: string,
  context?: string,
  priority = 1
): Promise<{ created: boolean; response: string }> {
  return hermesRequest<{ created: boolean; response: string }>(
    '/api/hermes/task',
    { goal, context, priority }
  )
}

// ============ HEALTH CHECK ============
export async function hermesHealth(): Promise<{
  status: 'healthy' | 'degraded'
  checks: { hermes_search: boolean; hermes_api: boolean }
}> {
  const response = await fetch(`${HERMES_GATEWAY}/health`)
  return response.json()
}

// ============ COMPOSITE OPERATIONS ============

/**
 * Find leads using search + AI analysis
 */
export async function hermesFindLeads(query: string, offer?: string): Promise<{
  company: string
  evidence_url: string
  signal: string
  email?: string
}[]> {
  // Search
  const results = await hermesSearch(query)
  
  if (results.length === 0) return []
  
  // Analyze with AI
  const prompt = `Analyze these search results and extract business leads:

${results.map((r, i) => `${i + 1}. ${r.title}\n   URL: ${r.url}\n   ${r.snippet}`).join('\n\n')}

${offer ? `Looking for businesses that might need: ${offer}` : ''}

Return JSON array of leads: [{"company": "...", "evidence_url": "...", "signal": "...", "email": "..."}]`

  const response = await hermesAnalyze(prompt)
  
  try {
    const match = response.match(/\[[\s\S]*\]/)
    return match ? JSON.parse(match[0]) : []
  } catch {
    return []
  }
}

/**
 * Enrich a lead with additional data
 */
export async function hermesEnrichLead(lead: { company: string; evidence_url: string }): Promise<{
  email?: string
  phone?: string
  linkedin?: string
  website?: string
  about?: string
}> {
  // Navigate to evidence URL
  const pageContent = await hermesBrowseNavigate(lead.evidence_url)
  
  // Extract enrichment data with AI
  const prompt = `From this page content, extract any contact info for ${lead.company}:

${pageContent}

Return JSON: {"email": "...", "phone": "...", "linkedin": "...", "website": "...", "about": "..."}`

  const response = await hermesAnalyze(prompt)
  
  try {
    const match = response.match(/\{[\s\S]*\}/)
    return match ? JSON.parse(match[0]) : {}
  } catch {
    return {}
  }
}

/**
 * Complete lead workflow: search → enrich → draft outreach
 */
export async function hermesLeadWorkflow(
  query: string,
  offer: string,
  maxLeads = 5
): Promise<{
  leads: Array<{
    company: string
    email?: string
    outreach_draft: string
  }>
}> {
  // Find leads
  const leads = await hermesFindLeads(query, offer)
  
  const enrichedLeads = []
  for (const lead of leads.slice(0, maxLeads)) {
    // Enrich
    const enriched = await hermesEnrichLead(lead)
    
    // Draft outreach
    const outreach = await hermesAnalyze(`
Write a personalized cold outreach email for:
Company: ${lead.company}
Signal: ${lead.signal}
Our offer: ${offer}
${enriched.about ? `About them: ${enriched.about}` : ''}

Keep it short (3-4 sentences), personal, and focused on how we can help them.
`)
    
    enrichedLeads.push({
      company: lead.company,
      email: enriched.email || lead.email,
      outreach_draft: outreach
    })
  }
  
  return { leads: enrichedLeads }
}
