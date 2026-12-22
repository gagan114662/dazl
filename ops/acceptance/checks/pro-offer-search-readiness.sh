#!/usr/bin/env bash
# Pro offer readiness (5e91afa1c, "say when Pro's included searches cannot run"): the offer's wording comes from
# web/lib/billing/pro-offer-copy.ts. Signed-out and read-only: the live commit is the one under check, that commit carries
# the wording for included searches that cannot run, and the public pricing page serves the Pro offer line.
# What it cannot show: which funded-search state this deployment is in (a signed-out read cannot see Dazl's settings), so
# it does not assert either wording beyond the line both states share.
set -uo pipefail
: "${BASE_URL:?}" "${SHA:?}"
failed=0
fail() { echo "FAIL: $1"; failed=$((failed + 1)); }
ok() { echo "ok: $1"; }

health=$(curl -fsS --max-time 30 "$BASE_URL/api/health" 2>/dev/null) || { echo "FAIL: $BASE_URL/api/health did not answer 2xx, so the live commit is unknown"; exit 1; }
live=$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log(j.commit||j.sha||j.build?.commit||"")}catch{console.log("")}})' <<<"$health")
if [ "$live" = "$SHA" ]; then ok "the live commit is $SHA"; else fail "live commit is ${live:-unknown}, expected $SHA"; fi

if git grep -q -F -e "adds none until it does" "$SHA" -- web/lib/billing/pro-offer-copy.ts 2>/dev/null; then
  ok "$SHA carries the wording for included searches that cannot run"
else
  fail "$SHA lacks the wording for included searches that cannot run in web/lib/billing/pro-offer-copy.ts"
fi

if pricing=$(curl -fsS --max-time 30 "$BASE_URL/pricing" 2>/dev/null); then
  if grep -q 'Pro includes ' <<<"$pricing"; then ok "the public pricing page serves the Pro offer line"
  else fail "GET $BASE_URL/pricing answered without the Pro offer line"; fi
else
  fail "GET $BASE_URL/pricing did not answer 2xx"
fi

[ "$failed" -eq 0 ]
