#!/usr/bin/env bash
# #1708 (evidence only; the issue stays open): the release whose follow-up sequences send from an app-password mailbox and
# stop on a reply read over IMAP is live. Read-only and signed out, because no check here signs in: the live commit is the
# one under check, the sequences route still refuses a visitor who is not signed in, and the commit carries the code.
# NOT proven here: a real sequence. #1708 asks for a two-step sequence to a test inbox whose reply cancels step 2.
set -euo pipefail
: "${BASE_URL:?}" "${SHA:?}"
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "FAIL: live commit is ${live:-unknown}, expected $SHA"; exit 1; }
for m in GET POST; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 -X "$m" "$BASE_URL/api/outreach/sequences")
  [ "$code" = 401 ] || { echo "FAIL: signed-out $m /api/outreach/sequences answered $code, expected 401"; exit 1; }
done
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "FAIL: $1 in $SHA lacks: $2"; exit 1; }; }
has web/lib/outreach/sequences.ts "await syncImapReplies(db, tenantId"
has web/lib/outreach/sequences.ts "await sendSmtpMessage(creds!"
has web/lib/outreach/scheduler-readiness.ts "id: 'mailbox_reading'"
echo "live commit $SHA: the sequences route refuses a signed-out visitor and the commit sends steps from an app-password mailbox after reading it for replies. NOT proven: a real two-step sequence stopped by a real reply"
