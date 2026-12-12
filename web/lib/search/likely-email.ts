// A likely work email for a named person whose own address no page prints. It is worked out, not read: the format comes from
// addresses the company's own website prints beside its people's names (dana.ruiz@ beside "Dana Ruiz" -> first.last), applied to
// this person's name at the same domain. It is only ever stored and shown as "Likely email - not verified" (lib/discover/card.ts
// discoverLikelyEmail): never a published address, never a recipient, never proof that a lead is ready. With no printed address to
// learn from, or two formats equally supported, there is no likely email: nothing is guessed blind.
import { FORMATS, localFor, splitName, type Format } from '../people/email-pattern.ts'
import { isGenericInbox } from '../outreach/generic-inbox.ts'

const bare = (h: string) => h.toLowerCase().replace(/^www\./, '')
const hostOf = (url: string): string | null => { try { return bare(new URL(url).hostname) } catch { return null } }
const NAME = /(?:^|[^\p{L}])((?:\p{Lu}[\p{L}'’-]+\s+){1,2}\p{Lu}[\p{L}'’-]+)(?=[^\p{L}]|$)/gu

export interface LikelyEmail { address: string; format: Format; support: number; learned_from: string }

/** The format the company's own pages show, from the names printed just before each personal address on its own domain. */
export function learnedFormat(domain: string, pages: ReadonlyArray<{ url: string; text?: string | null }>): { format: Format; support: number; learned_from: string } | null {
  const site = bare(domain), votes = new Map<Format, Set<string>>(), where = new Map<Format, string>()
  for (const page of pages) {
    const host = hostOf(page.url)
    if (!page.text || !host || !(host === site || host.endsWith('.' + site))) continue
    for (const m of page.text.matchAll(/([A-Za-z0-9._%+-]+)@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g)) {
      const local = m[1].toLowerCase(), at = bare(m[2])
      if (at !== site || isGenericInbox(local + '@' + at)) continue
      const before = page.text.slice(Math.max(0, m.index - 120), m.index)
      for (const n of before.matchAll(NAME)) {
        const name = splitName(n[1]); if (!name) continue
        // The fullest format that explains the address counts, once per address (dana.ruiz@ is first.last, not also "first").
        const format = FORMATS.find(f => localFor(f, name) === local)
        if (format) { (votes.get(format) ?? votes.set(format, new Set()).get(format)!).add(local); where.set(format, where.get(format) ?? page.url) }
      }
    }
  }
  const ranked = [...votes].map(([format, locals]) => ({ format, support: locals.size })).sort((a, b) => b.support - a.support)
  if (!ranked.length || (ranked[1] && ranked[1].support === ranked[0].support)) return null
  return { ...ranked[0], learned_from: where.get(ranked[0].format)! }
}

export function likelyEmail(person: string, domain: string, pages: ReadonlyArray<{ url: string; text?: string | null }>): LikelyEmail | null {
  const name = splitName(person), site = bare(domain)
  if (!name || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(site)) return null
  const learned = learnedFormat(site, pages)
  if (!learned) return null
  const address = localFor(learned.format, name) + '@' + site
  return isGenericInbox(address) ? null : { address, ...learned }
}
