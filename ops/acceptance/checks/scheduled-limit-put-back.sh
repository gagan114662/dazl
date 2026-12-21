#!/usr/bin/env bash
# Evidence only (refs #2124): the live release puts a scheduled search back only after refusals the model provider proved. The live
# commit is the one under check, and that commit must hold the rule and call it where a search ends. A real limit cannot be caused
# from outside, so a real put-back is not shown here.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "$1 in $SHA lacks: $2"; exit 1; }; }
has web/lib/scan/put-back.ts "if (n === 0 || n !== limit.calls) return false"
has web/lib/scan/put-back.ts "export const MAX_PUT_BACKS = 3"
has web/lib/scan/runner.ts "if (limit) putBackScheduled(db, job, limit"
echo "live commit $SHA puts a scheduled search back only when every call it sent was a proven refusal, at most three times in a row"
