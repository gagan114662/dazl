const INSTITUTION_FORMS = new Set([
  'school board', 'school district', 'public schools', 'public library', 'public health', 'health authority',
  'police department', 'fire department', 'public agency', 'housing authority', 'transit authority', 'public works',
]);

const PUBLIC_HEALTH_FORMS = new Set(['health sciences', 'health network', 'health services', 'health region']);
const PUBLIC_HOSPITAL_MODIFIERS = new Set(['general', 'regional', 'memorial', 'district', 'university', 'public']);
const COMMERCIAL_HOSPITAL_WORDS = new Set(['animal', 'veterinary', 'vet', 'pet', 'laptop', 'phone', 'computer', 'doll', 'teddy', 'toy', 'private']);

const GOVERNMENT_TARGET = /\bserves? government agencies\b|\b(?:serves?|for) (?:municipalities|(?:local|state|federal) governments?)\b|\bserves? public schools\b|\bpublic sector procurement\b|\bgovtech\b|\bsled\b|\bpublic sector\b/;
const NEGATION = /\b(?:not|never|don t|do not|no|isn t|aren t|doesn t|won t|exclud(?:e|es|ing))\b/;
const CIVIC_NAME = /^(regional municipality|town|city|county|township|village|municipality|region|province|state|district|borough) of (.+)$/;
const LOCAL_FORMS = new Set(['municipality', 'town', 'city', 'county', 'township', 'village', 'region', 'district', 'borough']);

export function isPublicSectorBody(input: {
  company: string;
  domain?: string | null;
  offer?: string | null;
}): { nonBuyer: boolean; reason: string } {
  const company = input.company.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const domain = hostname(input.domain);
  const offerClauses = (input.offer ?? '').toLowerCase().split(/[.!?;\n]+/);

  const offerTargetsGovernment = offerClauses.some(clause => {
    const words = clause.replace(/[^a-z0-9]+/g, ' ').trim();
    return GOVERNMENT_TARGET.test(words) && !governmentOfferMatchesNegated(words, GOVERNMENT_TARGET, NEGATION);
  });
  if (offerTargetsGovernment) {
    return { nonBuyer: false, reason: 'The offer is explicitly aimed at government or public-sector buyers.' };
  }

  const govDomain = /(?:^|\.)(?:gov(?:\.[a-z]{2})?|gc\.ca|mil|ontario\.ca|canada\.ca)$/.test(domain);
  const civicName = company.match(CIVIC_NAME);
  const place = civicName?.[2] ?? '';
  // Ambiguous multiword names need civic wording, a geographic ending, or a matching site.
  const civicPlace = /^[a-z0-9]+$/.test(place) ||
    /^.+ (?:bay|creek|falls|harbour|harbor|heights|hills|island|lake|mountain|rapids|river|springs|valley)$/.test(place) ||
    (place.includes(' ') && domain.replace(/^www\./, '').split('.')[0].replace(/-/g, '') === place.replace(/ /g, ''));
  const words = company.split(' ');
  const first = words[0];
  const last = words.at(-1);
  const lastTwo = words.slice(-2).join(' ');
  const council = (first === 'city' || first === 'town') && words[1] === 'of' && words.length >= 4 && last === 'council';
  const localGovernment = first !== 'the' && words.length > 1 && (
    last === 'county' || last === 'township' || (words.length > 2 && (lastTwo === 'city council' || lastTwo === 'town council'))
  );
  const hospital = (last === 'hospital' || last === 'hospitals') && !words.some(word => COMMERCIAL_HOSPITAL_WORDS.has(word));
  const hospitalModifier = words.at(-2) ?? '';
  const publicHospital = hospital && (PUBLIC_HOSPITAL_MODIFIERS.has(hospitalModifier) || words.slice(-3, -1).join(' ') === 'children s');
  const provincialHealthDomain = hospital && /(?:^|\.)on\.ca$/.test(domain);
  const namedBody = civicPlace || council || localGovernment || INSTITUTION_FORMS.has(lastTwo) ||
    PUBLIC_HEALTH_FORMS.has(lastTwo) || last === 'lhin' || publicHospital;
  const requiresGovernmentDomain = first === 'ministry' || first === 'department' || first === 'government';

  if (govDomain || provincialHealthDomain || (namedBody && !requiresGovernmentDomain)) {
    return { nonBuyer: true, reason: govDomain || provincialHealthDomain ? 'The domain identifies a government or public-sector organization.' : 'The organization name identifies a government or public-sector body.' };
  }
  return { nonBuyer: false, reason: 'No clear public-sector identity was found.' };
}

// #1926: whether a search's request or offer asks for this organization's kind of public body. It does when it targets government or
// the public sector as an offer can (above), or names that kind in the plural as the buyers it wants ("towns" or "municipalities" for
// "Town of X", "school boards", "hospitals"). A singular word ("in the city", "small town") and a place phrase ("in towns across")
// describe where buyers are, not who they are, and a negation before or just after ("not towns", "towns are excluded") excludes them.
// Such a body is then judged by the research verdict like any other buyer, never refused by its name.
export function asksForPublicBody(text: string | null | undefined, company: string): boolean {
  const plurals = publicBodyKinds(company).map(kind => kind.endsWith('s') ? kind : kind.endsWith('y') ? `${kind.slice(0, -1)}ies` : `${kind}s`);
  const named = plurals.length ? new RegExp(`\\b(?:${plurals.join('|')})\\b`, 'g') : null;
  return (text ?? '').toLowerCase().split(/[.!?;\n]+/).some(clause => {
    const words = clause.replace(/[^a-z0-9]+/g, ' ').trim();
    return asked(words, new RegExp(GOVERNMENT_TARGET.source, 'g'), false) || (!!named && asked(words, named, true));
  });
}
const AFTER_NEGATION = /\b(?:not|never|no|excluded|except|aren t|isn t)\b/;
const PLACE_BEFORE = /\b(?:in|across|throughout|around|near|within|from|of)\b/;
function asked(words: string, target: RegExp, kindWord: boolean): boolean {
  for (const match of words.matchAll(target)) {
    const before = words.slice(0, match.index).split(' ').filter(Boolean);
    const after = words.slice(match.index! + match[0].length).split(' ').filter(Boolean).slice(0, 3).join(' ');
    if (NEGATION.test(before.slice(-6).join(' ')) || AFTER_NEGATION.test(after)) continue;
    if (kindWord && PLACE_BEFORE.test(before.slice(-3).join(' '))) continue;
    return true;
  }
  return false;
}

// The words a request uses for the kind of public body a name shows, from the same name forms isPublicSectorBody reads.
function publicBodyKinds(name: string): string[] {
  const company = name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const words = company.split(' ');
  const first = words[0], last = words.at(-1) ?? '', lastTwo = words.slice(-2).join(' ');
  const kinds = new Set<string>();
  const civic = company.match(CIVIC_NAME)?.[1];
  if (civic) kinds.add(civic === 'regional municipality' ? 'municipality' : civic);
  if (last === 'county' || last === 'township' || last === 'council') kinds.add(last);
  if (lastTwo === 'city council' || lastTwo === 'town council') kinds.add(words.at(-2)!);
  if (INSTITUTION_FORMS.has(lastTwo) || PUBLIC_HEALTH_FORMS.has(lastTwo)) kinds.add(lastTwo);
  if (last === 'hospital' || last === 'hospitals') kinds.add('hospital');
  if (first === 'ministry' || first === 'department') kinds.add(first);
  if ([...kinds].some(kind => LOCAL_FORMS.has(kind))) kinds.add('municipality');
  return [...kinds];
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
