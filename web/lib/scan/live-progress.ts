// What a running search can say before its first lead: how many companies it has found, how many it is checking, and their
// names. A company named here is not a lead: it is being checked, and becomes a lead only when its research confirms it
// (owner decision 2026-12-12: nothing is shown as a lead and then taken back). Stored as JSON on the scan job while it runs.
export interface LiveCompany { name: string; state: 'waiting' | 'checking' }
export interface LiveProgress { found: number; checking: number; confirmed: number; companies: LiveCompany[] }
const MAX_NAMES = 40, MAX_NAME = 80

export class LiveProgressTracker {
  private states = new Map<string, 'waiting' | 'checking' | 'confirmed' | 'dropped'>()
  private emit: (p: LiveProgress) => void | Promise<void>
  constructor(emit: (p: LiveProgress) => void | Promise<void>) { this.emit = emit }
  private async say(): Promise<void> { try { await this.emit(this.snapshot()) } catch { /* progress is never a reason for a search to fail */ } }
  snapshot(): LiveProgress {
    const all = [...this.states], open = all.filter(([, s]) => s === 'waiting' || s === 'checking') as [string, 'waiting' | 'checking'][]
    // The ones being checked right now come first, then the ones waiting their turn.
    const companies = [...open.filter(([, s]) => s === 'checking'), ...open.filter(([, s]) => s === 'waiting')].slice(0, MAX_NAMES).map(([name, state]) => ({ name: name.slice(0, MAX_NAME), state }))
    return { found: all.length, checking: open.filter(([, s]) => s === 'checking').length, confirmed: all.filter(([, s]) => s === 'confirmed').length, companies }
  }
  found(names: string[]): Promise<void> { for (const n of names) if (!this.states.has(n)) this.states.set(n, 'waiting'); return this.say() }
  checking(name: string): Promise<void> { this.states.set(name, 'checking'); return this.say() }
  done(name: string, confirmed: boolean): Promise<void> { this.states.set(name, confirmed ? 'confirmed' : 'dropped'); return this.say() }
}

export function parseLiveProgress(raw: unknown): LiveProgress | null {
  if (typeof raw !== 'string' || !raw) return null
  let v: unknown; try { v = JSON.parse(raw) } catch { return null }
  if (!v || typeof v !== 'object') return null
  const p = v as Record<string, unknown>, count = (x: unknown) => typeof x === 'number' && Number.isInteger(x) && x >= 0 ? x : null
  const found = count(p.found), checking = count(p.checking), confirmed = count(p.confirmed)
  if (found === null || checking === null || confirmed === null || !Array.isArray(p.companies)) return null
  const companies = p.companies.flatMap(c => c && typeof c === 'object' && typeof (c as LiveCompany).name === 'string' && ((c as LiveCompany).state === 'waiting' || (c as LiveCompany).state === 'checking') ? [{ name: (c as LiveCompany).name.slice(0, MAX_NAME), state: (c as LiveCompany).state }] : []).slice(0, MAX_NAMES)
  return { found, checking, confirmed, companies }
}

// One plain sentence, the way a person would report in. null until a company has been found.
export function liveProgressLine(p: LiveProgress | null): string | null {
  if (!p || p.found < 1) return null
  const companies = (n: number) => `${n} ${n === 1 ? 'company' : 'companies'}`
  const parts = [`Found ${companies(p.found)}`]
  if (p.checking > 0) parts.push(`checking proof on ${p.checking}`)
  if (p.confirmed > 0) parts.push(`${p.confirmed} confirmed so far`)
  return parts.join(', ') + (p.checking > 0 ? '...' : '.')
}
