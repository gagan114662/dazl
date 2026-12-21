#!/usr/bin/env bash
# The stable entry point of the production backup units (issue #1080). install-prod.sh copies this file and
# live-release.sh to /usr/local/lib/dazl-backup/; the systemd units run the installed copy, so a unit never names a
# release directory (every deploy creates a new one and prunes old ones).
#   prod-run.sh backup   the hourly backup: the LIVE release's own ops/backup/run-backup.sh, with WEB_DIR set to it
#   prod-run.sh check    the freshness check: the LIVE release's scripts/backup/backup-check.mts
# Settings come from /etc/dazl-backup/env (the unit's EnvironmentFile). WEB_DIR there is ignored: it is always the live
# release. Runs as the app user; reads the database, never writes it. Exit: the job's own exit code; 1 when the live
# release cannot be told (live-release.sh says why).
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
job=${1:-}
case "$job" in backup|check) ;; *) echo "usage: prod-run.sh backup|check" >&2; exit 2 ;; esac
# The scheduled producer can fail before the release's run-backup.sh starts. Preserve that failure for the next check once
# routing recovers. A failed checker must never replace a producer's more specific marker.
record() {
  [ "$job" = backup ] && [ -n "${BACKUP_DIR:-}" ] || return 0
  local failure=$BACKUP_DIR/.backup-run-failed tmp=
  if ! tmp=$(mktemp "$failure.XXXXXX") ||
     ! printf '%s\n' "$1" > "$tmp" ||
     ! mv -f -- "$tmp" "$failure"; then
    echo "prod-run: could not record the failure for backup-check" >&2
    if [ -n "$tmp" ]; then rm -f -- "$tmp" || true; fi
  fi
}
release=$(bash "$here/live-release.sh") || { rc=$?; record setup; exit "$rc"; }
# The live release is resolved again on every run; a deploy, the #1083 move, a half-done move or a rollback can change who
# can write it after this unit was installed. Its code runs only as its owner, and only when nothing the job executes or
# loads can be changed by anyone else: code-trust.sh states the invariant, what it checks and its trust boundary.
me=$(id -un)
refuse() { echo "prod-run: the live release ${release:-?} is not run as $me: $1" >&2; record owner; exit 1; }
release=$(readlink -f -- "$release") && [ -d "$release" ] || refuse "it cannot be resolved"
owner=$(stat -c %U -- "$release") || refuse "its owner cannot be read"
[ "$owner" = "$me" ] || refuse "it belongs to $owner; install the units for $owner (ops/backup/install-prod.sh)"
# where code can come from: the release (run-backup.sh, create-backup.ts, restore-drill.ts, prune-backups.mts,
# offhost-copy.sh, backup-check.mts, all they import, node_modules); node_modules folders Node also searches above it;
# Node's global folders (~/.node_modules, ~/.node_libraries, <prefix>/lib/node) and NODE_PATH; every PATH directory
roots=("$release")
d=$(dirname -- "$release")
while :; do [ ! -e "$d/node_modules" ] || roots+=("$d/node_modules"); [ "$d" = / ] && break; d=$(dirname -- "$d"); done
home=$(getent passwd "$me" | cut -d: -f6) || home=
node=$(command -v node) && node=$(readlink -f -- "$node") || refuse "node cannot be found"
for x in ${home:+"$home/.node_modules" "$home/.node_libraries"} "$(dirname -- "$(dirname -- "$node")")/lib/node"; do
  [ ! -e "$x" ] || roots+=("$x")
done
IFS=: read -ra extra <<< "${NODE_PATH:-}:$PATH"
for x in "${extra[@]}"; do [ -z "$x" ] || [ ! -e "$x" ] || roots+=("$x"); done
# shellcheck source=code-trust.sh
. "$here/code-trust.sh"
why=$(code_trust "$me" "${roots[@]}") || refuse "${why:-the code cannot be checked}. Its code may only be changeable by $me or by root"
export WEB_DIR=$release/web
: "${BACKUP_DIR:?BACKUP_DIR: where local backups go (/etc/dazl-backup/env)}"
if [ "$job" = backup ]; then
  exec bash "$release/ops/backup/run-backup.sh"
fi
cd "$WEB_DIR"
exec node --experimental-strip-types --no-warnings scripts/backup/backup-check.mts --dir "$BACKUP_DIR" --max-age-s "${BACKUP_MAX_AGE_S:-7200}" --drill-max-age-s "${DRILL_MAX_AGE_S:-7200}"
