// #1589: what a job posting itself says about the work it hires for: the sentence that states the gap the role fills, and the tools
// it names. The model's answer is only a claim (PostingClaim). lib/discover/check.ts keeps what the proof page prints (PostingProof,
// bound to that page), and only that is saved with the lead (postingRows) and shown on its card (lib/discover/card.ts discoverPosting).

export interface PostingClaim { stated_gap: string | null; named_tools: string[] }
// url: the page that printed them. A lead whose proof moves to another page keeps nothing from this one.
export interface PostingProof extends PostingClaim { url: string }

export const STATED_GAP = 'stated_gap', NAMED_TOOL = 'named_tool'
export const STATED_GAP_LABEL = 'gap stated in the job posting, word for word'
export const NAMED_TOOL_LABEL = 'tool named in the job posting'
// lead_enrichments.value holds 254 characters: a longer sentence could only be stored cut, and a cut quote is not the posting's words.
const MAX_GAP = 254, MAX_TOOL = 60, MAX_TOOLS = 12

const oneLine = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null
  const s = v.replace(/\s+/g, ' ').trim()
  return s && s.length <= max ? s : null
}

export function postingClaim(raw: { stated_gap?: unknown; named_tools?: unknown }): PostingClaim | undefined {
  const stated_gap = oneLine(raw.stated_gap, MAX_GAP)
  const tools = new Map<string, string>()
  for (const t of Array.isArray(raw.named_tools) ? raw.named_tools : []) {
    const tool = oneLine(t, MAX_TOOL)
    if (tool && !tools.has(tool.toLowerCase())) tools.set(tool.toLowerCase(), tool)
  }
  const named_tools = [...tools.values()].slice(0, MAX_TOOLS)
  return stated_gap || named_tools.length ? { stated_gap, named_tools } : undefined
}

export interface PostingRow { kind: typeof STATED_GAP | typeof NAMED_TOOL; value: string; label: string; source_url: string }
export function postingRows(lead: { proof: string; evidence_url: string; posting_proven?: PostingProof }): PostingRow[] {
  const p = lead.posting_proven
  if (lead.proof !== 'confirmed' || !p || p.url !== lead.evidence_url) return []
  return [
    ...(p.stated_gap ? [{ kind: STATED_GAP, value: p.stated_gap, label: STATED_GAP_LABEL, source_url: p.url } as const] : []),
    ...p.named_tools.map(value => ({ kind: NAMED_TOOL, value, label: NAMED_TOOL_LABEL, source_url: p.url } as const)),
  ]
}
