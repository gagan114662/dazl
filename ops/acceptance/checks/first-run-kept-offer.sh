#!/usr/bin/env bash
# #2174: the first screen after sign-up starts from what the visitor wrote on the home page. The release that is live is
# the commit under check, and it carries the reader and its use on the first-run screen. Seeing it end to end needs the
# home page's half to be live too (GetFoolish/dazl-qa#37) and a real browser.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||j.sha||j.build?.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "$1 in $SHA lacks: $2"; exit 1; }; }
has web/lib/kept-offer.ts "dazl.draft-offer.v1"
has web/app/app/first-run.tsx "readKeptOffer"
has web/app/app/first-run.tsx "clearKeptOffer"
echo "live commit $SHA carries the kept-offer reader on the first-run screen"
