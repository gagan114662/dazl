#!/usr/bin/env bash
# #2168: a finished search that was cut short says its result is partial. The release that is live is the commit under
# check, and that commit carries the notice end to end: the run records why it was cut short, the page takes its notice
# from lib/scan/done-notice.ts and renders it for a finished scan. What this cannot show from outside is a real
# cut-short scan on the page; that needs an account that can search (GetFoolish/dazl-qa#27).
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||j.sha||j.build?.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "$1 in $SHA lacks: $2"; exit 1; }; }
has web/lib/scan/done-notice.ts "kind: 'partial'"
has web/app/app/leads/leads-client.tsx "setDoneNotice(doneNotice(s))"
has web/app/app/leads/leads-client.tsx "partial-result"
has web/lib/discover/run.ts "people_pass_partial_room"
has web/lib/scan/progress.ts "second_pass_max_tokens"
echo "live commit $SHA carries the partial-result notice"
