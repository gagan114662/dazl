#!/usr/bin/env bash
# #2173: a health check that tests real work, and failed scans are reported. The release that is live is the commit under
# check; /api/health/deep answers on production with its three named checks, and the database write check passes; the
# plain /api/health still answers as it did. A scan that is stuck right now makes the deep check answer 503 by design, so
# the status is accepted either way and the body is what is checked. The failure reporting cannot be triggered from
# outside without failing a real scan: the commit is checked to carry it.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);if(j.ok!==true){console.error("plain health is not ok");process.exit(1)}console.log(j.commit||j.sha||j.build?.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
curl -sS --max-time 30 "$BASE_URL/api/health/deep" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  let j; try { j = JSON.parse(s) } catch { console.error("deep health did not answer JSON"); process.exit(1) }
  const c = j.checks || {}
  for (const k of ["db_write","scan_progress","provider_credential"]) if (!c[k] || typeof c[k].ok !== "boolean") { console.error("deep health lacks the check: "+k); process.exit(1) }
  if (c.db_write.ok !== true) { console.error("deep health: the database write check failed: "+(c.db_write.reason||"")); process.exit(1) }
  if (/sk-ant|Bearer |password/i.test(s)) { console.error("deep health answer contains something that looks like a secret"); process.exit(1) }
  console.log("deep health answered: ok="+j.ok+" db_write=ok scan_progress="+(c.scan_progress.ok?"ok":"not ok")+" provider_credential="+(c.provider_credential.ok?"present":"missing"))
})'
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "$1 in $SHA lacks: $2"; exit 1; }; }
has web/lib/scan/failure-report.ts "reported"
has web/lib/db/pg-inventory.ts "lib/scan/failure-report.ts:reported"
echo "live commit $SHA serves the deep health check and carries failed-scan reporting"
