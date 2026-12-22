#!/usr/bin/env bash
# #2174 / GetFoolish/dazl-qa#6: signed-out release checks for the landing page and search entry routes.
# Read-only and SIGNED-OUT. No check in ops/acceptance signs in: prod-deploy.yml gives a check BASE_URL and SHA only,
# and there is no test account, token or fixture session for production. None is invented here.
# What a signed-out read of production proves, and what this checks:
#   1. the release that is live is the commit under check (/api/health);
#   2. that commit no longer carries the removed screens and does carry the new landing rule;
#   3. the app's landing page answers / with HTTP 200, its landing class and its hero heading on both staging and production;
#   4. the sign-in page that is served runs the new sign-in code: one of its scripts carries the "dazl_from" marker a
#      visitor sent over by the home page is remembered under (absent from every earlier build);
#   5. /app, /app/leads and /app?setup=site still exist and send a signed-out visitor to /sign-in (no page is served, so
#      no wizard is served);
# Signed-out GETs only: it posts nothing. (It once posted an empty sign-in; that shares the sign-in rate limit with real
# customers and could fail a deploy for an unrelated reason. That the route refuses an empty body with 401
# and signs nobody in is web/test/auth-lifecycle-routes.test.ts (helpers/auth-lifecycle-routes-runtime.mts).)
# Every step after 1 runs even when an earlier one fails; each failure is one line and the exit is 1 if there is any.
# The signed-in landing and what the app renders there still need a signed-in browser check.
set -uo pipefail
: "${BASE_URL:?}" "${SHA:?}"
failed=0
fail() { echo "FAIL: $1"; failed=$((failed + 1)); }
ok() { echo "ok: $1"; }

if node ops/health-smoke.mjs "$BASE_URL" "$SHA" 30000; then ok "the live commit is $SHA"; else fail "$BASE_URL is not healthy on $SHA"; fi

gone() { if git cat-file -e "$SHA:$1" 2>/dev/null; then fail "$1 is still in $SHA"; fi; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || fail "$1 in $SHA lacks: $2"; }
if git cat-file -e "$SHA^{commit}" 2>/dev/null; then
  gone web/app/app/first-run.tsx
  gone web/app/app/research-review.tsx
  has web/lib/search-entry.ts "HOME_SEARCH_FORM"
  has web/lib/search-entry.ts "signInLanding"
  has web/lib/sign-in-landing.ts "landingAfterSignIn"
  # words only the removed Leads form carried, under the signed-in app's own folder (present in the commit before this change).
  # "Who do you want to reach?" is not one of them any more: since 94bc2f43 (Dec 12, the simplified app) it heads Home's one
  # search field (web/app/app/leads/app-search-start.tsx), the app's search on purpose.
  if git grep -q -F -e "Fill from my website" "$SHA" -- web/app/app 2>/dev/null; then fail "$SHA still carries the Leads search form"; fi
  if git grep -q -F -e "Read my site" -e "onboarding-screen" "$SHA" -- web/app/app 2>/dev/null; then fail "$SHA still carries the first-run screen"; fi
else
  fail "commit $SHA is not in this checkout, so its contents cannot be checked"
fi

if home=$(curl -sS --max-time 30 -w $'\n%{http_code}' "$BASE_URL/" 2>/dev/null); then
  status=${home##*$'\n'}
  if [[ $status != 200 ]]; then
    fail "the home page at / returned HTTP $status, expected 200"
  elif grep -Eq '<main([[:space:]][^>]*)?[[:space:]]class="([^"]*[[:space:]])?front-landing([[:space:]][^"]*)?"' <<<"$home" &&
       grep -Fq '<h1>Find leads worth <span>writing to.</span></h1>' <<<"$home"; then
    ok "the home page at / serves the app landing class and hero heading"
  else
    fail "the home page at / answered but does not serve the app landing page (expected the front-landing class and hero heading)"
  fi
else
  fail "the home page at / could not be read: GET $BASE_URL/ did not complete"
fi

page=$(curl -fsS --max-time 30 "$BASE_URL/sign-in" 2>/dev/null) || { fail "GET /sign-in did not answer 2xx"; page=""; }
found=0
while IFS= read -r src; do
  [ -n "$src" ] || continue
  # read the whole script before searching it: a search that stops at the first match closes the pipe on curl, which
  # then fails the pipeline and hides the match
  js=$(curl -fsS --max-time 30 "$BASE_URL$src" 2>/dev/null) || continue
  if grep -q -F 'dazl_from' <<<"$js"; then found=1; break; fi
done < <(grep -o '/_next/static/[A-Za-z0-9_./~-]*\.js' <<<"$page" | sort -u)
if [ "$found" = 1 ]; then ok "the served sign-in page runs the new sign-in code (dazl_from)"; else fail "no script of the served sign-in page carries the new sign-in code (dazl_from)"; fi
if grep -q -F -e "Fill from my website" -e "Read my site" -e "onboarding-screen" <<<"$page"; then fail "the sign-in page serves a removed form"; fi

for path in /app /app/leads "/app?setup=site"; do
  out=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code} %{redirect_url}' "$BASE_URL$path" 2>/dev/null) || out="000 "
  code=${out%% *}; to=${out#* }
  case "$code" in
    30[1278]) case "$to" in */sign-in|*/sign-in\?*) ok "$path sends a signed-out visitor to /sign-in" ;; *) fail "$path redirected a signed-out visitor to ${to:-nowhere}, expected /sign-in" ;; esac ;;
    *) fail "$path answered $code to a signed-out visitor, expected a redirect to /sign-in" ;;
  esac
done

if [ "$failed" -gt 0 ]; then echo "$failed step(s) failed for $SHA at $BASE_URL"; exit 1; fi
echo "live commit $SHA: the app landing page serves its class and hero, sign-in runs the new landing code, the removed screens are gone from the commit and the app routes answer. NOT proven (signed-out check): the landing after sign-in and the signed-in pages"
