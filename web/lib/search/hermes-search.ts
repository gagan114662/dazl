/**
 * Hermes Search Discovery - Uses hermes-search for web searches + Claude for analysis
 * This bypasses Claude's native web search tool and its strict usage accounting.
 * 
 * Flow:
 * 1. Extract search query from the scan request
 * 2. Call hermes-search API to get real web results
 * 3. Have Claude analyze those results (WITHOUT web search tool)
 * 4. Return leads in the same format as runDiscovery
 */

import type { CheckedLead } from '../discover/check.ts'
import type { DiscoveryRun } from '../discover/run.ts'
import type { DiscoverUsage } from '../discover/agent.ts'

const HERMES_SEARCH_URL = process.env.HERMES_SEARCH_URL || 'http://localhost:8001'

export interface HermesSearchResult {
  title: string
  url: string
  snippet: string
  date?: string
}

export interface HermesSearchResponse {
  [query: string]: HermesSearchResult[]
}

/**
 * Check if hermes-search discovery is enabled
 */
export function hermesSearchEnabled(): boolean {
  return process.env.DAZL_HERMES_SEARCH === '1'
}

/**
 * Call hermes-search API
 */
async function callHermesSearch(query: string, signal?: AbortSignal): Promise<HermesSearchResult[]> {
  try {
    const response = await fetch(`${HERMES_SEARCH_URL}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queries: [query] }),
      signal
    })
    
    if (!response.ok) {
      console.error(`hermes-search error: ${response.status}`)
      return []
    }
    
    const data: HermesSearchResponse = await response.json()
    return data[query] || []
  } catch (e) {
    console.error('hermes-search call failed:', e)
    return []
  }
}

/**
 * Build a prompt for Claude to analyze search results and find leads
 */
function buildAnalysisPrompt(query: string, results: HermesSearchResult[], offer: string | null): string {
  const resultsText = results.slice(0, 10).map((r, i) => 
    `${i + 1}. ${r.title}\n   URL: ${r.url}\n   ${r.snippet}`
  ).join('\n\n')
  
  return `You are a lead researcher. Analyze these web search results to find potential business leads.

SEARCH QUERY: ${query}
${offer ? `LOOKING FOR BUSINESSES THAT MIGHT NEED: ${offer}` : ''}

WEB SEARCH RESULTS:
${resultsText}

TASK: From these results, identify potential business leads. For each lead, provide:
- company: The company name
- evidence_url: The URL from the search results (must be from the results above)
- signal: Why this is a good lead (1-2 sentences)
- email: Only if clearly visible in the snippet (optional)
- website: Company website if different from evidence_url (optional)

Format your response as JSON array:
[
  {
    "company": "Company Name",
    "evidence_url": "https://...",
    "signal": "Why they are a good lead",
    "email": "optional@email.com",
    "website": "https://company.com"
  }
]

Only include leads from the search results. Do not invent companies or URLs.
Return an empty array [] if no good leads are found.`
}

/**
 * Call Claude to analyze search results (without web search tool)
 */
async function analyzeWithClaude(
  prompt: string, 
  apiKey: string,
  signal?: AbortSignal
): Promise<{ leads: Array<{ company: string; evidence_url: string; signal: string; email?: string; website?: string }>; tokens: { input: number; output: number } }> {
  // This goes through the adapter which routes to Hermes
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-20250514', // Regular model, not web search model
      max_tokens: 4096,
      messages: [{ role: 'user', content: prompt }],
      stream: false
    }),
    signal
  })
  
  if (!response.ok) {
    console.error('Claude analysis failed:', response.status)
    return { leads: [], tokens: { input: 0, output: 0 } }
  }
  
  const data = await response.json()
  const content = data.content?.[0]?.text || '[]'
  const usage = data.usage || {}
  
  try {
    // Extract JSON from response
    const jsonMatch = content.match(/\[[\s\S]*\]/)
    const leads = jsonMatch ? JSON.parse(jsonMatch[0]) : []
    return {
      leads: Array.isArray(leads) ? leads : [],
      tokens: {
        input: usage.input_tokens || 0,
        output: usage.output_tokens || 0
      }
    }
  } catch (e) {
    console.error('Failed to parse Claude response:', e)
    return { leads: [], tokens: { input: usage.input_tokens || 0, output: usage.output_tokens || 0 } }
  }
}

/**
 * Run discovery using hermes-search + Claude analysis
 * This is the main entry point, returning the same format as runDiscovery
 */
export async function runHermesDiscovery(
  input: {
    query: string
    offer?: string | null
    exclude?: string[]
  },
  deps: {
    apiKey: string
    signal?: AbortSignal
  }
): Promise<{
  leads: CheckedLead[]
  usage: DiscoverUsage
  stop: 'end_turn' | 'error'
  note: string | null
}> {
  const { query, offer, exclude = [] } = input
  const { apiKey, signal } = deps
  
  // Step 1: Search with hermes-search
  const searchResults = await callHermesSearch(query, signal)
  
  if (searchResults.length === 0) {
    return {
      leads: [],
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, searches: 0, requests: 1, usd: 0 },
      stop: 'end_turn',
      note: 'No search results from hermes-search'
    }
  }
  
  // Step 2: Analyze with Claude
  const prompt = buildAnalysisPrompt(query, searchResults, offer || null)
  const analysis = await analyzeWithClaude(prompt, apiKey, signal)
  
  // Step 3: Convert to CheckedLead format (partial - only fields we can fill)
  const excludeSet = new Set(exclude.map(c => c.toLowerCase()))
  const leads = analysis.leads
    .filter(l => l.company && l.evidence_url && !excludeSet.has(l.company.toLowerCase()))
    .map(l => ({
      company: l.company,
      evidence_url: l.evidence_url,
      signal: l.signal || 'Found via web search',
      email: l.email || null,
      website: l.website || null,
      proof: 'claimed' as const,
      proof_read_by: null,
      proof_note: null,
      quote_on_page: false,
      signal_seen: false,
      claim_lacks: [],
      date_on_page: false,
      page_age: null,
      date: null,
      date_source: null,
      unconfirmed_conditions: null,
      contradicted_conditions: null,
      citation: null,
      confidence: 'medium' as const,
      why: l.signal || 'Found via hermes-search',
      evidence_quote: null,
      person: null,
    })) as unknown as CheckedLead[]
  
  // Estimate cost (much cheaper than Claude web search)
  const tokenCost = (analysis.tokens.input * 0.003 + analysis.tokens.output * 0.015) / 1000
  
  return {
    leads,
    usage: {
      input_tokens: analysis.tokens.input,
      output_tokens: analysis.tokens.output,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      searches: 1,
      requests: 1,
      usd: Math.round(tokenCost * 100) / 100
    },
    stop: 'end_turn',
    note: `Found ${leads.length} leads via hermes-search + Claude analysis`
  }
}
