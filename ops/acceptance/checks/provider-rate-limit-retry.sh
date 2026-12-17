#!/usr/bin/env bash
# #2172: a proven rate limit from the model provider is waited out, not fatal to the scan. The release that is live is the
# commit under check, and it carries the retry with ONE shared rule for what counts as a proven rate limit, used by the
# search call as well. A real provider rate limit cannot be caused from outside; that part stays unproven on production.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||j.sha||j.build?.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "$1 in $SHA lacks: $2"; exit 1; }; }
has web/lib/llm/provider-retry.ts "isProvenRateLimitRefusal"
has web/lib/llm/claude-web-search.ts "isProvenRateLimitRefusal"
has web/lib/discover/agent.ts "provider-retry"
has web/lib/discover/enrich.ts "provider-retry"
echo "live commit $SHA carries the rate-limit retry"
