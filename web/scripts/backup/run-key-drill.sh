#!/usr/bin/env bash
# Key-recovery drill for issue #696 (docs/RECOVERY.md, "Key recovery", section C). Run from the drill folder
# (~/dazl-keydrill by default), where web/ is a checkout of the commit dazl.ai serves and offhost/ holds a local copy of
# the newest encrypted backup and config bundle. The three offline keys are read from keys/ and never printed.
#   ./run-key-drill.sh            prints PASS or the failed step; exits 0 only on PASS
# DAZL_KEYDRILL_HOME moves the folder (the smoke test uses a scratch one); DAZL_NODE pins a Node 22 binary.
#
# Why this script filters output itself: the drill's own console lines name steps and counts, but a failed step's
# detail is free text, so the drill's full output goes to a log file and only step names reach the terminal.
set -u

DRILL_HOME="${DAZL_KEYDRILL_HOME:-$HOME/dazl-keydrill}"
WEB="$DRILL_HOME/web"
KEYS="$DRILL_HOME/keys"
OFFHOST="$DRILL_HOME/offhost"
REPORT="$DRILL_HOME/key-drill-report.json"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORK="$DRILL_HOME/work-$STAMP"
LOG="$DRILL_HOME/key-drill-$STAMP.log"

refuse() { echo "key drill not run: $*" >&2; exit 2; }

mode_of() {
  if [ "$(uname)" = Darwin ]; then stat -f '%Lp' "$1"; else stat -c '%a' "$1"; fi
}

node_major() { "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null; }

# DAZL_NODE, when set, is the only candidate; else node on PATH, else the Homebrew node@22 install
if [ -n "${DAZL_NODE:-}" ]; then
  NODE_BIN="$DAZL_NODE"
  [ -x "$NODE_BIN" ] || refuse "DAZL_NODE is not an executable: $NODE_BIN"
  [ "$(node_major "$NODE_BIN")" = 22 ] || refuse "DAZL_NODE must be Node 22 (found major $(node_major "$NODE_BIN"))"
else
  NODE_BIN=""
  for c in "$(command -v node 2>/dev/null)" /opt/homebrew/opt/node@22/bin/node; do
    [ -n "$c" ] && [ -x "$c" ] && [ "$(node_major "$c")" = 22 ] && { NODE_BIN="$c"; break; }
  done
  [ -n "$NODE_BIN" ] || refuse "Node 22 is needed (brew install node@22, or set DAZL_NODE to a Node 22 binary)"
fi
command -v age >/dev/null 2>&1 || refuse "age is not installed (brew install age)"

[ -f "$WEB/scripts/backup/replacement-drill.mts" ] || refuse "no checkout at $WEB"
[ -d "$WEB/node_modules" ] || refuse "web dependencies are missing: run npm ci in $WEB"

[ -d "$KEYS" ] || refuse "no keys folder at $KEYS (create it with mode 700 and put the three key files in it)"
[ "$(mode_of "$KEYS")" = 700 ] || refuse "the keys folder must be mode 700: chmod 700 $KEYS"
for f in data-identity.txt config-identity.txt master.key; do
  [ -f "$KEYS/$f" ] || refuse "$f is missing from $KEYS"
  [ "$(mode_of "$KEYS/$f")" = 600 ] || refuse "$f must be mode 600: chmod 600 $KEYS/$f"
done

ls "$OFFHOST"/dazl-backup-*.age.json >/dev/null 2>&1 || refuse "no backup copy in $OFFHOST: fetch the newest copy first"
ls "$OFFHOST"/dazl-config-*.age.json >/dev/null 2>&1 || refuse "no config bundle in $OFFHOST: fetch the newest bundle first"

rm -f "$REPORT"
(
  cd "$WEB" && "$NODE_BIN" --experimental-strip-types --no-warnings scripts/backup/replacement-drill.mts \
    --mode keys --offhost "$OFFHOST" \
    --identity "$KEYS/data-identity.txt" --config-identity "$KEYS/config-identity.txt" --key-file "$KEYS/master.key" \
    --work-dir "$WORK" --report "$REPORT"
) >"$LOG" 2>&1
drill_exit=$?

if [ ! -f "$REPORT" ]; then
  echo "FAILED: the drill wrote no report (exit $drill_exit). Log: $LOG"
  verdict=1
else
  "$NODE_BIN" -e '
    const fs = require("node:fs")
    const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
    const steps = Array.isArray(r.steps) ? r.steps : []
    for (const s of steps) console.log(`${s.ok ? "ok  " : "FAIL"} ${s.step}`)
    const failedChecks = Object.entries(r.checks || {}).filter(([, v]) => v !== true).map(([k]) => k)
    for (const k of failedChecks) console.log(`FAIL check: ${k}`)
    const pass = r.ok === true && r.mode === "keys" && steps.length > 0 && steps.every(s => s.ok === true) && failedChecks.length === 0
    if (pass) console.log("PASS")
    else {
      const first = steps.find(s => s.ok !== true)
      console.log(`FAILED at ${first ? first.step : failedChecks.length ? "check " + failedChecks[0] : "the report"}. Log: ${process.argv[2]}`)
    }
    process.exit(pass ? 0 : 1)
  ' "$REPORT" "$LOG"
  verdict=$?
fi

echo "Report: $REPORT"
printf 'Delete the three key files from %s now? [y/N] ' "$KEYS"
read -r answer || answer=""
case "$answer" in
  y|Y|yes|YES)
    rm -f "$KEYS/data-identity.txt" "$KEYS/config-identity.txt" "$KEYS/master.key"
    echo "Deleted the three key files. The folder and the report are kept." ;;
  *) echo "Key files kept in $KEYS." ;;
esac

exit "$verdict"
