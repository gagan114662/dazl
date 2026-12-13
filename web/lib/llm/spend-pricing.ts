import type { CompletionUsage } from './provider.ts'

// Prices are USD per million tokens from the vendor's published page, keyed by the exact model id.
export const PRICES_USD_PER_M: Record<string, { in: number; out: number }> = {
  'claude-sonnet-4-6': { in: 3, out: 15 }, // https://platform.claude.com/docs/en/about-claude/pricing
  'claude-sonnet-4-5': { in: 3, out: 15 }, // https://docs.anthropic.com/en/docs/about-claude/pricing
  'claude-haiku-4-5': { in: 1, out: 5 },   // same page; the research engine's page reading and company research (MISSION v2, Hermes 15 Nov 02:15)
}
export const INPUT_MARGIN_TOKENS = 1000

// A served model id with a release date (claude-sonnet-4-5-20250929) is priced as its listed alias; anything else must
// match exactly. Unlisted: null.
export function priceOf(model: string | null | undefined): { in: number; out: number } | null {
  if (!model) return null
  return PRICES_USD_PER_M[model] ?? PRICES_USD_PER_M[model.replace(/-\d{8}$/, '')] ?? null
}
// Cache pricing as multiples of the input price (https://platform.claude.com/docs/en/build-with-claude/prompt-caching, read
// 2026-12-13): reads 0.1x; writes 1.25x for the 5-minute cache and 2x for the 1-hour cache. A usage report that says how its
// writes divide between the two (cache_creation) is priced part by part; one that does not is priced at 2x, the higher of the
// two (an upper bound, by choice).
export const CACHE_WRITE_FACTOR = 2
export const CACHE_WRITE_5M_FACTOR = 1.25
export const CACHE_READ_FACTOR = 0.1
// The tokens a completion wrote to the cache, as so many input tokens at the plain input price. null: the report's division
// of its writes is not a count of tokens (the cost is then unknown, never a lower one). A division that does not add up to
// the reported count is not taken on trust: the larger of the two numbers is priced at the higher rate.
export function cacheWriteUnits(usage: CompletionUsage): number | null {
  const count = usage.cache_creation_input_tokens, split: unknown = usage.cache_creation
  if (split === undefined || split === null) return (count ?? 0) * CACHE_WRITE_FACTOR
  if (typeof split !== 'object' || Array.isArray(split)) return null
  const part = (v: unknown): number | null => (v === undefined ? 0 : typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
  const five = part((split as { ephemeral_5m_input_tokens?: unknown }).ephemeral_5m_input_tokens), hour = part((split as { ephemeral_1h_input_tokens?: unknown }).ephemeral_1h_input_tokens)
  if (five === null || hour === null) return null
  if (count !== undefined && count !== five + hour) return Math.max(count, five + hour) * CACHE_WRITE_FACTOR
  return five * CACHE_WRITE_5M_FACTOR + hour * CACHE_WRITE_FACTOR
}
export type CompletionCost = { usd: number } | { unknown: 'no_usage' | 'unpriced_model' | 'invalid_usage' }
// What a completion cost from what the vendor reported: the SERVED model's price, input and output tokens, cache writes
// and cache reads (Anthropic's input_tokens excludes both). No usage at all: 'no_usage'; a usage report with no priced
// served model or without valid input/output counts: unknown.
export function completionCost(servedModel: string | null | undefined, usage: CompletionUsage | undefined): CompletionCost {
  if (!usage) return { unknown: 'no_usage' }
  const price = priceOf(servedModel)
  if (!price) return { unknown: 'unpriced_model' }
  const ok = (v: number | undefined, required: boolean) => v === undefined ? !required : Number.isFinite(v) && v >= 0
  if (!ok(usage.input_tokens, true) || !ok(usage.output_tokens, true) || !ok(usage.cache_creation_input_tokens, false) || !ok(usage.cache_read_input_tokens, false)) return { unknown: 'invalid_usage' }
  const written = cacheWriteUnits(usage)
  if (written === null) return { unknown: 'invalid_usage' }
  const usd = (usage.input_tokens! * price.in + usage.output_tokens! * price.out
    + written * price.in + (usage.cache_read_input_tokens ?? 0) * price.in * CACHE_READ_FACTOR) / 1e6
  return { usd }
}
