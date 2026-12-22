#!/usr/bin/env bash
# Key-recovery drill for issue #696 (docs/RECOVERY.md, "Key recovery", section C). Run from the drill folder
# (~/dazl-keydrill by default): web/ is a checkout of the pinned commit (pinned-commit), offhost/ holds a local copy of
# the newest encrypted backup and config bundle, keys/ holds the three offline keys. The keys are never printed.
#   ./run-key-drill.sh   prints PASS or the failed step; exits 0 only on PASS (and on a successful key removal, if asked)
# DAZL_KEYDRILL_HOME moves the folder (the smoke test uses a scratch one); DAZL_NODE pins a Node 22 binary.
#
# Why the verdict reads the report of this run only: a report left by an earlier run, or one written before the drill
# exited non-zero, must never print PASS. Why the drill's own output goes to a private log: the terminal shows step names
# only; the log is mode 600 and stays in the drill folder for the owner to read.
set -u
umask 077

DRILL_HOME="${DAZL_KEYDRILL_HOME:-$HOME/dazl-keydrill}"
WEB="$DRILL_HOME/web"
KEYS="$DRILL_HOME/keys"
OFFHOST="$DRILL_HOME/offhost"
PIN="$DRILL_HOME/pinned-commit"
REPORT="$DRILL_HOME/key-drill-report.json"
# the process id keeps two runs in the same second apart: each has its own work folder and log
STAMP="$(date -u +%Y%m%dT%H%M%SZ)-$$"
# the report's started_at carries milliseconds; this bound is the start second, so it sorts before any report of this run
STARTED="$(date -u +%Y-%m-%dT%H:%M:%S).000Z"
WORK="$DRILL_HOME/work-$STAMP"
LOG="$DRILL_HOME/key-drill-$STAMP.log"
KEY_FILES="data-identity.txt config-identity.txt master.key"

# the decrypted copy and the recovered master key live only in WORK; they go on every exit, interruption included
cleanup() { rm -rf -- "$WORK"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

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

# readiness: the checkout is the pinned commit with no edits to web/, its dependencies load, the copies are there
[ -f "$WEB/scripts/backup/replacement-drill.mts" ] || refuse "no checkout at $WEB"
[ -f "$PIN" ] || refuse "no pinned-commit file in $DRILL_HOME (write the commit dazl.ai serves into it)"
want="$(tr -d ' \n' < "$PIN")"
have="$(git -C "$DRILL_HOME" rev-parse HEAD 2>/dev/null)" || refuse "$DRILL_HOME is not a git checkout"
[ "$have" = "$want" ] || refuse "the checkout is at ${have:0:12}, not the pinned commit ${want:0:12}"
git -C "$DRILL_HOME" diff --quiet HEAD -- web || refuse "web/ has local edits: restore the pinned commit"
(cd "$WEB" && "$NODE_BIN" -e "require('better-sqlite3')(':memory:').close()") >/dev/null 2>&1 \
  || refuse "better-sqlite3 does not load under Node 22: run npm ci in $WEB"

[ -d "$KEYS" ] || refuse "no keys folder at $KEYS (create it with mode 700 and put the three key files in it)"
[ "$(mode_of "$KEYS")" = 700 ] || refuse "the keys folder must be mode 700: chmod 700 $KEYS"
for f in $KEY_FILES; do
  [ -f "$KEYS/$f" ] || refuse "$f is missing from $KEYS"
  [ "$(mode_of "$KEYS/$f")" = 600 ] || refuse "$f must be mode 600: chmod 600 $KEYS/$f"
done

ls "$OFFHOST"/dazl-backup-*.age.json >/dev/null 2>&1 || refuse "no backup copy in $OFFHOST: fetch the newest copy first"
ls "$OFFHOST"/dazl-config-*.age.json >/dev/null 2>&1 || refuse "no config bundle in $OFFHOST: fetch the newest bundle first"

rm -f -- "$REPORT"
(
  cd "$WEB" && "$NODE_BIN" --experimental-strip-types --no-warnings scripts/backup/replacement-drill.mts \
    --mode keys --offhost "$OFFHOST" \
    --identity "$KEYS/data-identity.txt" --config-identity "$KEYS/config-identity.txt" --key-file "$KEYS/master.key" \
    --work-dir "$WORK" --report "$REPORT"
) >"$LOG" 2>&1
drill_exit=$?

verdict=1
if [ ! -f "$REPORT" ]; then
  echo "FAILED: the drill wrote no report (exit $drill_exit). Log: $LOG"
else
  "$NODE_BIN" -e '
    const fs = require("node:fs")
    const [file, started, log, drillExit] = process.argv.slice(1)
    let r
    try { r = JSON.parse(fs.readFileSync(file, "utf8")) } catch (e) { console.log(`FAILED: the report does not parse. Log: ${log}`); process.exit(1) }
    if (typeof r.started_at !== "string" || r.started_at < started) { console.log(`FAILED: the report is not from this run. Log: ${log}`); process.exit(1) }
    const steps = Array.isArray(r.steps) ? r.steps : []
    for (const s of steps) console.log(`${s.ok === true ? "ok  " : "FAIL"} ${s.step}`)
    const failedChecks = Object.entries(r.checks || {}).filter(([, v]) => v !== true).map(([k]) => k)
    for (const k of failedChecks) console.log(`FAIL check: ${k}`)
    const pass = drillExit === "0" && r.ok === true && r.mode === "keys" && steps.length > 0 && steps.every(s => s.ok === true) && failedChecks.length === 0
    if (pass) { console.log("PASS"); process.exit(0) }
    const first = steps.find(s => s.ok !== true)
    const why = first ? first.step : drillExit !== "0" ? `the drill exited ${drillExit}` : failedChecks.length ? "check " + failedChecks[0] : "the report"
    console.log(`FAILED at ${why}. Log: ${log}`)
    process.exit(1)
  ' "$REPORT" "$STARTED" "$LOG" "$drill_exit"
  verdict=$?
fi
[ -f "$REPORT" ] && echo "Report: $REPORT"

printf 'Delete the three key files from %s now? [y/N] ' "$KEYS"
read -r answer || answer=""
case "$answer" in
  y|Y|yes|YES)
    removal_failed=0
    for f in $KEY_FILES; do
      rm -f -- "$KEYS/$f"
      if [ -e "$KEYS/$f" ]; then echo "Could not delete $f: it is still in $KEYS."; removal_failed=1; fi
    done
    if [ "$removal_failed" -eq 0 ]; then
      echo "Deleted the three key files. The folder and the report are kept."
    else
      verdict=1
    fi ;;
  *) echo "Key files kept in $KEYS." ;;
esac

exit "$verdict"
