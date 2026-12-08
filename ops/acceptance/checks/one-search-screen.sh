#!/usr/bin/env bash
# #2174 / GetFoolish/dazl-qa#6: one search form. The home page's form is the only place a search is typed; the app's
# first-run screen and its Leads search form are gone, and signing in returns to the home page's form.
# Read-only, no credentials, no sign-in. What a signed-out read of production proves, and what this checks:
#   1. the release that is live is the commit under check (/api/health);
#   2. that commit no longer carries the removed screens and does carry the new landing rule;
#   3. the home page at / serves the form's section (id="app"), the address a sign-in returns to;
#   4. the sign-in page that is served runs the new sign-in code: one of its scripts carries the "dazl_from" marker a
#      visitor sent over by the home page is remembered under (absent from every earlier build);
#   5. /app, /app/leads and /app?setup=site still exist and send a signed-out visitor to /sign-in (no page is served, so
#      no wizard is served);
#   6. POST /api/auth/signin is alive: an empty body is answered 401 (or 400) and creates nothing.
# NOT proven here, because it needs a signed-in session: that a sign-in answers with the /#app landing (which also
# needs HOME_SEARCH_FORM=on in production's environment, web/docs/DEPLOY.md), that the home page puts the kept offer
# back, and that the signed-in app pages no longer render the removed forms (their scripts are referenced only by
# signed-in pages, so a signed-out read cannot fetch them; step 2 checks the commit instead). Those need the walk in a
# real browser with an account.
set -euo pipefail
: "${BASE_URL:?}" "${SHA:?}"
fail() { echo "$1"; exit 1; }

live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||j.sha||j.build?.commit||"")})')
[ "$live" = "$SHA" ] || fail "live commit is ${live:-unknown}, expected $SHA"

gone() { if git cat-file -e "$SHA:$1" 2>/dev/null; then fail "$1 is still in $SHA"; fi; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || fail "$1 in $SHA lacks: $2"; }
git cat-file -e "$SHA^{commit}" 2>/dev/null || fail "commit $SHA is not in this checkout, so its contents cannot be checked"
gone web/app/app/first-run.tsx
gone web/app/app/research-review.tsx
has web/lib/search-entry.ts "HOME_SEARCH_FORM"
has web/lib/search-entry.ts "signInLanding"
has web/lib/sign-in-landing.ts "landingAfterSignIn"
# words only the removed forms carried, under the signed-in app's own folder (present in the commit before this change)
if git grep -q -F -e "Who do you want to reach?" -e "Fill from my website" "$SHA" -- web/app/app 2>/dev/null; then fail "$SHA still carries the Leads search form"; fi
if git grep -q -F -e "Read my site" -e "onboarding-screen" "$SHA" -- web/app/app 2>/dev/null; then fail "$SHA still carries the first-run screen"; fi

home=$(curl -fsS --max-time 30 "$BASE_URL/")
grep -q 'id="app"' <<<"$home" || fail "the home page at / does not serve the search form's section (id=\"app\")"

page=$(curl -fsS --max-time 30 "$BASE_URL/sign-in")
found=0
while IFS= read -r src; do
  [ -n "$src" ] || continue
  if curl -fsS --max-time 30 "$BASE_URL$src" | grep -q -F 'dazl_from'; then found=1; break; fi
done < <(grep -o '/_next/static/[A-Za-z0-9_./~-]*\.js' <<<"$page" | sort -u)
[ "$found" = 1 ] || fail "no script of the served sign-in page carries the new sign-in code (dazl_from)"
if grep -q -F -e "Fill from my website" -e "Read my site" -e "onboarding-screen" <<<"$page"; then fail "the sign-in page serves a removed form"; fi

for path in /app /app/leads "/app?setup=site"; do
  out=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code} %{redirect_url}' "$BASE_URL$path")
  code=${out%% *}; to=${out#* }
  case "$code" in 30[1278]) ;; *) fail "$path answered $code to a signed-out visitor, expected a redirect to /sign-in" ;; esac
  case "$to" in */sign-in|*/sign-in\?*) ;; *) fail "$path redirected a signed-out visitor to ${to:-nowhere}, expected /sign-in" ;; esac
done

code=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' --data '{}' "$BASE_URL/api/auth/signin")
case "$code" in 400|401) ;; *) fail "POST /api/auth/signin answered $code to an empty body, expected 401 or 400" ;; esac

echo "live commit $SHA: the home page serves the search form, sign-in runs the new landing code, the removed screens are gone from the commit, and the app routes and sign-in route answer. Not proven signed-out: the /#app landing itself (needs HOME_SEARCH_FORM=on and a session)"
