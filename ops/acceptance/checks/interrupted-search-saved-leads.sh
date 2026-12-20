#!/usr/bin/env bash
# #2124 (evidence only): a search cut off mid-run sends its owner to the leads it saved, and one whose charge is unknown is
# never offered a repeat the server refuses. Read-only: one health GET, then the LIVE commit's own code is run here on the
# recorded shape of such a search. The signed-in pages themselves, and a real interruption, are not exercised.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
git archive "$SHA" web/lib web/package.json | tar -x -C "$tmp"
cat > "$tmp/web/check.mts" <<'JS'
const { scanOutcome } = await import('./lib/scan/scan-outcome.ts')
const { plainRun } = await import('./lib/plain-problem.ts')
const id = 'a'.repeat(24), href = `/app/leads?job_id=${id}`
let bad = 0
for (const [error, lead_count, label, text] of [
  ['accounting_uncertain', 4, 'This search ended early. 4 leads are saved.', 'Review saved leads'],
  ['timeout', 1, 'This search ended early. 1 lead is saved.', 'Review saved leads'],
  ['accounting_uncertain', 0, 'This search ended early.', 'Open search'],
  ['source_error', 0, 'This search hit a problem. Try again', 'Try again'],   // control: passes before and after
]) {
  const run = plainRun({ group: 'technical', ...scanOutcome({ id, status: 'failed', error, lead_count }) })
  const want = error === 'source_error' ? '/app/leads' : href
  const ok = run.label === label && run.next?.text === text && run.next?.href === want
  console.log(`${ok ? 'ok' : 'FAIL'}: ${error} with ${lead_count} saved -> "${run.label}" / ${run.next?.text} ${run.next?.href}`)
  if (!ok) bad++
}
process.exit(bad ? 1 : 0)
JS
node --experimental-strip-types --no-warnings "$tmp/web/check.mts"
# Home and the Campaigns list use the same step (their modules need installed packages, so the commit's text is read)
for f in web/lib/run-status.ts:ended_early 'web/lib/journey.ts:endedEarlyStep(o.ended_early)' 'web/app/app/campaigns/campaigns-client.tsx:.map(plainCampaign)'; do
  git grep -q -F -e "${f##*:}" "$SHA" -- "${f%%:*}" || { echo "${f%%:*} in $SHA lacks ${f##*:}"; exit 1; }
done
echo "live commit $SHA: an interrupted search opens its saved leads and is never offered a refused repeat"
