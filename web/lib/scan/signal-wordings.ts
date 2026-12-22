// #2084: the ONE table of hiring wordings the targeting compiler reads outside its English grammar. No imports: client-safe.
//
// Each row is a whole clause (anchored at both ends, after trimming and collapsing spaces) in one language, and says which of two
// states it puts the clause in: the company is hiring, or it is not (denied, stopped, no longer, frozen). Group 1, when the row has
// one, is the role as the person wrote it. The reader (hiringSignalText, lib/scan/hiring-role-match.ts) walks the rows by rule and
// has no branch per language: adding a language is adding rows here.
//
// Rules the reader keeps for every row alike:
//   - a clause that matches ANY not_hiring row is never read as hiring, even when its role cannot be read;
//   - a role is read only when it ends in a job-title noun and holds none of ROLE_BREAKERS (a further negation, "only", "more", a list);
//   - a clause no row reads is left exactly as written. It is never guessed at: the scan outcome names it (signalReadings,
//     lib/scan/targeting.ts) and the search's own model still receives the request word for word.
// A row with no group states the event for any role: a lifted hiring freeze is hiring again, a freeze is not hiring.
// Two kinds of clause are deliberately given no row, in any language, because main's reviewed behaviour is that they stay editable
// (test/signal-preview.test.ts): a denial that names no role ("Nous ne recrutons plus"), and a "no longer" adverb beside a role
// ("... keine SDRs mehr ein"). A stopped statement with its own verb ("a cessé de recruter des SDR") is read as not hiring.
export type WordingState = 'hiring' | 'not_hiring'
// asOnMain: the row is one main already read before #2084. It is kept byte for byte and judged by the role test main applied, so a
// wording main compiled still compiles to the same plan (pinned in test/non-english-signals-2084.test.ts).
export interface WordingRow { lang: string; state: WordingState; re: RegExp; asOnMain?: true }

export const HIRING_WORDINGS: readonly WordingRow[] = [
  // en: the one English row the reader had before #2084 (it rewrites to itself; the English grammar reads the rest)
  { lang: 'en', state: 'not_hiring', re: /^not hiring (.+)$/iu, asOnMain: true },

  // de
  { lang: 'de', state: 'not_hiring', re: /^wir stellen (?:kein(?:e|en)?|nicht) (.+) ein$/iu, asOnMain: true },
  { lang: 'de', state: 'not_hiring', re: /^(?:stellt|stellen) (?:kein(?:e|en)?|nicht) (.+) ein$/iu },
  { lang: 'de', state: 'not_hiring', re: /^(?:hat|haben) aufgehört,? (.+) einzustellen$/iu },
  { lang: 'de', state: 'not_hiring', re: /^einstellungsstopp$/iu },
  { lang: 'de', state: 'hiring', re: /^wir stellen (.+) ein$/iu, asOnMain: true },
  { lang: 'de', state: 'hiring', re: /^(?:stellt|stellen) (.+) ein$/iu },
  { lang: 'de', state: 'hiring', re: /^(?:wir stellen|stellt|stellen) ein$/iu },
  { lang: 'de', state: 'hiring', re: /^einstellungsstopp (?:(?:ist|wurde) )?(?:aufgehoben|beendet)$/iu },

  // fr
  { lang: 'fr', state: 'not_hiring', re: /^nous ne recrutons pas (?:de |d[’'])(.+)$/iu, asOnMain: true },
  { lang: 'fr', state: 'not_hiring', re: /^(?:nous )?ne (?:recrute|recrutent|recrutons|embauche|embauchent|embauchons) pas (?:de |d[’'])(.+)$/iu },
  { lang: 'fr', state: 'not_hiring', re: /^(?:a|ont|avons) (?:arrêté|cessé) de (?:recruter|embaucher) (?:des |de |d[’'])(.+)$/iu },
  { lang: 'fr', state: 'not_hiring', re: /^gel des (?:embauches|recrutements)$/iu },
  { lang: 'fr', state: 'hiring', re: /^nous recrutons (?:des |un |une )?(.+)$/iu, asOnMain: true },
  { lang: 'fr', state: 'hiring', re: /^(?:recrute|recrutent|embauche|embauchent|nous embauchons) (?:des |un |une )?(.+)$/iu },
  { lang: 'fr', state: 'hiring', re: /^(?:gel des (?:embauches|recrutements) levé|levée du gel des (?:embauches|recrutements))$/iu },

  // es
  { lang: 'es', state: 'not_hiring', re: /^no (?:buscamos|contratamos) (.+)$/iu, asOnMain: true },
  { lang: 'es', state: 'not_hiring', re: /^no (?:(?:est[áa]n?|estamos) contratando|contratan?) (.+)$/iu },
  { lang: 'es', state: 'not_hiring', re: /^(?:dej[óo]|dejaron|dejamos) de contratar (.+)$/iu },
  { lang: 'es', state: 'not_hiring', re: /^congelaci[óo]n de (?:las )?contrataciones$/iu },
  { lang: 'es', state: 'hiring', re: /^(?:buscamos|contratamos) (.+)$/iu, asOnMain: true },
  { lang: 'es', state: 'hiring', re: /^(?:(?:est[áa]n?|estamos) )?contratando (.+)$/iu },
  { lang: 'es', state: 'hiring', re: /^(?:(?:est[áa]n?|estamos) )?contratando$/iu },
  { lang: 'es', state: 'hiring', re: /^(?:congelaci[óo]n de (?:las )?contrataciones levantada|(?:se )?levant[óo] la congelaci[óo]n de (?:las )?contrataciones)$/iu },

  // ja
  { lang: 'ja', state: 'not_hiring', re: /^(.+?)(?:を|は)(?:採用|募集)(?:していない|していません)$/iu },
  { lang: 'ja', state: 'not_hiring', re: /^(.+?)の(?:採用|募集)を(?:停止|中止|終了|凍結)(?:した|しました|中)?$/iu },
  { lang: 'ja', state: 'not_hiring', re: /^採用(?:凍結|停止)中?$/iu },
  { lang: 'ja', state: 'hiring', re: /^(.+?)(?:を|の)?(?:採用|募集)(?:中|しています|している)$/iu },
  { lang: 'ja', state: 'hiring', re: /^採用凍結(?:を|の)?解除(?:した|しました)?$/iu },
]

// Words that, inside what a row took for the role, show the clause says more than the row reads (a second negation, a limit, a list).
// Such a clause is left unread. One list for every language, beside the table.
export const ROLE_BREAKERS = /\b(?:kein\w*|nicht|und|oder|nur|mehr|plus|pas|ne|ni|et|ou|y|o|no|solo|sin|and|or|not)\b/iu
// What else, inside the role, shows the clause is not "hiring <role>": hardly / rarely / fewer / never / almost (a shrinking or
// all-but-denied statement), and except / instead of / rather than / but (the role is named to leave it out or to correct it). The
// Japanese markers stand between words with no space, so they are matched wherever they occur: 以外 / を除 (except), ではなく / じゃなく
// (not ... but), と / や / ・ / 、 (a list). Applied to every row added since #2084. The rows main already had keep main's test
// alone, so what main compiled is unchanged; that those rows still read "<hardly> <role>" or "<all except> <role>" as hiring is
// main's behaviour and is listed as open on #2084.
export const ROLE_LIMITERS = /(?<![\p{L}])(?:kaum|noch|selten|wenig\w*|nie|niemals|fast|außer|ausser|ausgenommen|statt|anstatt|anstelle|sondern|apenas|casi|rara|raramente|menos|poc[oa]s?|nunca|jamás|excepto|salvo|sino|vez|lugar|guère|peu|moins|rarement|presque|jamais|aucune?|sauf|hormis|excepté|lieu|plutôt|mais|hardly|barely|rarely|fewer|never|except|instead|rather|than|but)(?![\p{L}])|以外|を除|ではなく|じゃなく|でなく|と|や|・|、/iu
// A role a row added since #2084 reads is written in Latin letters only (words, hyphens, single spaces). The title test
// (endsInTitleNoun) knows English title nouns, and beside text in another script it cannot tell what surrounds the noun
// ("SDR以外" is "anyone but SDRs"), so such a clause is left unread.
export const ROLE_LATIN = /^[\p{Script=Latin}][\p{Script=Latin}-]*(?: [\p{Script=Latin}][\p{Script=Latin}-]*)*$/u

// #2084: how one saved buying-signal wording was read (signalReadings, lib/scan/targeting.ts). The types live here, with no
// import, so the scan outcome (lib/scan/scan-outcome.ts, loaded by client components) can carry readings without the compiler.
export type SignalPath = 'grammar' | 'wording_table' | 'search_model' | 'unread'
export interface SignalReading { text: string; path: SignalPath; negated: boolean | null; note?: string }

export function reviewedSignalOutcome(readings: SignalReading[], reviewed: boolean): SignalReading[] {
  if (!reviewed) return readings
  return readings.map(reading => reading.path === 'unread'
    ? { ...reading, note: `“${reading.text}”: this wording was not turned into a condition dazl independently checks. Review it against the search results.` }
    : reading)
}

export interface WordingMatch { state: WordingState; role: string | null }
// What the table says about one clause: null when no row reads it. `roleOk` is the caller's test of a job title.
// addedOnly: read with the rows added since #2084 alone, and not at all when a row main had matches the clause. For text main
// never took as a clause of its own (hiringSignalText's sub-clauses), so that what main returned for it stays what is returned.
export function readHiringWording(clause: string, roleOk: (role: string) => boolean, addedOnly = false): WordingMatch | null {
  const line = clause.trim().replace(/\s+/g, ' ')
  if (addedOnly && HIRING_WORDINGS.some(row => row.asOnMain && row.re.test(line))) return null
  const tryRows = (state: WordingState): { matched: boolean; hit: WordingMatch | null } => {
    let matched = false
    for (const row of HIRING_WORDINGS) {
      if (row.state !== state || (addedOnly && row.asOnMain)) continue
      const m = row.re.exec(line)
      if (!m) continue
      matched = true
      const role = m[1]
      if (role === undefined) return { matched, hit: { state, role: null } }
      if (roleOk(role) && !ROLE_BREAKERS.test(role) && (row.asOnMain || (ROLE_LATIN.test(role) && !ROLE_LIMITERS.test(role)))) return { matched, hit: { state, role } }
    }
    return { matched, hit: null }
  }
  const denied = tryRows('not_hiring')
  if (denied.matched) return denied.hit   // a denial whose role cannot be read is unread, never the hiring statement inside it
  return tryRows('hiring').hit
}
