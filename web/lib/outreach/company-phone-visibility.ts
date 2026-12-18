import type Database from 'better-sqlite3'
import { countryOfSite, phoneKey, toE164 } from './phone.ts'
import { OPTED_OUT_SCOPE } from './opt-out-scope.ts'

const isPhone = (kind: string) => kind === 'company_phone' || kind === 'phone'

type Channel = { kind: string; value: string; source_url?: string | null }

// Filter before serializing leads, including the raw facts behind the card. An
// unsubscribe applies across workspaces. Manual suppression is workspace-only.
export function visibleLeadChannels<T extends Channel>(
  db: Database.Database, tenant: string, rows: Record<string, T[]>,
): Record<string, T[]> {
  const numbers = new Map<T, string>()
  const local = new Set<string>()
  const international = new Set<string>()
  for (const group of Object.values(rows)) for (const row of group) {
    if (!isPhone(row.kind) || !row.source_url) continue
    try {
      const host = new URL(row.source_url).hostname
      const text = row.value.trim()
      const full = toE164(text, countryOfSite(host))
      const digits = phoneKey(full ?? text)
      if (digits.length < 8 || digits.length > 15) continue
      // Without a country, compare the national suffix solely to suppress.
      // Never infer a country or construct an international dial target here.
      const key = full ? digits : digits.slice(-8)
      if (full) international.add(key)
      else local.add(key)
      numbers.set(row, key)
    } catch { continue }
  }
  const blocked = new Set<string>()
  try {
    for (const [column, values] of [['phone', international], ['substr(phone, -8)', local]] as const) {
      const keys = [...values]
      for (let i = 0; i < keys.length; i += 800) {
        const batch = keys.slice(i, i + 800)
        const query = 'SELECT DISTINCT ' + column + ' AS digits FROM phone_suppressions WHERE ' +
          OPTED_OUT_SCOPE + ' AND ' + column + ' IN (' + batch.map(() => '?').join(',') + ')'
        const matches = db.prepare(query).all(tenant, ...batch) as { digits: string }[]
        for (const match of matches) blocked.add(match.digits)
      }
    }
  } catch {
    // A missing or unreadable suppression ledger must not expose a dial link.
    numbers.clear()
  }
  return Object.fromEntries(Object.entries(rows).map(([id, group]) => [id, group.filter(row =>
    !isPhone(row.kind) || (numbers.has(row) && !blocked.has(numbers.get(row)!)))]))
}
