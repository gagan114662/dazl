#!/usr/bin/env bash
# Evidence only (refs #2124): in the live release, a question the model provider refused for its rate limit is free only when the
# gateway passes on the provider's proof. The live commit is the one under check; that commit's own rule is then run on sample answers
# and its callers are checked to use it. A real limit cannot be caused from outside, and the gateway is installed separately, so
# neither is shown here.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "$1 in $SHA lacks: $2"; exit 1; }; }
has web/lib/search/hermes-search.ts "await provenProviderLimit(response)"
has web/lib/llm/subscription-provider.ts "await provenProviderLimit(res)"
has web/lib/scan/runner.ts "spendAttemptLimit()"
dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT
git show "$SHA:web/lib/llm/gateway-busy.ts" > "$dir/gateway-busy.ts"
cat > "$dir/check.mts" <<'JS'
import { provenProviderLimit } from './gateway-busy.ts'
const cases: [string, number, unknown, boolean][] = [
  ['a proven limit', 429, { error: 'provider_rate_limited', retry_after_s: 60 }, true],
  ['an older gateway\'s 429', 429, { error: 'completion_unavailable' }, false],
  ['a limit beside usage', 429, { error: 'provider_rate_limited', usage: {} }, false],
  ['a limit on a server error', 502, { error: 'provider_rate_limited' }, false],
]
let bad = 0
for (const [what, status, body, want] of cases) if (!!(await provenProviderLimit(Response.json(body, { status }))) !== want) { bad++; console.log(`failed: ${what}`) }
process.exit(bad ? 1 : 0)
JS
node --experimental-strip-types --no-warnings "$dir/check.mts"
echo "live commit $SHA frees only a refusal the provider proved, and keeps every other 429 counted"
