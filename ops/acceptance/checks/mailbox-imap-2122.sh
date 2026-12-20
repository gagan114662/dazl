#!/usr/bin/env bash
# #2122 (evidence only; the issue stays open): the release that reads replies over IMAP for a mailbox connected with an
# app password is live. Read-only and signed out, because no check here signs in: the live commit is the one under check;
# the mailbox settings and reply routes answer and still refuse a visitor who is not signed in, for reading and for
# saving; and the commit carries the reader, its scheduled entry, the migration and the provider notes.
# NOT proven here: that a real Gmail or other mailbox connects, sends and has its replies read. That needs a signed-in
# walk with a real mailbox, and that walk is what closes #2122.
set -euo pipefail
: "${BASE_URL:?}" "${SHA:?}"
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "FAIL: live commit is ${live:-unknown}, expected $SHA"; exit 1; }
for p in /api/settings/smtp /api/outreach/replies /api/outreach/conversion /api/home/results; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 "$BASE_URL$p")
  [ "$code" = 401 ] || { echo "FAIL: signed-out GET $p answered $code, expected 401"; exit 1; }
done
code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 -X PUT -H 'content-type: application/json' -d '{}' "$BASE_URL/api/settings/smtp")
[ "$code" = 401 ] || { echo "FAIL: signed-out PUT /api/settings/smtp answered $code, expected 401"; exit 1; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "FAIL: $1 in $SHA lacks: $2"; exit 1; }; }
has web/lib/email/imap-client.ts "EXAMINE INBOX"
has web/app/api/internal/tick/route.ts "syncMailboxReplies"
has web/lib/db/migrations/pg/0101_mailbox_imap_cursor.sql "imap_last_uid"
has web/lib/email/provider-notes.ts "connectFailure"
has web/lib/outreach/reply-reading.ts "repliesObserved"
echo "live commit $SHA: mailbox and reply routes answer and refuse a signed-out visitor; the commit carries the IMAP reader, its scheduled entry and migration 0101. NOT proven: a real mailbox connecting, sending and being read"
