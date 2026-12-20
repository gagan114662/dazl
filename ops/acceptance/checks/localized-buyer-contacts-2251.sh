#!/usr/bin/env bash
# #2251 (evidence only): the live release reads a printed work address as the named person's when their name has letters an address
# cannot carry, and reads a role and an email that structured data gives as lists. The live commit is the one under check; that commit's
# own modules are then run on sample names, with a colleague, a shared desk and a stray initial that must stay refused. It does not show
# a real search on production returning such a contact: that needs an account that can search, so it does not close the issue.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT
git show "$SHA:web/lib/outreach/generic-inbox.ts" > "$dir/generic-inbox.ts"
git show "$SHA:web/lib/contacts/public-schema.ts" > "$dir/public-schema.ts"
cat > "$dir/check.mts" <<'JS'
import { isGenericInbox, nameBound } from './generic-inbox.ts'
import { publicPeople } from './public-schema.ts'
const person = (email: string[]) => publicPeople([JSON.stringify({ '@type': 'Person', name: 'Dana Ruiz', jobTitle: ['Owner', 'Designer'], email })])[0]
const cases: [string, boolean][] = [
  ['joerg.mueller@ is Jörg Müller', nameBound('joerg.mueller', 'Jörg Müller')],
  ['nina.strauss@ is Nina Strauß', nameBound('nina.strauss', 'Nina Strauß')],
  ['eva.klein@ is not Jörg Müller', !nameBound('eva.klein', 'Jörg Müller')],
  ['j.mueller@ is not taken for Jörg Müller', !nameBound('j.mueller', 'Jörg Müller')],
  ['s@ is not Søren Møller', !nameBound('s', 'Søren Møller')],
  ['kontakt@ is a shared desk', isGenericInbox('kontakt@nordwind.example')],
  ['a listed role and one listed email are read', person(['dana@nordwind.example']).email === 'dana@nordwind.example' && /Owner/.test(person([]).role ?? '')],
  ['two listed emails are given to nobody', person(['dana@nordwind.example', 'office@nordwind.example']).email === null],
]
const wrong = cases.filter(([, ok]) => !ok)
for (const [what] of wrong) console.log(`failed: ${what}`)
process.exit(wrong.length ? 1 : 0)
JS
node --experimental-strip-types --no-warnings "$dir/check.mts"
echo "live commit $SHA ties a printed address to a name with ü, ö, ß or ø, reads listed roles and emails, and refuses a colleague, a desk and a stray initial"
