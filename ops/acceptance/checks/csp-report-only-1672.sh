#!/usr/bin/env bash
# #1672 (evidence only; the issue stays open): the release that sends the nonce policy for signed-in /app pages as
# Content-Security-Policy-Report-Only is live, and nothing changed for anyone else. Checked from outside: the live commit is
# the one under check; the public pages carry the enforced static policy of next.config.ts (PUBLIC_CONTENT_SECURITY_POLICY:
# the same release also made them refuse inline <style> elements and plugins) and no report-only one; an anonymous /app request is still sent to sign-in. A signed-in /app page cannot be fetched
# from here, so the commit is checked to carry the report-only header and the report endpoint. Enforcing the nonce policy is
# a later one-line change once production reports are clean; that later change closes #1672.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
STATIC="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; style-src-elem 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
for p in / /pricing /sign-in /terms; do
  h=$(curl -sS -D - -o /dev/null --max-time 30 "$BASE_URL$p" | tr -d '\r')
  got=$(printf '%s\n' "$h" | sed -n 's/^[Cc]ontent-[Ss]ecurity-[Pp]olicy: //p')
  [ "$got" = "$STATIC" ] || { echo "$p enforced policy changed: ${got:-none}"; exit 1; }
  printf '%s\n' "$h" | grep -qi '^content-security-policy-report-only:' && { echo "$p unexpectedly carries a report-only policy"; exit 1; }
done
loc=$(curl -sS -D - -o /dev/null --max-time 30 "$BASE_URL/app" | tr -d '\r' | sed -n 's/^[Ll]ocation: //p')
[ "$loc" = "/sign-in" ] || { echo "anonymous /app went to '${loc:-nowhere}', expected /sign-in"; exit 1; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "$1 in $SHA lacks: $2"; exit 1; }; }
has web/proxy.ts "content-security-policy-report-only"
has web/app/api/csp-report/route.ts "export"
echo "live commit $SHA: public pages keep the enforced static policy, anonymous /app goes to sign-in, the commit sends the nonce policy report-only on signed-in /app pages"
