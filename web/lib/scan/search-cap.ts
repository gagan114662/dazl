// The operator's own ceiling for one search of a named account (DAZL_SEARCH_CAP_USD_BY_USER="<account id>:15,<account id>:5").
// It replaces the standard per-search ceiling for that account only; every other account keeps the standard one. An entry that
// is not an exact account id with a positive finite amount is ignored (never a wildcard, never "no limit").
type Env = Record<string, string | undefined>
export function searchCapByUser(userId: string, env: Env = process.env): number | null {
  for (const entry of (env.DAZL_SEARCH_CAP_USD_BY_USER ?? '').split(',')) {
    const [id, amount, ...rest] = entry.split(':').map(x => x.trim())
    if (rest.length || !id || id === '*' || id !== userId) continue
    const usd = Number(amount)
    if (amount && Number.isFinite(usd) && usd > 0 && usd <= 100) return usd
  }
  return null
}
