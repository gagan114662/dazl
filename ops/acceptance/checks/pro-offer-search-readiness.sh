#!/usr/bin/env bash
# Pro offer readiness (5e91afa1c, "say when Pro's included searches cannot run"): the offer's wording comes from
# web/lib/billing/pro-offer-copy.ts. Signed-out and read-only: the live commit is the one under check, that commit carries
# the wording for included searches that cannot run, the public pricing page serves the Pro offer, and while the free card
# says free searches are unavailable (the Dazl-funded path included searches run on is off) the page promises none that run.
# What it cannot show: how many included searches this deployment sets (production sets none), so the Pro offer is
# recognised by the line every count shares.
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
  if grep -q -F 'Import people who comment on posts.' <<<"$pricing"; then ok "the public pricing page serves the Pro offer"
  else fail "GET $BASE_URL/pricing answered without the Pro offer"; fi
  if grep -q -F 'Free searches are currently unavailable.' <<<"$pricing"; then
    # React's server render puts <!-- --> between adjacent text nodes, so "Pro includes {n} searches" reaches the HTML split.
    if grep -q -E 'Dazl pays for up to|Pro includes [0-9]+ (search|searches) a month|Yes\. Pro includes' <<<"${pricing//'<!-- -->'/}"; then
      fail "the free card says free searches are unavailable, but the Pro offer promises included searches that run"
    else ok "free searches are unavailable and the Pro offer promises no included searches that run"; fi
  fi
else
  fail "GET $BASE_URL/pricing did not answer 2xx"
fi

[ "$failed" -eq 0 ]
