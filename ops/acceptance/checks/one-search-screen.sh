#!/usr/bin/env bash
# #2174 / GetFoolish/dazl-qa#6: one search form. The home page's form is the only place a search is typed; the app's
# first-run screen and its Leads search form are gone, and signing in returns to the home page's form.
# Read-only and SIGNED-OUT. No check in ops/acceptance signs in: prod-deploy.yml gives a check BASE_URL and SHA only,
# and there is no test account, token or fixture session for production. None is invented here.
# What a signed-out read of production proves, and what this checks:
#   1. the release that is live is the commit under check (/api/health); nothing else is checked when it is not;
#   2. that commit no longer carries the removed screens and does carry the new landing rule;
#   3. the home page at / serves the form's section (id="app"), the address a sign-in returns to. Only production has
#      the home page site in front of the app: against staging, a preview or a local server this step FAILS, by design;
#   4. the sign-in page that is served runs the new sign-in code: one of its scripts carries the "dazl_from" marker a
#      visitor sent over by the home page is remembered under (absent from every earlier build);
#   5. /app, /app/leads and /app?setup=site still exist and send a signed-out visitor to /sign-in (no page is served, so
#      no wizard is served);
#   6. POST /api/auth/signin is alive: an empty body is answered 401 (or 400) and creates nothing.
# Every step after 1 runs even when an earlier one fails; each failure is one line and the exit is 1 if there is any.
# NOT proven here, because each needs a signed-in session:
#   - that HOME_SEARCH_FORM=on is set in production's run environment (the file PROD_RUN_ENV names, ops/prod/deploy-prod.sh;
#     web/docs/DEPLOY.md). It is read per request and nothing a signed-out visitor is served depends on it. If it is
#     forgotten this check still passes, sign-in lands on /app and Leads shows its own small search box;
#   - that a sign-in answers with the /#app landing, and that the home page puts the kept offer back;
#   - that the signed-in /app and /app/leads no longer render the removed forms (their scripts are referenced only by
#     signed-in pages, so a signed-out read cannot fetch them; step 2 checks the commit instead).
# Those need the walk in a real browser with an account, with production's run environment in view.
set -uo pipefail
: "${BASE_URL:?}" "${SHA:?}"
failed=0
fail() { echo "FAIL: $1"; failed=$((failed + 1)); }

health=$(curl -fsS --max-time 30 "$BASE_URL/api/health" 2>/dev/null) || { echo "FAIL: $BASE_URL/api/health did not answer 2xx, so the live commit is unknown"; exit 1; }
live=$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log(j.commit||j.sha||j.build?.commit||"")}catch{console.log("")}})' <<<"$health")
[ "$live" = "$SHA" ] || { echo "FAIL: live commit is ${live:-unknown}, expected $SHA"; exit 1; }

gone() { if git cat-file -e "$SHA:$1" 2>/dev/null; then fail "$1 is still in $SHA"; fi; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || fail "$1 in $SHA lacks: $2"; }
if git cat-file -e "$SHA^{commit}" 2>/dev/null; then
  gone web/app/app/first-run.tsx
  gone web/app/app/research-review.tsx
  has web/lib/search-entry.ts "HOME_SEARCH_FORM"
  has web/lib/search-entry.ts "signInLanding"
  has web/lib/sign-in-landing.ts "landingAfterSignIn"
  # words only the removed forms carried, under the signed-in app's own folder (present in the commit before this change)
  if git grep -q -F -e "Who do you want to reach?" -e "Fill from my website" "$SHA" -- web/app/app 2>/dev/null; then fail "$SHA still carries the Leads search form"; fi
  if git grep -q -F -e "Read my site" -e "onboarding-screen" "$SHA" -- web/app/app 2>/dev/null; then fail "$SHA still carries the first-run screen"; fi
else
  fail "commit $SHA is not in this checkout, so its contents cannot be checked"
fi

home=$(curl -fsS --max-time 30 "$BASE_URL/" 2>/dev/null) || { fail "GET / did not answer 2xx"; home=""; }
grep -q 'id="app"' <<<"$home" || fail "the home page at / does not serve the search form's section (id=\"app\"): the home page site is not in front of this server (expected only in production; staging, previews and local servers cannot pass this step)"

page=$(curl -fsS --max-time 30 "$BASE_URL/sign-in" 2>/dev/null) || { fail "GET /sign-in did not answer 2xx"; page=""; }
found=0
while IFS= read -r src; do
  [ -n "$src" ] || continue
  # read the whole script before searching it: a search that stops at the first match closes the pipe on curl, which
  # then fails the pipeline and hides the match
  js=$(curl -fsS --max-time 30 "$BASE_URL$src" 2>/dev/null) || continue
  if grep -q -F 'dazl_from' <<<"$js"; then found=1; break; fi
done < <(grep -o '/_next/static/[A-Za-z0-9_./~-]*\.js' <<<"$page" | sort -u)
[ "$found" = 1 ] || fail "no script of the served sign-in page carries the new sign-in code (dazl_from)"
if grep -q -F -e "Fill from my website" -e "Read my site" -e "onboarding-screen" <<<"$page"; then fail "the sign-in page serves a removed form"; fi

for path in /app /app/leads "/app?setup=site"; do
  out=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code} %{redirect_url}' "$BASE_URL$path" 2>/dev/null) || out="000 "
  code=${out%% *}; to=${out#* }
  case "$code" in
    30[1278]) case "$to" in */sign-in|*/sign-in\?*) ;; *) fail "$path redirected a signed-out visitor to ${to:-nowhere}, expected /sign-in" ;; esac ;;
    *) fail "$path answered $code to a signed-out visitor, expected a redirect to /sign-in" ;;
  esac
done

code=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' --data '{}' "$BASE_URL/api/auth/signin" 2>/dev/null) || code=000
case "$code" in 400|401) ;; *) fail "POST /api/auth/signin answered $code to an empty body, expected 401 or 400" ;; esac

if [ "$failed" -gt 0 ]; then echo "$failed step(s) failed for $SHA at $BASE_URL"; exit 1; fi
echo "live commit $SHA: the home page serves the search form, sign-in runs the new landing code, the removed screens are gone from the commit, and the app routes and sign-in route answer. NOT proven (signed-out check, no test account exists): HOME_SEARCH_FORM=on in the file PROD_RUN_ENV names, the /#app landing of a sign-in, and the signed-in pages"
