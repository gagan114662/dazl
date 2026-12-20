#!/usr/bin/env bash
# #2256 (evidence only): no customer screen prints a stored code, and a held email says why and what to do. Read-only: one
# health GET, then the LIVE commit's own screens and wording are read here. The signed-in pages are not opened.
set -euo pipefail
live=$(curl -fsS --max-time 30 "$BASE_URL/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.commit||"")})')
[ "$live" = "$SHA" ] || { echo "live commit is ${live:-unknown}, expected $SHA"; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
git archive "$SHA" web/app/app web/lib web/package.json | tar -x -C "$tmp"
cd "$tmp/web"
[ -f app/app/settings/autopilot-panel.tsx ] || { echo "control failed: the screens of $SHA were not read"; exit 1; }
bad=0
for f in settings/autopilot-panel settings/replies-panel inbox/inbox-client inbox/conversion-panel outreach/sequences-client leads/qualify-preview follow-ups/followups-client social/social-client settings/lifecycle-panel; do
  if grep -qE "\.replace(All)?\((/_/g|'_'), ' '\)|Failed \(\{s\.error\}\)|\(\{st\.status\}\)|\\$\{j\.(error|state\})|\{m\.status\}|Stopped \(\\$\{t\.stopped\}\)" "app/app/$f.tsx"; then echo "FAIL: $f prints a stored code"; bad=1; else echo "ok: $f"; fi
done
[ -f lib/plain-codes.ts ] || { echo "FAIL: $SHA has no shared wording (web/lib/plain-codes.ts)"; exit 1; }
cat > check.mts <<'JS'
const { activityText } = await import('./lib/plain-codes.ts')
let bad = 0
for (const [action, detail, want] of [
  ['held_warmup', 'needs your approval', /^Email held: your first emails need your approval\. Review it/],
  ['held_stop_check_unavailable', 'stop_check_unavailable', /^Email held: we could not check for replies.*press Resume in Settings to try again$/],
  ['paused', 'gmail_reconnect_needed', /^Paused: Gmail needs to be reconnected in Settings$/],
] as const) {
  const t = activityText(action, detail), ok = want.test(t)
  console.log(`${ok ? 'ok' : 'FAIL'}: ${action} -> "${t}"`)
  if (!ok) bad++
}
process.exit(bad ? 1 : 0)
JS
node --experimental-strip-types --no-warnings check.mts || bad=1
[ "$bad" = 0 ] || exit 1
echo "live commit $SHA: stored codes are shown in plain words"
