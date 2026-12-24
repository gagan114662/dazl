// Regenerates lib/scan/city-names-data.ts from GeoNames (geonames.org, CC BY 4.0; no key, no cost):
//   curl -O https://download.geonames.org/export/dump/cities15000.zip && unzip cities15000.zip
//   curl -O https://download.geonames.org/export/dump/alternateNamesV2.zip && unzip alternateNamesV2.zip alternateNamesV2.txt
//   curl -O https://download.geonames.org/export/dump/countryInfo.txt
//   curl -O https://download.geonames.org/export/dump/admin1CodesASCII.txt
//   node --experimental-strip-types scripts/gen-city-names.mts cities15000.txt alternateNamesV2.txt countryInfo.txt admin1CodesASCII.txt lib/scan/city-names-data.ts
// One row per city of 15,000 or more people that has another name a page may write for it: the name in a language of the city's
// own country, or in English where English is not spoken there. Colloquial names, codes, non-Latin scripts and short forms of the
// city's own name are left out, and so is a name that another city of the same country carries, or one a tenth this size or more.
// Only cities of 15,000 or more are compared, so a smaller town may share a kept name. Each name also says whether it identifies
// the city on its own (see city-names.ts).
import { createReadStream, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { regionOf, resolveSegment } from '../lib/scan/countries.ts'
import { foldPlaceName as fold } from '../lib/scan/city-names.ts'

// The output path is an argument, not a shell redirect: city-names.ts imports the data file this replaces, so it must stay whole until the end.
const [citiesPath, altPath, countryPath, admin1Path, outPath] = process.argv.slice(2)
const latin = (f: string, min: number) => /^[a-z][a-z ]*[a-z]$/.test(f) && f.length >= min && f.split(' ').length <= 4

const languages = new Map<string, Set<string>>()
for (const line of readFileSync(countryPath, 'utf8').split('\n')) {
  if (line.startsWith('#')) continue
  const c = line.split('\t'); if (c.length > 15) languages.set(c[0], new Set(c[15].split(',').map(x => x.split('-')[0].trim()).filter(Boolean)))
}
const admin1 = new Map<string, string>()
for (const line of readFileSync(admin1Path, 'utf8').split('\n')) { const c = line.split('\t'); if (c.length > 2) admin1.set(c[0], c[2]) }

interface City { id: string; name: string; ascii: string; cc: string; admin1: string; pop: number }
const cities = new Map<string, City>()
// Every city that carries a folded name, in any language or script GeoNames lists: the rivals a name is checked against.
const owners = new Map<string, Set<string>>()
const own = (name: string, id: string) => { const f = fold(name); if (!f) return; const s = owners.get(f) ?? new Set(); s.add(id); owners.set(f, s) }
for (const line of readFileSync(citiesPath, 'utf8').split('\n')) {
  const c = line.split('\t'); if (c.length < 15) continue
  cities.set(c[0], { id: c[0], name: c[1], ascii: c[2], cc: c[8], admin1: admin1.get(`${c[8]}.${c[10]}`) ?? '', pop: Number(c[14]) })
  for (const n of [c[1], c[2], ...c[3].split(',')]) own(n, c[0])
}

const extra = new Map<string, Map<string, string>>()   // city id -> folded name -> the name as written
const lines = createInterface({ input: createReadStream(altPath), crlfDelay: Infinity })
for await (const line of lines) {
  const c = line.split('\t'); if (c.length < 8) continue
  const city = cities.get(c[1]); if (!city) continue
  const written = c[3].trim()
  own(written, city.id)
  if (c[6] === '1') continue                                                   // colloquial ("Big Apple")
  // An English name is kept only where English is not the country's own language: there it is the exonym (Munich, Turin). Where
  // English is spoken, the city's main name is already English and another English one is a nickname, short form or district.
  const english = languages.get(city.cc)?.has('en')
  if (!(c[2] === 'en' ? !english : languages.get(city.cc)?.has(c[2]))) continue // also excludes the code "languages" (iata, post, link, abbr ...)
  if (!/^\p{Lu}/u.test(written) || /^[\p{Lu}\d.\- ]+$/u.test(written)) continue  // GeoNames' lower-case entries are machine transliterations; all capitals is a code
  const f = fold(written)
  if (!latin(f, 4) || resolveSegment(written, true) || regionOf(written)) continue // a country or region name is never a city's other name
  const m = extra.get(city.id) ?? new Map<string, string>(); if (!m.has(f)) m.set(f, written); extra.set(city.id, m)
}

// The largest population among the other cities carrying this folded name, everywhere and in the city's own country.
const rivals = (f: string, city: City) => {
  let anywhere = 0, inCountry = 0
  for (const id of owners.get(f) ?? []) {
    if (id === city.id) continue
    const r = cities.get(id)!
    anywhere = Math.max(anywhere, r.pop); if (r.cc === city.cc) inCountry = Math.max(inCountry, r.pop)
  }
  return { anywhere, inCountry }
}
const rows: string[] = []
for (const [id, names] of extra) {
  const city = cities.get(id)!
  const ownNames = [...new Set([city.name, city.ascii].map(n => [fold(n), n] as const).filter(([f]) => latin(f, 3)).map(([f]) => f))]
  // Another name stays only when no other city of the same country carries it and every other city carrying it is a tenth of this
  // one's size or less; a name that only repeats one already kept inside longer words ("Lungsod ng Roma") adds nothing.
  // A name made only of words of the city's own name ("Bury St" for Bury St Edmunds) is a truncation that streets and smaller places share.
  const truncated = (f: string) => ownNames.some(o => f.split(' ').every(w => o.split(' ').includes(w)))
  const kept = [...names.keys()].filter(f => !ownNames.includes(f) && !truncated(f) && (() => { const r = rivals(f, city); return r.inCountry === 0 && r.anywhere * 10 <= city.pop })())
  const lean = kept.filter(f => ![...ownNames, ...kept].some(o => o !== f && ` ${f} `.includes(` ${o} `)))
  if (!lean.length) continue
  // Marks: none = names this city on its own; ~ = names it only when the request also gives its country; - = never names it alone.
  const mark = (f: string) => { const r = rivals(f, city); return r.anywhere * 3 <= city.pop ? '' : r.inCountry * 3 <= city.pop ? '~' : '-' }
  const writtenOf = (f: string) => names.get(f) ?? (fold(city.name) === f ? city.name : city.ascii)
  rows.push(`${city.cc}|${city.admin1}|${[...ownNames, ...lean].map(f => `${mark(f)}${writtenOf(f)}`).join(';')}`)
}
rows.sort((a, b) => a.localeCompare(b))
writeFileSync(outPath, `// GENERATED by scripts/gen-city-names.mts from GeoNames (geonames.org, CC BY 4.0): cities15000, alternateNamesV2,
// countryInfo and admin1CodesASCII. Do not edit by hand. ${rows.length} cities. Read by lib/scan/city-names.ts.
// Row: country code | first-level region | names, each marked: none = names this city on its own; ~ = only with its country; - = never alone.
export const CITY_NAMES: readonly string[] = [
${rows.map(x => `  ${JSON.stringify(x)},`).join('\n')}
]
`)
