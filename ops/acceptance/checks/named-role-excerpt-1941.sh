#!/usr/bin/env bash
# #1941 (evidence only): the live release shows research the person a long team page names, not the first role word in its
# prose. Read-only: one health GET, then the LIVE commit's own excerpt code runs on a sample page. It does not show a real
# search on production finding more people, so it does not close the issue.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
git show "$SHA:web/lib/search/hermes-verify.ts" > "$tmp/source.ts"
cat > "$tmp/check.mts" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
// The module needs packages that are not installed here. The excerpt code uses none of them, so only that part is run.
const dir = import.meta.dirname, source = readFileSync(dir + '/source.ts', 'utf8')
const helper = source.indexOf('\nfunction namedFirst('), start = helper >= 0 ? helper : source.indexOf('\nexport function evidenceExcerpt(')
const end = source.indexOf('\nconst ELLIPSIS=')
if (start < 0 || end < start) { console.log('FAIL: the excerpt code was not found in the live commit'); process.exit(1) }
writeFileSync(dir + '/excerpt.ts', source.slice(start, end))
const { evidenceExcerpt } = await import('./excerpt.ts')
const page = (people: string) => 'Our Team Home Services Areas Contact ' + 'We fix and fit things in the area every day of the week. '.repeat(20) +
  'We are your trusted partner for every job. ' + 'Our crew turns up on time and leaves the place tidy. '.repeat(20) + people + ' ' + 'Call us today for a free visit. '.repeat(20)
let bad = 0
for (const [people, want] of [['Ask for the office.', 'trusted partner'],   // control: same before and after
  ['Dana Ruiz President', 'Dana Ruiz President'], ['President Dana Ruiz', 'President Dana Ruiz']]) {
  const ok = evidenceExcerpt(page(people), 1600).includes(want)
  console.log(`${ok ? 'ok' : 'FAIL'}: "${want}" is ${ok ? 'shown' : 'cut out'}`)
  if (!ok) bad++
}
process.exit(bad ? 1 : 0)
JS
node --experimental-strip-types --no-warnings "$tmp/check.mts"
echo "live commit $SHA shows the person a long team page names"
