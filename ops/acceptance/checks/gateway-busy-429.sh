#!/usr/bin/env bash
# Evidence only (refs #2124): in the live release a "gateway is busy" 429, sent before any model call, is told apart from the model
# provider's own rate limit. The live commit is the one under check; that commit's own rule is then run on sample answers, and both
# callers are checked to use it. A busy gateway cannot be caused from outside, so a real occurrence stays unproven here.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "$1 in $SHA lacks: $2"; exit 1; }; }
has web/lib/search/hermes-search.ts "await gatewayBusy(response)"
has web/lib/llm/subscription-provider.ts "await gatewayBusy(res)"
dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT
git show "$SHA:web/lib/llm/gateway-busy.ts" > "$dir/gateway-busy.ts"
cat > "$dir/check.mts" <<'JS'
import { gatewayBusy } from './gateway-busy.ts'
const cases: [string, number, unknown, boolean][] = [
  ['no free slot', 429, { error: 'gateway_refused' }, true],
  ['waited too long for a slot', 429, { error: 'gateway_expired' }, true],
  ['the provider\'s rate limit', 429, { error: 'completion_unavailable' }, false],
  ['a busy word beside usage', 429, { error: 'gateway_expired', usage: {} }, false],
  ['a busy word on a server error', 502, { error: 'gateway_expired' }, false],
]
let bad = 0
for (const [what, status, body, want] of cases) if (!!(await gatewayBusy(Response.json(body, { status }))) !== want) { bad++; console.log(`failed: ${what}`) }
process.exit(bad ? 1 : 0)
JS
node --experimental-strip-types --no-warnings "$dir/check.mts"
echo "live commit $SHA asks a busy gateway again and never repeats a question the provider itself refused"
