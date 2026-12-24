// A shared inbox is not a contact (#1250, owner decision 2026-11-23): sales@, info@, reception@, founders@ and the like reach a
// desk, not the named person. Pure and dependency-free, so the browser's lead card and the server's draft check read the same rule.
export const GENERIC_LOCAL = /^(?:hello|hi|info|information|contact|contactus|enquiries|enquiry|inquiries|inquiry|office|admin|team|sales|mail|general|reception|frontdesk|bookings?|appointments?|studio|clinic|hq|business|partners?|partnerships?|newbusiness|newbiz|growth|sayhi|sayhello|hey|heythere|hithere|hellothere|howdy)$/
// Desks named for a group rather than a person. Function desks (press, support, privacy, careers ...) are refused by their own rule,
// lib/outreach purpose classification, with its own wording.
const DESK_LOCAL = /^(?:founders?|cofounders?|owners?|management|leadership|directors?|staff|everyone|all|ask|connect|welcome|questions?|feedback|inbox|email|web|website|online)$/
// Translations of "general", "office", "contact" and "reception" are shared desks too.
// Match the complete mailbox only, never a person's name containing one of these words.
export const GENERAL_DESK = /^(?:geral|biuro|accueil|contato|oficina|receptie|kontakt|contacto)$/i
// The desk a business prints for its customers to ask for work, a price or a visit (service@, dispatch@, quotes@). A shared desk like
// info@, and the only address many trades and local services publish. Whole mailbox only. Support, billing, careers and the like are
// other desks and stay refused by their own rule.
export const CUSTOMER_DESK = /^(?:services?|dispatch|generalinfo|generalinquir(?:y|ies)|generalenquir(?:y|ies)|estimates?|estimating|quotes?|quotations?|orders?|customerservice|shop|store|showroom|workshop|projects?|scheduling|servicio|servicos?|servizio|atendimento|ventas|vendas|vendite|vertrieb|verkauf|verkoop|commercial|devis|presupuestos?|orcamentos?|preventivi|angebote?|offerte|segreteria|recepcion|recepcao|buero|zentrale)$/
export function isGenericInbox(email: string | null | undefined): boolean {
  const local = (email ?? '').trim().toLowerCase().split('@')[0].split('+')[0].replace(/[._-]/g, '')
  return !!local && (GENERIC_LOCAL.test(local) || DESK_LOCAL.test(local) || GENERAL_DESK.test(local) || CUSTOMER_DESK.test(local))
}

// A name as an address can spell it. Letters an address cannot carry are written without their mark (Müller: muller) or the way the
// language writes them out (mueller); both are the same name (#2251). Each spelling is the list of the name's words,
// the plain one first: how long a name is, is always read from that one. A form of address before the name (Dr., Prof., Mrs.) is
// not one of its words (#2606): "Dr. Amira Haddad" is spelled as Amira Haddad is. The drafts read a title by the same rule.
const PLAIN: Record<string, string> = { ß: 'ss', ø: 'o', æ: 'ae', œ: 'oe', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' }
const WRITTEN_OUT: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue', ø: 'oe', å: 'aa' }
export const HONORIFIC = /^(?:dr|doctor|mr|mister|mrs|ms|mx|miss|prof|professor|sir|dame|madam|mme|mlle|lady|lord|rev|reverend)\.?$/i
function untitled(name: string): string | null {
  const words = name.trim().split(/\s+/)
  let at = 0
  while (at < words.length - 1 && HONORIFIC.test(words[at]!)) at++
  return at ? words.slice(at).join(' ') : null
}
export function nameSpellings(name: string): string[][] {
  return printedSpellings(untitled(name) ?? name)
}
function printedSpellings(name: string): string[][] {
  const lower = name.normalize('NFC').toLowerCase()
  const words = (s: string) => s.replace(/[ßøæœłđðþı]/g, c => PLAIN[c]!).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').match(/[a-z]+/g) ?? []
  const plain = words(lower), writtenOut = words(lower.replace(/[äöüøå]/g, c => WRITTEN_OUT[c]!))
  return plain.join(' ') === writtenOut.join(' ') ? [plain] : [plain, writtenOut]
}
// An address is read against the name without its title and, as before, with it: dr.haddad@ spells "Dr. Amira Haddad" as printed.
const readings = (name: string): string[][][] => untitled(name) ? [nameSpellings(name), printedSpellings(name)] : [printedSpellings(name)]

// Does the address's local part carry this person's own name (first, last, first.last, flast, firstl...)? A published
// address shaped like the person's name is the only person binding read here; a shared inbox never is.
// Through a spelling other than the plain letters of the name, only an address with both full names counts: joerg@ or j.mueller@ can be
// another person's, and a wrong recipient is worse than a missing one (#2251).
const carriesFullName = (l: string, spellings: string[][]) => spellings.some(parts => {
  const first = parts[0] ?? '', last = parts.at(-1) ?? ''
  return parts.length >= 2 && first.length >= 2 && last.length >= 2 && (l === first + last || l === last + first)
})
export function nameBound(local: string, name: string): boolean {
  return readings(name).some(spellings => boundTo(local, name, spellings))
}
function boundTo(local: string, name: string, spellings: string[][]): boolean {
  const parts = spellings[0] ?? []   // the plain spelling: Paweł is pawel, Strauß is strauss (review of #2409)
  if (parts.length === 0) return false
  const l = local.split('+')[0].replace(/[._-]/g, '')
  if (carriesFullName(l, spellings)) return true
  if (l.length === 1 && /[ßøæœłđðþı]/i.test(name)) return false   // such a letter splits the plain reading: s@ is not Søren's
  const first = parts[0] ?? '', last = parts[parts.length - 1] ?? ''
  const shapes = new Set([first, `${first}${last}`, `${first[0]}${last}`, `${first}${last[0]}`, `${last}${first}`, `${last}${first[0]}`])
  if (parts.length === 1) return l === first && first.length >= 3
  return shapes.has(l) || (l === last && last.length >= 4)
}
// Beside the name is not enough for a department's mailbox (communications@ printed next to a director): the address must also
// carry something of the person - their surname or first name (three letters or more), or their initials (dmr@ for Dana M. Ruiz).
export function tiedToName(local: string, person: string): boolean {
  return readings(person).some(spellings => tiedTo(local, spellings))
}
function tiedTo(local: string, spellings: string[][]): boolean {
  const parts = spellings[0] ?? []
  const l = local.toLowerCase().split('+')[0].replace(/[^a-z]/g, '')
  if (parts.length < 2 || !l) return false
  if (carriesFullName(l, spellings)) return true
  const first = parts[0]!, last = parts[parts.length - 1]!
  if ((last.length >= 3 && l.includes(last)) || (first.length >= 3 && l.includes(first))) return true
  return l.length >= 2 && l.length <= 4 && l[0] === first[0] && l[l.length - 1] === last[0]
}
