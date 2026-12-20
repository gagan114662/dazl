#!/usr/bin/env bash
# #2250 (evidence only): the release that is live reads an event day written the French, German, Spanish or Portuguese way, and binds it
# only to the company whose sentence states it. The live commit is the one under check; that commit's own date modules are then run on
# real announcement wording (names replaced), with an undated sentence, a publication stamp and another company's day that must stay
# held. What this cannot show from outside is a real search on production returning such a lead with its source: that needs an account
# that can search, so it does not close the issue.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "$1 in $SHA lacks: $2"; exit 1; }; }
has web/lib/discover/check.ts "namesOtherMonth(evidence, own.day)"
dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT
for f in date-in-text event-date-binding page-timing; do git show "$SHA:web/lib/scan/$f.ts" > "$dir/$f.ts"; done
cat > "$dir/check.mts" <<'JS'
import { eventDateBound } from './event-date-binding.ts'
const cases: [boolean, string, string, string][] = [
  [true, '2026-10-30', 'NORD & WALD', 'Die NORD & WALD Gruppe eröffnet am 30. Oktober 2026 ihren zusätzlichen Hauptstandort in Bremen.'],
  [true, '2026-12-01', 'Clinique Aurora', 'La Clinique Aurora a ouvert sa deuxième succursale à Laval le 1er décembre 2026.'],
  [false, '2026-10-30', 'NORD & WALD', 'Die NORD & WALD Gruppe eröffnet ihren zusätzlichen Hauptstandort in Bremen.'],
  [false, '2026-12-01', 'Clinique Aurora', 'Publié le 1er décembre 2026 Clinique Aurora a ouvert sa deuxième succursale à Laval.'],
  [false, '2026-12-01', 'Clinique Aurora', 'Clinique Aurora a ouvert à Laval, tandis que Zenith a fermé le 1er décembre 2026.'],
]
const wrong = cases.filter(([want, day, company, text]) => eventDateBound(day, text, text, company).bound !== want)
for (const [want, , , text] of wrong) console.log(`expected ${want ? 'dated' : 'held'}: ${text}`)
process.exit(wrong.length ? 1 : 0)
JS
node --experimental-strip-types --no-warnings "$dir/check.mts"
echo "live commit $SHA dates localized event sentences for their own company and holds an undated one, a stamp and another company's day"
