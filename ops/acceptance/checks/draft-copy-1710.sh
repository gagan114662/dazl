#!/usr/bin/env bash
# #1710 (evidence only; the issue stays open): the release whose drafts repeat only a real statement about the company and
# tie the dated event to the offer is live. Read-only and signed out, because no check here signs in: the live commit is
# the one under check, the drafts route still refuses a visitor who is not signed in, and the commit carries the composer
# rules and the route that uses them.
# NOT proven here: how a draft reads in production. #1710 asks for five new drafts from a real search, read by a person.
set -euo pipefail
: "${BASE_URL:?}" "${SHA:?}"
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "FAIL: live commit is ${live:-unknown}, expected $SHA"; exit 1; }
for m in GET POST; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 -X "$m" "$BASE_URL/api/outreach")
  [ "$code" = 401 ] || { echo "FAIL: signed-out $m /api/outreach answered $code, expected 401"; exit 1; }
done
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "FAIL: $1 in $SHA lacks: $2"; exit 1; }; }
has web/lib/outreach/draft-copy.ts "function statementVerb"
has web/lib/outreach/draft-copy.ts "function sharedSubject"
has web/lib/outreach/draft-copy.ts "is why I'm writing to you."
has web/lib/outreach/service.ts "t = composeDraftCopy("
echo "live commit $SHA: the drafts route refuses a signed-out visitor and the commit carries the new composer, used when a draft is made. NOT proven: five new drafts from a real search, read by a person"
