// Which pages of a company's own website name its people: the team or staff page, the contact page and the about page.
// The buyer is named there far more often than on the page that first mentioned the company, so research opens them first.
// Until 2026-12-15 only English paths were recognised (/team, /contact, /about), so a Kraków or Porto company's /zespol,
// /kontakt, /o-nas, /equipa, /contactos or /quem-somos was never opened and its owner never found. These are the common
// path words in the languages dazl searches in. German /impressum and French /mentions-legales count as contact pages:
// the law there makes a business print its managing director and an email address on them.
//
// Returns 0 for a team or staff page, 1 for a contact page, 2 for an about page (the order research opens them in),
// and -1 for anything else. Only the path is read, never the host.

const fold = (t: string) => t.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/ß/g, 'ss').replace(/ł/g, 'l').replace(/ø/g, 'o').replace(/æ/g, 'ae').toLowerCase()

// A path segment's word that, on its own, makes the page a team or staff page.
const TEAM = new Set([
  'team', 'staff', 'people', 'leadership', 'management', 'directory',
  'zespol', 'kadra', // Polish
  'equipa', 'equipe', 'equipo', // Portuguese, French, Spanish
  'mitarbeiter', 'mitarbeitende', // German
  'squadra', // Italian
  'medewerkers', // Dutch
  'teamet', 'medarbetare', 'medarbejdere', 'ansatte', 'tiimi', // Nordic
  'tym', 'ekibimiz', // Czech, Turkish
])
// A word a contact page's path segment starts with (contact-us, contactos, kontakty, contatti, contactez-nous).
const CONTACT_START = /^(?:contact|kontakt|contat|contacter)/
const CONTACT = new Set(['impressum', 'yhteystiedot', 'iletisim'])
const CONTACT_PHRASES = ['mentions-legales', 'aviso-legal', 'note-legali']
// About pages: a word a segment starts with, or a phrase the whole segment is or opens with.
const ABOUT_START = /^(?:about|whoweare|apropos)/
const ABOUT = new Set(['sobre']) // Spanish and Portuguese: only when the whole segment is this word
const ABOUT_PHRASES = [
  'who-we-are', 'our-story',
  'o-nas', 'o-firmie', 'o-mnie', 'o-nama', // Polish, Croatian and Serbian
  'quem-somos', 'sobre-nos', 'sobre-a-empresa', // Portuguese
  'sobre-nosotros', 'nosotros', 'quienes-somos', // Spanish
  'a-propos', 'qui-sommes-nous', // French
  'ueber-uns', 'uber-uns', 'unternehmen', // German
  'chi-siamo', // Italian
  'over-ons', // Dutch
  'om-oss', 'om-os', 'meista', // Nordic
  'hakkimizda', // Turkish
]

function segments(pathname: string): string[] {
  let path = pathname
  try { path = decodeURIComponent(pathname) } catch { /* keep the raw path */ }
  return fold(path).split('/').map(s => s.replace(/\.(?:html?|php|aspx?)$/, '')).filter(Boolean)
}
const opens = (segment: string, phrase: string) => segment === phrase || segment.startsWith(phrase + '-') || segment.startsWith(phrase + '_')

export function peoplePageKind(pathname: string): number {
  let kind = -1
  for (const segment of segments(pathname)) {
    const words = segment.split(/[-_.]+/).filter(Boolean)
    const here = words.some(w => TEAM.has(w)) ? 0
      : words.some(w => CONTACT_START.test(w) || CONTACT.has(w)) || CONTACT_PHRASES.some(p => opens(segment, p)) ? 1
      : words.some(w => ABOUT_START.test(w)) || ABOUT.has(segment) || ABOUT_PHRASES.some(p => opens(segment, p)) ? 2
      : -1
    if (here >= 0 && (kind < 0 || here < kind)) kind = here
  }
  return kind
}

/** peoplePageKind for a full address (or a bare path). */
export function peoplePageKindOf(url: string): number {
  try { return peoplePageKind(new URL(url).pathname) } catch { return peoplePageKind(url) }
}
/** Whether a page's address is one of its website's team, contact or about pages. */
export const isPeoplePage = (url: string): boolean => peoplePageKindOf(url) >= 0
