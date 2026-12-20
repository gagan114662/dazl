#!/usr/bin/env bash
# #1941 (evidence only): the live release keeps a company site's team, contact and about links when the site is not in English, so
# research can open them. Read-only: one health GET, then the LIVE commit's own link reader runs on a sample menu. It does not
# show a real search on production finding more people, so it does not close the issue.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
git archive "$SHA" web/lib web/package.json | tar -x -C "$tmp"
# No packages are installed here. The module loads the two database drivers, which the link reader never uses: empty ones stand in.
for p in better-sqlite3 pg; do
  mkdir -p "$tmp/web/node_modules/$p"
  echo '{"type":"module","exports":"./index.js"}' > "$tmp/web/node_modules/$p/package.json"
  echo 'export default class { static types = { setTypeParser() {} } }' > "$tmp/web/node_modules/$p/index.js"
done
cat > "$tmp/web/check.mts" <<'JS'
const { buyerNavigationLinks } = await import('./lib/scan/fetch-page.ts')
let bad = 0
for (const [path, want] of [['/team', true], ['/oferta', false], ['/supply-chain-management', false],   // controls: same before and after
  ['/zespol', true], ['/kontakt', true], ['/quem-somos', true], ['/equipo', true], ['/mitarbeiter', true]] as const) {
  const kept = buyerNavigationLinks(`<a href="${path}">x</a>`, 'https://buyer.example/').length === 1
  console.log(`${kept === want ? 'ok' : 'FAIL'}: ${path} is ${kept ? 'kept' : 'dropped'}`)
  if (kept !== want) bad++
}
process.exit(bad ? 1 : 0)
JS
node --experimental-strip-types --no-warnings "$tmp/web/check.mts"
echo "live commit $SHA keeps the people pages of a site that is not in English"
