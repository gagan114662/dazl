import { knownPlace } from './geo/place-registry.ts';
const INSTITUTION_FORMS = new Set([
  'school board', 'school district', 'public schools', 'public library', 'public health', 'health authority',
  'police department', 'fire department', 'public agency', 'housing authority', 'transit authority', 'public works',
]);

const PUBLIC_HEALTH_FORMS = new Set(['health sciences', 'health network', 'health services', 'health region']);
const PUBLIC_HOSPITAL_MODIFIERS = new Set(['general', 'regional', 'memorial', 'district', 'university', 'public']);
const COMMERCIAL_HOSPITAL_WORDS = new Set(['animal', 'veterinary', 'vet', 'pet', 'laptop', 'phone', 'computer', 'doll', 'teddy', 'toy', 'private']);

export function isPublicSectorBody(input: {
  company: string;
  domain?: string | null;
  offer?: string | null;
}): { nonBuyer: boolean; reason: string } {
  const company = input.company.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const domain = hostname(input.domain);
  const offerClauses = (input.offer ?? '').toLowerCase().split(/[.!?;\n]+/);

  const governmentOffer = /\bserves? government agencies\b|\b(?:serves?|for) (?:municipalities|(?:local|state|federal) governments?)\b|\bserves? public schools\b|\bpublic sector procurement\b|\bgovtech\b|\bsled\b|\bpublic sector\b/;
  const negation = /\b(?:not|never|don t|do not|no|isn t|aren t|doesn t|won t|exclud(?:e|es|ing))\b/;
  const offerTargetsGovernment = offerClauses.some(clause => {
    const words = clause.replace(/[^a-z0-9]+/g, ' ').trim();
    return governmentOffer.test(words) && !governmentOfferMatchesNegated(words, governmentOffer, negation);
  });
  if (offerTargetsGovernment) {
    return { nonBuyer: false, reason: 'The offer is explicitly aimed at government or public-sector buyers.' };
  }

  const words = company.split(' ');
  const first = words[0];
  const governmentOf = company.match(/^government of (.+)$/)?.[1].replace(/ /g, '') ?? '';
  // "Government of <place>" on the host that carries that place's own name (any place, any ending).
  const ownNameHost = governmentOf.length >= 3 && domain.split('.').some(label => label.replace(/-/g, '') === governmentOf);
  const requiresGovernmentDomain = first === 'ministry' || first === 'department' || first === 'government';
  // A ministry, department or government on the host named after a region or a country, under that country's own ending ("<region>.<cc>"):
  // which names are regions and countries is the place resolver's answer (lib/geo/place-registry.ts), for any country; none is listed here.
  const regionHost = requiresGovernmentDomain && regionNamedHost(domain);
  const govDomain = governmentHost(domain) || ownNameHost || regionHost;
  const civicName = company.match(/^(?:regional municipality|town|city|county|township|village|municipality|region|province|state|district|borough) of (.+)$/);
  const place = civicName?.[1] ?? '';
  // Ambiguous multiword names need civic wording, a geographic ending, or a matching site.
  const civicPlace = /^[a-z0-9]+$/.test(place) ||
    /^.+ (?:bay|creek|falls|harbour|harbor|heights|hills|island|lake|mountain|rapids|river|springs|valley)$/.test(place) ||
    (place.includes(' ') && domain.replace(/^www\./, '').split('.')[0].replace(/-/g, '') === place.replace(/ /g, ''));
  const last = words.at(-1);
  const lastTwo = words.slice(-2).join(' ');
  const council = (first === 'city' || first === 'town') && words[1] === 'of' && words.length >= 4 && last === 'council';
  const localGovernment = first !== 'the' && words.length > 1 && (
    last === 'county' || last === 'township' || (words.length > 2 && (lastTwo === 'city council' || lastTwo === 'town council'))
  );
  const hospital = (last === 'hospital' || last === 'hospitals') && !words.some(word => COMMERCIAL_HOSPITAL_WORDS.has(word));
  const hospitalModifier = words.at(-2) ?? '';
  const publicHospital = hospital && (PUBLIC_HOSPITAL_MODIFIERS.has(hospitalModifier) || words.slice(-3, -1).join(' ') === 'children s');
  const provincialHealthDomain = hospital && regionalRegistryHost(domain);
  const namedBody = civicPlace || council || localGovernment || INSTITUTION_FORMS.has(lastTwo) ||
    PUBLIC_HEALTH_FORMS.has(lastTwo) || last === 'lhin' || publicHospital;

  if (govDomain || provincialHealthDomain || (namedBody && !requiresGovernmentDomain)) {
    return { nonBuyer: true, reason: govDomain || provincialHealthDomain ? 'The domain identifies a government or public-sector organization.' : 'The organization name identifies a government or public-sector body.' };
  }
  return { nonBuyer: false, reason: 'No clear public-sector identity was found.' };
}

// Government hosts by general pattern, in any country: a government label in the REGISTRY part of the name, that is, with nothing after it
// but two-letter labels (a country code, or a region code and a country code): "agency.gov", "service.gov.uk", "education.gouv.fr",
// "sat.gob.mx", "mof.go.jp", "ird.govt.nz", "health.gov.on.ca", "army.mil.br". No province, state or country is named. A label that only looks
// official but sits in the company's own part of the name ("gov.example.com", "example.gov.com", "go.com") is an ordinary host.
const GOVERNMENT_LABELS = new Set(['gov', 'gouv', 'gob', 'govt', 'government', 'go', 'gv', 'gub', 'gc', 'mil']);
// Short labels that are also ordinary names: a government marker only beneath somebody's own label ("mof.go.jp"), never as the name itself.
const NEVER_LEFTMOST = new Set(['go', 'gv', 'gub', 'gc', 'mil']);
function governmentHost(host: string): boolean {
  const labels = host.toLowerCase().split('.');
  if (labels.length < 2) return false;
  return labels.some((label, i) => GOVERNMENT_LABELS.has(label) && !(i === 0 && NEVER_LEFTMOST.has(label)) &&
    labels.slice(i + 1).every(rest => /^[a-z]{2}$/.test(rest)));
}
// A host registered beneath a REGION of a country ("<name>.<region>.<country code>"): registries reserve those for bodies of that region.
// The second-level label is a region when it is short and not one of the labels registries use for a KIND of registrant.
const REGISTRANT_KIND_LABELS = new Set(['co', 'com', 'ac', 'or', 'org', 'ne', 'net', 'ed', 'edu', 'go', 'gov', 'gv', 'ad', 'lg', 'gr', 'ltd', 'plc', 'sch', 'nom', 'biz', 'mil', 'int', 'me', 'id', 'asn', 'res', 'inf', 'pro', 'art', 'web', 'nhs', 'in']);
function regionalRegistryHost(host: string): boolean {
  const m = /(?:^|\.)[a-z0-9-]+\.([a-z]{2,3})\.[a-z]{2}$/.exec(host.toLowerCase());
  return !!m && !REGISTRANT_KIND_LABELS.has(m[1]);
}

// The label a host is registered under when its ending is a country code ("edu.<label>.<cc>"), and that country (ISO code).
// The one ending that is not its country's ISO code is data.
const ISO_OF_ENDING: Record<string, string> = { uk: 'GB' };
export function countryHostLabel(domain: string | null | undefined): { label: string; country: string } | null {
  const labels = hostname(domain).toLowerCase().split('.');
  const ending = labels.at(-1) ?? '';
  const label = labels.at(-2) ?? '';
  if (labels.length < 2 || !/^[a-z]{2}$/.test(ending) || label.length < 3 || REGISTRANT_KIND_LABELS.has(label)) return null;
  return { label: label.replace(/-/g, ' '), country: ISO_OF_ENDING[ending] ?? ending.toUpperCase() };
}
// The names a public body's own words must be checked against a host for (a ministry, a department, a government): the host label the
// place resolver should be asked about before the fit gate runs. null: nothing to ask.
export function governmentHostLabelToResolve(company: string, domain: string | null | undefined): string | null {
  const first = company.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ')[0];
  if (first !== 'ministry' && first !== 'department' && first !== 'government') return null;
  return countryHostLabel(domain)?.label ?? null;
}
function regionNamedHost(host: string): boolean {
  const at = countryHostLabel(host);
  if (!at) return false;
  const r = knownPlace(at.label);
  return !!r && (r.place.kind === 'region' || r.place.kind === 'country') && r.place.country_code === at.country;
}

function hostname(domain: string | null | undefined): string {
  if (!domain?.trim()) return '';
  const value = domain.trim();
  try {
    return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).hostname.replace(/\.$/, '');
  } catch {
    return '';
  }
}

function governmentOfferMatchesNegated(
  offer: string,
  targetPattern: RegExp,
  negationPattern: RegExp,
): boolean {
  for (const match of offer.matchAll(new RegExp(targetPattern.source, 'g'))) {
    const preceding = offer.slice(Math.max(0, match.index! - 48), match.index!);
    const words = preceding.split(/\s+/).slice(-6).join(' ');
    if (negationPattern.test(words)) return true;
  }
  return false;
}
