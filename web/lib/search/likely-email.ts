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

/** The format the company's own pages show, from the names printed just before each personal address at its mail domain. */
export function learnedFormat(domain: string, pages: ReadonlyArray<{ url: string; text?: string | null }>): { format: Format; support: number; learned_from: string; mail_domain: string } | null {
  const site = bare(domain), votes = new Map<string, Set<string>>(), where = new Map<string, string>()
  // The mail domain is the website's own, or the organisation it is a part of (secondary.board.example prints @board.example).
  const ownMail = (at: string) => at === site || site.endsWith('.' + at) || at.endsWith('.' + site)
  for (const page of pages) {
    const host = hostOf(page.url)
    if (!page.text || !host || !(host === site || host.endsWith('.' + site))) continue
    for (const m of page.text.matchAll(/([A-Za-z0-9._%+-]+)@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g)) {
      const local = m[1].toLowerCase(), at = bare(m[2])
      if (!ownMail(at) || at.split('.').length < 2 || isGenericInbox(local + '@' + at)) continue
      // Capitalised words just before the address, in order: a name is two of them, next to each other or one apart
      // ("Kathleen Moro Principal", "Dana M. Ruiz"). The fullest format that explains the address counts, once per address.
      const words = [...page.text.slice(Math.max(0, m.index - 120), m.index).matchAll(/\p{Lu}[\p{L}'’-]+/gu)].map(w => w[0])
      let found: Format | undefined
      for (let i = 0; i < words.length && !found; i++) for (const j of [i + 1, i + 2]) {
        const name = j < words.length ? splitName(words[i] + ' ' + words[j]) : null
        found = name ? FORMATS.find(f => f !== 'first' && f !== 'last' && localFor(f, name) === local) : undefined
        if (found) break
      }
      // A bare first or last name is a format only when nothing fuller explains the address, and only from the two words right before it.
      if (!found && words.length >= 2) { const name = splitName(words.at(-2)! + ' ' + words.at(-1)!); found = name ? (['first', 'last'] as const).find(f => localFor(f, name) === local) : undefined }
      if (found) { const key = found + '@' + at; (votes.get(key) ?? votes.set(key, new Set()).get(key)!).add(local); where.set(key, where.get(key) ?? page.url) }
    }
  }
  const ranked = [...votes].map(([key, locals]) => ({ key, support: locals.size })).sort((x, y) => y.support - x.support)
  if (!ranked.length || (ranked[1] && ranked[1].support === ranked[0].support)) return null
  const [format, mail_domain] = ranked[0].key.split('@') as [Format, string]
  return { format, support: ranked[0].support, learned_from: where.get(ranked[0].key)!, mail_domain }
}

export function likelyEmail(person: string, domain: string, pages: ReadonlyArray<{ url: string; text?: string | null }>): LikelyEmail | null {
  const name = splitName(person), site = bare(domain)
  if (!name || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(site)) return null
  const learned = learnedFormat(site, pages)
  if (!learned) return null
  const address = localFor(learned.format, name) + '@' + learned.mail_domain
  return isGenericInbox(address) ? null : { address, format: learned.format, support: learned.support, learned_from: learned.learned_from }
}
