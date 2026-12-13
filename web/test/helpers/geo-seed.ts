// Side-effect import for tests written when product code carried its own list of cities. That list is gone (lane PLACES): a city is known
// only once the place resolver has answered for it, which a live scan does before it reads anything (primeRequestPlaces). Importing this
// file puts the recorded map answers (test/fixtures/geo/nominatim-search.json) in the in-process registry, so the test runs as a scan
// that has already resolved its places. Nothing is requested.
import { seedAllRecorded } from './geo-fixture.ts'
seedAllRecorded()
