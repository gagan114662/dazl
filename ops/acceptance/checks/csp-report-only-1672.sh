#!/usr/bin/env bash
# #1672 (evidence only; the issue stays open): the release that sends the nonce policy for signed-in /app pages as
# Content-Security-Policy-Report-Only is live, and nothing changed for anyone else. Checked from outside: the live commit is
# the one under check; the public pages answer 200 with the enforced policy that commit's own next.config.ts declares for them
# (read from the commit, never copied here), no report-only one, and no inline <style> element, which that policy would block;
# an anonymous /app request is still sent to sign-in. A signed-in /app page cannot be fetched from here, so the commit is
# checked to declare the report-only header and the report endpoint. This historical check rejects releases that enforce it;
# a signed-in browser check is needed to validate those releases.
set -euo pipefail
if ! git grep -q -F -x "const CSP_HEADER = 'content-security-policy-report-only'" "$SHA" -- web/proxy.ts; then
  echo "web/proxy.ts in $SHA does not declare the report-only policy; this historical check cannot validate it"
  exit 1
fi
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
# the release (non-development) value of PUBLIC_CONTENT_SECURITY_POLICY in the commit under check
POLICY=$(git show "$SHA:web/next.config.ts" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const m=[...s.matchAll(/^const PUBLIC_CONTENT_SECURITY_POLICY = process\.env\.NODE_ENV === .development. \? LEGACY_CONTENT_SECURITY_POLICY\s*:\s*"([^"\n]+)"/gm)]
  if(m.length!==1||!m[0][1].startsWith("default-src ")){console.error("cannot read PUBLIC_CONTENT_SECURITY_POLICY from web/next.config.ts");process.exit(1)}
  console.log(m[0][1])})') || { echo "no expected public policy could be read from $SHA"; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
for p in / /pricing /sign-in /terms; do
  code=$(curl -sS -D "$tmp/h" -o "$tmp/body" -w '%{http_code}' --max-time 30 "$BASE_URL$p")
  [ "$code" = 200 ] || { echo "$p answered $code, expected 200"; exit 1; }
  got=$(tr -d '\r' < "$tmp/h" | sed -n 's/^[Cc]ontent-[Ss]ecurity-[Pp]olicy: //p')
  [ "$got" = "$POLICY" ] || { echo "$p does not enforce the policy of $SHA: got '${got:-none}', expected '$POLICY'"; exit 1; }
  if grep -qi '^content-security-policy-report-only:' "$tmp/h"; then echo "$p unexpectedly carries a report-only policy"; exit 1; fi
  # elements only: text inside a script or a comment is not a <style> element
  n=$(node -e 'const h=require("fs").readFileSync(process.argv[1],"utf8");if(!/<html[\s>]/i.test(h))process.exit(1);console.log((h.replace(/<!--[\s\S]*?-->/g,"").replace(/<script[\s>][\s\S]*?<\/script\s*>/gi,"").match(/<style[\s>\/]/gi)||[]).length)' "$tmp/body") || { echo "$p is not an HTML page"; exit 1; }
  [ "$n" = 0 ] || { echo "$p has $n inline <style> element(s), which the enforced policy blocks"; exit 1; }
done
loc=$(curl -sS -D - -o /dev/null --max-time 30 "$BASE_URL/app" | tr -d '\r' | sed -n 's/^[Ll]ocation: //p')
[ "$loc" = "/sign-in" ] || { echo "anonymous /app went to '${loc:-nowhere}', expected /sign-in"; exit 1; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "$1 in $SHA lacks: $2"; exit 1; }; }
has web/app/api/csp-report/route.ts "export"
echo "live commit $SHA: 4 public pages answer 200 with the policy that commit declares and 0 inline <style> elements, anonymous /app goes to sign-in, the commit sends the nonce policy report-only on signed-in /app pages"
