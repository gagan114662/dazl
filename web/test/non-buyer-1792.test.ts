import test from 'node:test';
import assert from 'node:assert/strict';
import { isPublicSectorBody } from '../lib/non-buyer.ts';

test('recognizes public-sector bodies and preserves commercial buyers', () => {
  const cases: Array<{ name: string; input: Parameters<typeof isPublicSectorBody>[0]; expected: boolean }> = [
    { name: 'city', input: { company: 'City of Toronto' }, expected: true },
    { name: 'town', input: { company: 'Town of Oakville', domain: 'oakville.ca' }, expected: true },
    { name: 'county', input: { company: 'County of Fairfax' }, expected: true },
    { name: 'municipality', input: { company: 'Municipality of Halifax' }, expected: true },
    { name: 'regional municipality', input: { company: 'Regional Municipality of Halton' }, expected: true },
    { name: 'township', input: { company: 'Township of King' }, expected: true },
    { name: 'county suffix', input: { company: 'Prince Edward County' }, expected: true },
    { name: 'council suffix', input: { company: 'Newport City Council' }, expected: true },
    { name: 'multiword town without domain', input: { company: 'Town of Halton Hills' }, expected: true },
    { name: 'official city council', input: { company: 'City of Toronto Council' }, expected: true },
    { name: 'multiword civic name', input: { company: 'City of New Westminster', domain: 'newwestminster.ca' }, expected: true },
    // Lane PLACES (order J): a government host is read by general pattern (a gov / gouv / gob ... label, a .gov or .mil ending), never by a named
    // province. "ontario.ca" was on a two-entry list no other province, state or country was on. A ministry on "<region>.<country ending>" is now
    // held for EVERY region the place resolver has answered for (the test below); with nothing resolved the host label is an unknown word.
    { name: 'a ministry on a region-named host, nothing resolved', input: { company: 'Ministry of Education', domain: 'edu.ontario.ca' }, expected: false },
    { name: 'provincial government host by pattern', input: { company: 'Ministry of Education', domain: 'www2.gov.bc.ca' }, expected: true },
    { name: 'provincial government host by pattern (gouv)', input: { company: 'Ministry of Education', domain: 'education.gouv.qc.ca' }, expected: true },
    { name: 'federal government domain', input: { company: 'Government of Canada', domain: 'canada.ca' }, expected: true },
    { name: 'borough', input: { company: 'Borough of Queens' }, expected: true },
    { name: 'school board', input: { company: 'Toronto District School Board' }, expected: true },
    { name: 'school district', input: { company: 'North Valley School District' }, expected: true },
    { name: 'public schools', input: { company: 'Springfield Public Schools' }, expected: true },
    { name: 'department of', input: { company: 'Department of Transportation', domain: 'transport.gov' }, expected: true },
    { name: 'ministry of', input: { company: 'Ministry of Education', domain: 'education.gov.uk' }, expected: true },
    { name: 'public library', input: { company: 'Hamilton Public Library' }, expected: true },
    { name: 'public health', input: { company: 'Ottawa Public Health' }, expected: true },
    { name: 'police department', input: { company: 'Riverton Police Department' }, expected: true },
    { name: 'fire department', input: { company: 'Riverton Fire Department' }, expected: true },
    { name: 'housing authority', input: { company: 'Metro Housing Authority' }, expected: true },
    { name: 'transit authority', input: { company: 'Regional Transit Authority' }, expected: true },
    { name: '.gov domain', input: { company: 'Office of Civic Services', domain: 'agency.gov' }, expected: true },
    { name: '.gc.ca domain', input: { company: 'Canadian Public Office', domain: 'department.gc.ca' }, expected: true },
    { name: '.mil domain', input: { company: 'Defense Office', domain: 'army.mil' }, expected: true },
    { name: 'state of', input: { company: 'State of Oregon' }, expected: true },
    { name: 'province of', input: { company: 'Province of Ontario' }, expected: true },
    { name: 'village of', input: { company: 'Village of Westport' }, expected: true },
    { name: 'public agency', input: { company: 'Central Public Agency' }, expected: true },
    { name: 'public works', input: { company: 'City Public Works' }, expected: true },
    { name: 'government-targeted offer', input: { company: 'City of Toronto', offer: 'Our platform serves government agencies and municipalities.' }, expected: false },
    { name: 'public-sector procurement offer', input: { company: 'Public Health Office', offer: 'Built for public sector procurement.' }, expected: false },
    { name: 'govtech offer', input: { company: 'Town of Oakville', offer: 'Govtech software for SLED/public sector teams.' }, expected: false },
    { name: 'City of Dreams Bakery', input: { company: 'City of Dreams Bakery' }, expected: false },
    { name: 'City of Dreams Carpentry', input: { company: 'City of Dreams Carpentry' }, expected: false },
    { name: 'negated public-sector offer', input: { company: 'Northstar Analytics', offer: 'We do not sell to the public sector.' }, expected: false },
    { name: 'commercial school', input: { company: 'School District Consulting LLC' }, expected: false },
    { name: 'commercial library', input: { company: 'Public Library Software Inc.' }, expected: false },
    { name: 'lookalike domain', input: { company: 'Civic Solutions', domain: 'example.gov.com' }, expected: false },
    { name: 'Orange County Dental', input: { company: 'Orange County Dental' }, expected: false },
    { name: 'Ministry of Supply', input: { company: 'Ministry of Supply' }, expected: false },
    { name: 'State of Mind Coffee', input: { company: 'State of Mind Coffee' }, expected: false },
    { name: 'Village of Yorkville Dental', input: { company: 'Village of Yorkville Dental' }, expected: false },
    { name: 'Prince Edward County Winery', input: { company: 'Prince Edward County Winery' }, expected: false },
    { name: 'Department of Brand', input: { company: 'Department of Brand' }, expected: false },
    { name: 'Government of Tomorrow', input: { company: 'Government of Tomorrow' }, expected: false },
    { name: 'public audience excluded', input: { company: 'City of Toronto', offer: 'No public sector customers; we only sell to private companies.' }, expected: true },
    { name: 'unrelated exclusion', input: { company: 'City of Toronto', offer: 'We do not serve hospitals. Our platform serves government agencies.' }, expected: false },
    { name: 'municipal buyers targeted', input: { company: 'Town of Oakville', offer: 'Our platform is built for municipalities.' }, expected: false },
    { name: 'government domain with commercial wording', input: { company: 'Department of Education Software', domain: 'education.gov' }, expected: true },
    { name: 'ordinary business', input: { company: 'Northstar Analytics' }, expected: false },
  ];

  for (const { name, input, expected } of cases) {
    const result = isPublicSectorBody(input);
    assert.equal(result.nonBuyer, expected, name);
    assert.equal(typeof result.reason, 'string', `${name}: reason type`);
    assert.ok(result.reason.trim().length > 0, `${name}: reason must be non-empty`);
  }
});

test('hospitals and health authorities are public-sector bodies for private-sector offers', () => {
  const offer = 'Accounting software for private companies';
  for (const company of ['Hamilton General Hospital', 'North Valley Health Authority']) {
    assert.equal(isPublicSectorBody({ company, domain: 'hhsc.ca', offer }).nonBuyer, true, company);
    assert.equal(isPublicSectorBody({ company, offer: 'Software for public sector procurement' }).nonBuyer, false, company);
  }
  assert.equal(isPublicSectorBody({ company: 'North Valley Hospital Supplies', offer }).nonBuyer, false);
});

test('a bare hospital ending does not establish public-sector ownership', () => {
  for (const company of [
    'VCA Animal Hospital', 'Bloor Animal Hospital', 'Kingsway Animal Hospitals', 'Toronto Veterinary Hospital',
    'Pet Hospital', 'The Laptop Hospital', 'Phone Hospital', 'Doll Hospital', 'Shouldice Hospital Clinic',
  ]) {
    assert.equal(isPublicSectorBody({ company, domain: 'clinic.example' }).nonBuyer, false, company);
  }
  assert.equal(isPublicSectorBody({ company: 'Hamilton General Hospital', domain: 'hhsc.ca' }).nonBuyer, true);
  assert.equal(isPublicSectorBody({ company: 'Central Hospital', domain: 'health.gov' }).nonBuyer, true);
});

test('hospital and health network forms require clear institutional wording or a qualifying domain', () => {
  for (const company of ['Oakville Hospital', 'Sunnybrook Health Centre', 'Toronto Western Hospital', 'Mount Sinai Hospital', "St. Michael's Hospital", 'Credit Valley Hospital']) {
    assert.equal(isPublicSectorBody({ company }).nonBuyer, false, company);
  }
  for (const company of ['Hamilton Health Sciences', 'Cedar Health Network']) {
    assert.equal(isPublicSectorBody({ company }).nonBuyer, true, company);
  }
  for (const company of ['Oakville Hospital Clinic', 'Cedar Health Centre Dental', 'Valley Health Network Physio',
    'Cedar Hospital Medical Centre', 'Cedar Health Sciences Inc.', 'Cedar Health Network Ltd.', 'Oakville Hospital Corp.']) {
    assert.equal(isPublicSectorBody({ company }).nonBuyer, false, company);
  }
});

test('#1993: private hospitals and commercial hospital names stay eligible without ownership evidence', () => {
  for (const company of ['VCA Animal Hospital', 'Toronto Veterinary Hospital', 'Pet Hospital', 'The Laptop Hospital', 'Phone Hospital', 'Shouldice Hospital']) {
    assert.equal(isPublicSectorBody({ company }).nonBuyer, false, company);
  }
});

test('#1993: explicit institutional forms and government health domains stay held', () => {
  for (const company of ['Hamilton General Hospital', 'Westfield Regional Hospital', 'Westfield Health Sciences', 'Westfield Health Network', 'Westfield Health Services', 'Westfield Health Region', 'Westfield LHIN']) {
    assert.equal(isPublicSectorBody({ company }).nonBuyer, true, company);
  }
  for (const domain of ['hospital.on.ca', 'hospital.gc.ca', 'hospital.gov']) {
    assert.equal(isPublicSectorBody({ company: 'Westfield Hospital', domain }).nonBuyer, true, domain);
  }
});

// Lane PLACES (order J): government hosts by general pattern, in any country.
test('government hosts are read by general pattern in any country, never by a named province or country', () => {
  const held = ['service.gov.uk', 'ato.gov.au', 'saude.gov.br', 'education.gouv.fr', 'sat.gob.mx', 'mof.go.jp', 'kra.go.ke', 'ird.govt.nz', 'bmf.gv.at', 'dgi.gub.uy',
    'health.gov.on.ca', 'www2.gov.bc.ca', 'education.gouv.qc.ca', 'tax.ny.gov', 'army.mil', 'army.mil.br', 'department.gc.ca', 'india.gov.in', 'GOV.UK', 'https://www.service.gov.uk/path']
  for (const domain of held) assert.equal(isPublicSectorBody({ company: 'Office of Revenue Services', domain }).nonBuyer, true, domain)
  // a government-looking word that is not in the registry position is an ordinary company host
  const free = ['go.com', 'espn.go.com', 'mygov.com', 'gov.example.com', 'example.gov.com', 'governor.io', 'gouv.example.fr', 'gob.agency', 'thegov.co.uk', 'govt-forms.com', 'mil.example.org', 'ontario.ca', 'alberta.ca', 'bayern.de', 'acme.co.uk']
  for (const domain of free) assert.equal(isPublicSectorBody({ company: 'Office of Revenue Services', domain }).nonBuyer, false, domain)
})
test('"Government of <place>" on the host that carries that place name is the government, for any place', () => {
  for (const [company, domain] of [['Government of Canada', 'canada.ca'], ['Government of Alberta', 'www.alberta.ca'], ['Government of Bermuda', 'bermuda.bm'], ['Government of New Brunswick', 'new-brunswick.example']] as const)
    assert.equal(isPublicSectorBody({ company, domain }).nonBuyer, true, company)
  assert.equal(isPublicSectorBody({ company: 'Government of Canada', domain: 'acme.example' }).nonBuyer, false)
  assert.equal(isPublicSectorBody({ company: 'Government of Canada' }).nonBuyer, false)   // unchanged: the name alone still needs a host
})
test('a hospital on a regional registry host is public in any country, not only one province', () => {
  for (const domain of ['hospital.on.ca', 'hospital.qc.ca', 'hospital.nsw.au', 'hospital.tx.us']) assert.equal(isPublicSectorBody({ company: 'Westfield Hospital', domain }).nonBuyer, true, domain)
  // a commercial or academic registry label is not a region
  for (const domain of ['hospital.co.uk', 'hospital.com.au', 'hospital.co.nz', 'hospital.ac.uk', 'hospital.example']) assert.equal(isPublicSectorBody({ company: 'Westfield Hospital', domain }).nonBuyer, false, domain)
})

test('a ministry or department on "<region>.<country ending>" is a public body for any region the resolver knows, not for one named province', async () => {
  const { seedRecorded, resetGeo } = await import('./helpers/geo-fixture.ts')
  resetGeo()
  try {
    const held = (company: string, domain: string) => isPublicSectorBody({ company, domain }).nonBuyer
    assert.equal(held('Ministry of Education', 'edu.ontario.ca'), false, 'nothing resolved: an unknown word')
    seedRecorded(['Ontario', 'Victoria', 'Toronto'])
    assert.equal(held('Ministry of Education', 'edu.ontario.ca'), true)
    assert.equal(held('Department of Transport', 'transport.victoria.au'), true, 'another country, the same rule')
    assert.equal(held('Ministry of Education', 'edu.ontario.com'), false, 'not the country ending')
    assert.equal(held('Ministry of Education', 'edu.ontario.de'), false, 'another country\'s ending')
    assert.equal(held('Ministry of Education', 'edu.toronto.ca'), false, 'a city, not a region or a country')
    assert.equal(held('Ontario Tile Company', 'shop.ontario.ca'), false, 'only a ministry, department or government name reads the host this way')
    assert.equal(held('Ministry of Supply', 'ministryofsupply.com'), false)
  } finally { resetGeo() }
})
