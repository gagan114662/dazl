#!/usr/bin/env bash
# One scheduled backup (issue #360; docs/RECOVERY.md). Run hourly by dazl-backup.timer, as the app's user.
#   1. create-backup.ts: an online, consistent snapshot of DB_PATH into BACKUP_DIR with its sidecar
#   2. restore-drill.ts on that file: it must restore faithfully (content), or the run fails. Its report goes to
#      DRILL_REPORT (default $BACKUP_DIR/drill-report.json), on failure too: backup-check.mts's drill leg reads that
#      same path, so a failing drill is named in the alert, not just a non-zero unit in the journal
#   3. offhost-copy.sh, when OFFHOST_DEST is set: the encrypted copy, read back and hash-checked
# Settings come from the environment (dazl-backup.service EnvironmentFile; no secrets needed: the off-host recipients
# are PUBLIC keys and the database is read, never written).
#   4. prune-backups.mts, ONLY when BACKUP_RETENTION=1 (the owner approves the numbers in docs/RECOVERY.md, the first mate sets
#      the flag): deletes local backups and off-host copies beyond RETAIN_* and refuses whole while the newest backup
#      or its drill is in doubt. Unset or anything else: nothing is ever deleted (backups accumulate; the disk alert is
#      the backstop). dazl-backup-check.timer alerts when backups stop or fail.
# Exit 0 = all steps passed. A failed run stays visible to the next scheduled check (#825).
set -euo pipefail
: "${BACKUP_DIR:?BACKUP_DIR: where local backups go}"
# A snapshot failure can leave a recent, passing drill report in place. Keep the actual
# report intact and atomically publish only a fixed stage name, never stderr or paths.
failure=$BACKUP_DIR/.backup-run-failed
stage=setup
record_failure() {
  local rc=$? tmp
  [ "$rc" -ne 0 ] || return 0
  if ! tmp=$(mktemp "$failure.XXXXXX") ||
     ! printf '%s\n' "$stage" > "$tmp" ||
     ! mv -f -- "$tmp" "$failure"; then
    echo "run-backup: could not record the failed step for backup-check" >&2
    if [ -n "$tmp" ]; then rm -f -- "$tmp" || true; fi
  fi
  exit "$rc"
}
trap record_failure EXIT
trap 'exit 143' TERM
: "${DB_PATH:?DB_PATH: the live database}" "${WEB_DIR:?WEB_DIR: the live release web/ directory}"
here=$(cd "$(dirname "$0")" && pwd)
cd "$WEB_DIR"
stage=create-backup
out=$(node --experimental-strip-types --no-warnings scripts/backup/create-backup.ts --source "$DB_PATH" --dest-dir "$BACKUP_DIR" --json)
b=$(printf '%s' "$out" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).backupPath)')
stage=restore-drill
DRILL_REPORT="${DRILL_REPORT:-$BACKUP_DIR/drill-report.json}"
mkdir -p "$(dirname "$DRILL_REPORT")"
node --experimental-strip-types --no-warnings scripts/backup/restore-drill.ts --backup "$b" --report "$DRILL_REPORT" >/dev/null || { echo "run-backup: restore drill FAILED for $(basename "$b") (report $DRILL_REPORT)" >&2; exit 1; }
stage=offhost-copy
if [ -n "${OFFHOST_DEST:-}" ]; then bash "$here/offhost-copy.sh" "$b"; else echo "run-backup: OFFHOST_DEST not set: local backup only (not off-host)" >&2; fi
stage=retention
if [ "${BACKUP_RETENTION:-}" = 1 ]; then
  node --experimental-strip-types --no-warnings scripts/backup/prune-backups.mts --dir "$BACKUP_DIR" --drill-report "$DRILL_REPORT" ${OFFHOST_DEST:+--offhost "$OFFHOST_DEST"} || { echo "run-backup: retention refused or failed (backup itself is fine; see the JSON line above)" >&2; exit 1; }
fi
# An attempted retry does not heal a failure. Clear it only after every configured step passed.
stage=completion
rm -f -- "$failure"
printf '{"level":"info","type":"backup","ok":true,"backup":"%s","offhost":%s}\n' "$(basename "$b")" "$([ -n "${OFFHOST_DEST:-}" ] && echo true || echo false)"
