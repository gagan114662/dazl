#!/usr/bin/env bash
# Key-recovery drill for issue #696 (docs/RECOVERY.md, "Key recovery", section C). Run from the drill folder
# (~/dazl-keydrill by default): web/ is a checkout of the pinned commit (pinned-commit), offhost/ holds a local copy of
# the newest encrypted backup and config bundle, keys/ holds the three offline keys. The keys are never printed.
#   ./run-key-drill.sh          runs the drill; prints PASS or the failed step; exits 0 only on PASS
#   ./run-key-drill.sh --check  checks the setup without the keys and without running the drill; exits 0 when ready
# DAZL_KEYDRILL_HOME moves the folder (the smoke test uses a scratch one); DAZL_NODE pins a Node 22 binary.
#
# Why each run has its own folder (runs/<time>): a report or log from an earlier run is never read, and two runs never
# write the same file. Why one run at a time: the lock stops a second run from writing the decrypted work folder beside
# the first. Why the verdict comes after the delete step: a key file that cannot be deleted must not leave a PASS
# printed above it. Why the drill's own output goes to a private log: the terminal shows step names only.
set -u
umask 077

DRILL_HOME="${DAZL_KEYDRILL_HOME:-$HOME/dazl-keydrill}"
WEB="$DRILL_HOME/web"
KEYS="$DRILL_HOME/keys"
OFFHOST="$DRILL_HOME/offhost"
PIN="$DRILL_HOME/pinned-commit"
REPORT="$DRILL_HOME/key-drill-report.json"
LOCK="$DRILL_HOME/.key-drill.lock"
# the process id keeps two runs in the same second apart
STAMP="$(date -u +%Y%m%dT%H%M%SZ)-$$"
# the report's started_at carries milliseconds; this bound is the start second, so it sorts before any report of this run
STARTED="$(date -u +%Y-%m-%dT%H:%M:%S).000Z"
WORK="$DRILL_HOME/work-$STAMP"
RUN_DIR="$DRILL_HOME/runs/$STAMP"
RUN_REPORT="$RUN_DIR/report.json"
LOG="$RUN_DIR/drill.log"
VERDICT_FILE="$RUN_DIR/verdict.txt"
KEY_FILES="data-identity.txt config-identity.txt master.key"
CHECK_ONLY=0
[ "${1:-}" = --check ] && CHECK_ONLY=1

drill_pid=""
owns_lock=0
# the decrypted copy and the recovered master key live only in WORK; they go on every exit, interruption included
cleanup() {
  rm -rf -- "$WORK"
  [ "$owns_lock" = 1 ] && rm -rf -- "$LOCK"
  return 0
}
trap cleanup EXIT
# a signal stops only the drill process this run started, waits for it, then exits with the signal's status
on_signal() {
  if [ -n "$drill_pid" ]; then kill -TERM "$drill_pid" 2>/dev/null; wait "$drill_pid" 2>/dev/null; fi
  exit "$1"
}
trap 'on_signal 130' INT
trap 'on_signal 143' TERM
trap 'on_signal 129' HUP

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

# readiness: the checkout is the pinned commit with no edits or untracked files in web/, its dependencies load, the copies are there
[ -f "$WEB/scripts/backup/replacement-drill.mts" ] || refuse "no checkout at $WEB"
[ -f "$PIN" ] || refuse "no pinned-commit file in $DRILL_HOME (write the commit dazl.ai serves into it)"
want="$(tr -d ' \n' < "$PIN")"
have="$(git -C "$DRILL_HOME" rev-parse HEAD 2>/dev/null)" || refuse "$DRILL_HOME is not a git checkout"
[ "$have" = "$want" ] || refuse "the checkout is at ${have:0:12}, not the pinned commit ${want:0:12}"
# every file under web/ must be tracked at the pinned commit; an ignored file is code too, so ignored entries count, except
# the dependencies npm ci installs
stray="$(git -C "$DRILL_HOME" status --porcelain --ignored=matching -- web | grep -v -E '^!! web/node_modules/?$')"
[ -z "$stray" ] || refuse "web/ has changed, untracked or ignored files outside node_modules: restore the pinned commit"
(cd "$WEB" && "$NODE_BIN" -e "require('better-sqlite3')(':memory:').close()") >/dev/null 2>&1 \
  || refuse "better-sqlite3 does not load under Node 22: run npm ci in $WEB"

ls "$OFFHOST"/dazl-backup-*.age.json >/dev/null 2>&1 || refuse "no backup copy in $OFFHOST: fetch the newest copy first"
ls "$OFFHOST"/dazl-config-*.age.json >/dev/null 2>&1 || refuse "no config bundle in $OFFHOST: fetch the newest bundle first"

if [ "$CHECK_ONLY" = 1 ]; then
  echo "READY: Node 22, age, the pinned checkout, the dependencies and both copies are in place."
  echo "Put the three key files in $KEYS (folder 700, files 600), then run ./run-key-drill.sh."
  exit 0
fi

[ -d "$KEYS" ] || refuse "no keys folder at $KEYS (create it with mode 700 and put the three key files in it)"
[ "$(mode_of "$KEYS")" = 700 ] || refuse "the keys folder must be mode 700: chmod 700 $KEYS"
for f in $KEY_FILES; do
  [ -f "$KEYS/$f" ] || refuse "$f is missing from $KEYS"
  [ "$(mode_of "$KEYS/$f")" = 600 ] || refuse "$f must be mode 600: chmod 600 $KEYS/$f"
done

if ! mkdir "$LOCK" 2>/dev/null; then
  holder="$(cat "$LOCK/pid" 2>/dev/null)"
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then refuse "another key drill is running (process $holder)"; fi
  rm -rf -- "$LOCK"
  mkdir "$LOCK" 2>/dev/null || refuse "cannot take the drill lock at $LOCK"
fi
owns_lock=1
echo "$$" > "$LOCK/pid"

mkdir -p "$DRILL_HOME/runs" && mkdir "$RUN_DIR" && chmod 700 "$RUN_DIR" || refuse "cannot make the run folder $RUN_DIR"
rm -f -- "$REPORT"

(
  cd "$WEB" && exec "$NODE_BIN" --experimental-strip-types --no-warnings scripts/backup/replacement-drill.mts \
    --mode keys --offhost "$OFFHOST" \
    --identity "$KEYS/data-identity.txt" --config-identity "$KEYS/config-identity.txt" --key-file "$KEYS/master.key" \
    --work-dir "$WORK" --report "$RUN_REPORT"
) >"$LOG" 2>&1 &
drill_pid=$!
wait "$drill_pid"
drill_exit=$?
drill_pid=""

# the decrypted copy is removed here, not only at exit: a folder that stays is a failed run, never a PASS
rm -rf -- "$WORK"
work_left=0
[ -e "$WORK" ] && work_left=1

# the verdict is read from this run's report only; it is written to VERDICT_FILE and printed after the delete step
"$NODE_BIN" -e '
  const fs = require("node:fs")
  const [file, started, log, drillExit, verdictFile] = process.argv.slice(1)
  const verdict = (line, code) => { fs.writeFileSync(verdictFile, line + "\n"); return code }
  function main() {
    if (!fs.existsSync(file)) return verdict(`FAILED: the drill wrote no report (exit ${drillExit}). Log: ${log}`, 1)
    let r
    try { r = JSON.parse(fs.readFileSync(file, "utf8")) } catch (e) { return verdict(`FAILED: the report does not parse. Log: ${log}`, 1) }
    if (typeof r.started_at !== "string" || r.started_at < started) return verdict(`FAILED: the report is not from this run. Log: ${log}`, 1)
    const steps = Array.isArray(r.steps) ? r.steps : []
    for (const s of steps) console.log(`${s.ok === true ? "ok  " : "FAIL"} ${s.step}`)
    const failedChecks = Object.entries(r.checks || {}).filter(([, v]) => v !== true).map(([k]) => k)
    for (const k of failedChecks) console.log(`FAIL check: ${k}`)
    const pass = drillExit === "0" && r.ok === true && r.mode === "keys" && steps.length > 0 && steps.every(s => s.ok === true) && failedChecks.length === 0
    if (pass) return verdict("PASS", 0)
    const first = steps.find(s => s.ok !== true)
    const why = first ? first.step : drillExit !== "0" ? `the drill exited ${drillExit}` : failedChecks.length ? "check " + failedChecks[0] : "the report"
    return verdict(`FAILED at ${why}. Log: ${log}`, 1)
  }
  process.exitCode = main()
' "$RUN_REPORT" "$STARTED" "$LOG" "$drill_exit" "$VERDICT_FILE"
drill_ok=$?
if [ ! -f "$VERDICT_FILE" ]; then echo "FAILED: the verdict could not be written. Log: $LOG" > "$VERDICT_FILE"; drill_ok=1; fi
if [ "$work_left" = 1 ]; then echo "FAILED: the decrypted work folder could not be removed: $WORK" > "$VERDICT_FILE"; drill_ok=1; fi
if [ -f "$RUN_REPORT" ]; then
  cp -- "$RUN_REPORT" "$REPORT.partial" && mv -- "$REPORT.partial" "$REPORT"
  echo "Report: $REPORT"
fi

printf 'Delete the three key files from %s now? [y/N] ' "$KEYS"
read -r answer || answer=""
removal_failed=0
case "$answer" in
  y|Y|yes|YES)
    for f in $KEY_FILES; do
      rm -f -- "$KEYS/$f"
      if [ -e "$KEYS/$f" ]; then echo "Could not delete $f: it is still in $KEYS."; removal_failed=1; fi
    done
    [ "$removal_failed" = 0 ] && echo "Deleted the three key files. The folder and the report are kept." ;;
  *) echo "Key files kept in $KEYS." ;;
esac

if [ "$removal_failed" = 1 ]; then
  echo "FAILED: the key files could not all be deleted."
  exit 1
fi
cat "$VERDICT_FILE"
exit "$drill_ok"
