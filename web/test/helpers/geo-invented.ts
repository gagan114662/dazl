// Places that do not exist, written the way the map service answers (test/helpers/geo-fixture.ts explains the recordings). A general
// place rule must work for a town nobody ever listed, so these tests ask about towns nobody COULD have listed: made-up names in real
// countries on five continents, each with the levels the map would list above it, a box and a centre. `INVENTED` maps a query to the
// rows the service would answer; hand it to seedPlaces / fixtureFetch as `extra`.
type Row = Record<string, unknown>
interface Spec { name: string; type: string; lat: number; lon: number; half?: number; address: Record<string, string>; importance?: number; population?: number; names?: Record<string, string> }
export const row = (o: Spec): Row => {
  const h = o.half ?? 0.05
  return {
    lat: String(o.lat), lon: String(o.lon), category: 'boundary', type: 'administrative', importance: o.importance ?? 0.55, addresstype: o.type, name: o.name,
    display_name: [o.name, ...Object.entries(o.address).filter(([k, v]) => k !== 'country_code' && !k.startsWith('ISO') && v !== o.name).map(([, v]) => v)].join(', '),
    boundingbox: [o.lat - h, o.lat + h, o.lon - h, o.lon + h].map(n => n.toFixed(3)),
    extratags: o.population ? { population: String(o.population) } : {}, address: o.address, namedetails: o.names ?? {},
  }
}
const KE = { country: 'Kenya', country_code: 'ke' }, PE = { country: 'Peru', country_code: 'pe' }, NZ = { country: 'New Zealand', country_code: 'nz' }
const EE = { country: 'Estonia', country_code: 'ee' }, US = { country: 'United States', country_code: 'us' }, CA = { country: 'Canada', country_code: 'ca' }
const AU = { country: 'Australia', country_code: 'au' }, IN = { country: 'India', country_code: 'in' }
const TX = { state: 'Texas', 'ISO3166-2-lvl4': 'US-TX', ...US }, OH = { state: 'Ohio', 'ISO3166-2-lvl4': 'US-OH', ...US }, ON = { state: 'Ontario', 'ISO3166-2-lvl4': 'CA-ON', ...CA }

// ---- Africa: a city, a district of it, a district the map gives no city for, and the next town along ----
const zarumbe = row({ name: 'Zarumbe', type: 'city', lat: -1.3, lon: 36.8, half: 0.1, population: 410_000, address: { city: 'Zarumbe', county: 'Vorani County', state: 'Vorani', 'ISO3166-2-lvl4': 'KE-90', ...KE } })
const oldQuay = row({ name: 'Old Quay', type: 'suburb', lat: -1.31, lon: 36.82, half: 0.01, importance: 0.3, address: { suburb: 'Old Quay', city: 'Zarumbe', county: 'Vorani County', state: 'Vorani', 'ISO3166-2-lvl4': 'KE-90', ...KE } })
const kisimaYard = row({ name: 'Kisima Yard', type: 'neighbourhood', lat: -1.28, lon: 36.79, half: 0.005, importance: 0.2, address: { neighbourhood: 'Kisima Yard', county: 'Vorani County', state: 'Vorani', 'ISO3166-2-lvl4': 'KE-90', ...KE } })
const farMarket = row({ name: 'Far Market', type: 'neighbourhood', lat: -1.9, lon: 37.6, half: 0.005, importance: 0.2, address: { neighbourhood: 'Far Market', county: 'Vorani County', state: 'Vorani', 'ISO3166-2-lvl4': 'KE-90', ...KE } })
const mirembo = row({ name: 'Mirembo', type: 'town', lat: -1.45, lon: 36.95, half: 0.05, population: 64_000, address: { town: 'Mirembo', county: 'Vorani County', state: 'Vorani', 'ISO3166-2-lvl4': 'KE-90', ...KE } })
const miremboGate = row({ name: 'Mirembo Gate', type: 'suburb', lat: -1.44, lon: 36.94, half: 0.01, importance: 0.3, address: { suburb: 'Mirembo Gate', town: 'Mirembo', county: 'Vorani County', state: 'Vorani', 'ISO3166-2-lvl4': 'KE-90', ...KE } })
const voraniCounty = row({ name: 'Vorani County', type: 'county', lat: -1.4, lon: 36.9, half: 0.6, importance: 0.5, address: { county: 'Vorani County', state: 'Vorani', 'ISO3166-2-lvl4': 'KE-90', ...KE } })
// ---- South America: a city with an older name the map still records, a district, another city of the same region ----
const quillavista = row({ name: 'Quillavista', type: 'city', lat: -13.5, lon: -71.9, half: 0.08, population: 230_000, address: { city: 'Quillavista', state: 'Sur Alto', 'ISO3166-2-lvl4': 'PE-90', ...PE }, names: { old_name: 'Villa del Quillay' } })
const barrioLunero = row({ name: 'Barrio Lunero', type: 'suburb', lat: -13.51, lon: -71.91, half: 0.01, importance: 0.3, address: { suburb: 'Barrio Lunero', city: 'Quillavista', state: 'Sur Alto', 'ISO3166-2-lvl4': 'PE-90', ...PE } })
const pampaRoja = row({ name: 'Pampa Roja', type: 'city', lat: -14.2, lon: -72.6, half: 0.06, population: 88_000, address: { city: 'Pampa Roja', state: 'Sur Alto', 'ISO3166-2-lvl4': 'PE-90', ...PE } })
// ---- Oceania and Europe: one small town each ----
const tarawhiti = row({ name: 'Tarawhiti', type: 'town', lat: -39.1, lon: 175.4, half: 0.04, population: 12_400, address: { town: 'Tarawhiti', state: 'Manawatu-Whanganui', 'ISO3166-2-lvl4': 'NZ-MWT', ...NZ } })
const ngaioFlat = row({ name: 'Ngaio Flat', type: 'suburb', lat: -39.11, lon: 175.41, half: 0.01, importance: 0.25, address: { suburb: 'Ngaio Flat', town: 'Tarawhiti', state: 'Manawatu-Whanganui', 'ISO3166-2-lvl4': 'NZ-MWT', ...NZ } })
const kivilinn = row({ name: 'Kivilinn', type: 'town', lat: 58.6, lon: 25.3, half: 0.04, population: 9_800, address: { town: 'Kivilinn', county: 'Lume County', ...EE } })
const soovalla = row({ name: 'Soovalla', type: 'town', lat: 58.9, lon: 26.1, half: 0.04, population: 7_300, address: { town: 'Soovalla', county: 'Lume County', ...EE } })
// ---- Asia: two cities of one country, far apart ----
const koramandal = row({ name: 'Koramandal', type: 'city', lat: 12.2, lon: 78.4, half: 0.1, population: 1_900_000, importance: 0.62, address: { city: 'Koramandal', state: 'Tamil Nadu', 'ISO3166-2-lvl4': 'IN-TN', ...IN }, names: { old_name: 'Koromandel' } })
const vellanur = row({ name: 'Vellanur', type: 'city', lat: 17.9, lon: 75.1, half: 0.1, population: 2_600_000, importance: 0.64, address: { city: 'Vellanur', state: 'Maharashtra', 'ISO3166-2-lvl4': 'IN-MH', ...IN } })
// ---- one name, two places of about the same size in two regions of one country; and one name in two countries, one far the larger ----
const brackwaterTx = row({ name: 'Brackwater', type: 'city', lat: 31.2, lon: -97.4, half: 0.08, population: 152_000, importance: 0.56, address: { city: 'Brackwater', county: 'Pell County', ...TX } })
const brackwaterOh = row({ name: 'Brackwater', type: 'city', lat: 40.3, lon: -82.6, half: 0.08, population: 139_000, importance: 0.55, address: { city: 'Brackwater', county: 'Dray County', ...OH } })
const pinegate = row({ name: 'Pinegate', type: 'suburb', lat: 31.21, lon: -97.41, half: 0.01, importance: 0.3, address: { suburb: 'Pinegate', city: 'Brackwater', county: 'Pell County', ...TX } })
const hollowmere = row({ name: 'Hollowmere', type: 'town', lat: 31.9, lon: -98.3, half: 0.04, population: 21_000, address: { town: 'Hollowmere', county: 'Asher County', ...TX } })
const tessmereOn = row({ name: 'Tessmere', type: 'city', lat: 44.1, lon: -79.2, half: 0.1, population: 640_000, importance: 0.63, address: { city: 'Tessmere', county: 'Marl Region', ...ON } })
const tessmereAu = row({ name: 'Tessmere', type: 'village', lat: -37.2, lon: 144.1, half: 0.02, population: 900, importance: 0.31, address: { village: 'Tessmere', state: 'Victoria', 'ISO3166-2-lvl4': 'AU-VIC', ...AU } })
// ---- a city that carries the name of its own state ----
const santaLumen = row({ name: 'Santa Lumen', type: 'city', lat: 33.4, lon: -111.9, half: 0.1, population: 480_000, importance: 0.6, address: { city: 'Santa Lumen', state: 'Santa Lumen', 'ISO3166-2-lvl4': 'US-ZZ', ...US } })

export const INVENTED: Record<string, Row[]> = {
  Zarumbe: [zarumbe], 'Old Quay': [oldQuay], 'Kisima Yard': [kisimaYard], 'Far Market': [farMarket], Mirembo: [mirembo], 'Mirembo Gate': [miremboGate], 'Vorani County': [voraniCounty],
  Quillavista: [quillavista], 'Villa del Quillay': [quillavista], 'Barrio Lunero': [barrioLunero], 'Pampa Roja': [pampaRoja],
  Tarawhiti: [tarawhiti], 'Ngaio Flat': [ngaioFlat], Kivilinn: [kivilinn], Soovalla: [soovalla],
  Koramandal: [koramandal], Koromandel: [koramandal], Vellanur: [vellanur],
  Brackwater: [brackwaterTx, brackwaterOh], 'Brackwater, Texas': [brackwaterTx], 'Brackwater, TX': [brackwaterTx], 'Brackwater, Ohio': [brackwaterOh], 'Brackwater, OH': [brackwaterOh],
  Pinegate: [pinegate], 'Pinegate, TX': [pinegate], Hollowmere: [hollowmere], 'Hollowmere, TX': [hollowmere],
  Tessmere: [tessmereOn, tessmereAu], 'Tessmere, Ontario': [tessmereOn], 'Tessmere, Canada': [tessmereOn], 'Tessmere, Australia': [tessmereAu],
  'Santa Lumen': [santaLumen],
}
export const INVENTED_PLACES = Object.keys(INVENTED)
