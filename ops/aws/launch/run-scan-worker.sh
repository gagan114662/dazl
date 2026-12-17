#!/usr/bin/env bash
# The production scan worker's start script (#2198; ops/aws/launch/dazl-scan-worker.service). It runs the worker the
# code already has (web/scripts/scan-worker.mts -> lib/scan/worker.ts, #836, proven on staging) from the release that
# serves dazl.ai right now, with that release's own env. Install beside run-release.sh:
#   install -o root -g root -m 755 ops/aws/launch/run-scan-worker.sh /usr/local/lib/dazl-prod/
#
#   run-scan-worker.sh --resolve   as root (the unit's ExecCondition=+): find the live release the way deploy-prod.sh
#                                  does (the port of the dazl.ai block in the Caddyfile, then DAZL_RELEASE in
#                                  /etc/dazl-prod/ports/<port>.conf, which is root-only), read its .release.env AS
#                                  DATA (never sourced as root), and write the release path to $OUT for the app user.
#                                  Exit 1 (the unit is skipped, not failed) when the worker would only idle:
#                                  DAZL_SCAN_SHARED_QUEUE is not exactly 1, or DATABASE_URL is set (the worker serves
#                                  the one-file SQLite store only; lib/scan/worker.ts stays idle on Postgres).
#   run-scan-worker.sh             as the app user (ExecStart): load $OUT, check it again, load the release's
#                                  .release.env and exec the worker. One process, so systemd's MainPID is the worker.
# Exit: 0 resolved | 1 nothing to run (unit skipped) | 2 broken setup (named on stderr).
# Paths can be moved for tests: PROD_CADDYFILE, PROD_CADDY_SITE, PROD_PORTCONF_DIR, SCAN_WORKER_RESOLVED.
set -euo pipefail
CADDY=${PROD_CADDYFILE:-/etc/caddy/Caddyfile}
SITE=${PROD_CADDY_SITE:-dazl.ai, www.dazl.ai}
PORTCONF=${PROD_PORTCONF_DIR:-/etc/dazl-prod/ports}
OUT=${SCAN_WORKER_RESOLVED:-/run/dazl-scan-worker.env}
APP_USER=${PROD_APP_USER:-ubuntu}
RELEASE_RE='^/[A-Za-z0-9._/-]+/dazl-[0-9a-f]{8}-prod$'
say() { echo "run-scan-worker: $*" >&2; }
broken() { say "$1"; exit 2; }

# prints "<flag> <has_database_url>" from a release env file, parsed as KEY=value data (shell-quoted by deploy-prod.sh)
env_facts() {
  python3 -I - "$1" <<'PY'
import shlex, sys
got = {}
for line in open(sys.argv[1], encoding='utf-8'):
    k, sep, v = line.rstrip('\n').partition('=')
    k = k.strip()
    if k.startswith('export '): k = k[7:].strip()
    if sep and k in ('DAZL_SCAN_SHARED_QUEUE', 'DATABASE_URL'):
        try: got[k] = (shlex.split(v) or [''])[0]
        except ValueError: got[k] = '?'
print(got.get('DAZL_SCAN_SHARED_QUEUE', '') or '-', 'yes' if got.get('DATABASE_URL', '').strip() else 'no')
PY
}

check_release() {   # $1 = release dir; exit 1/2 as above
  local dir=$1 flag dburl
  [[ $dir =~ $RELEASE_RE ]] || broken "'$dir' is not a release directory"
  [ -f "$dir/.release.env" ] || broken "$dir has no .release.env"
  [ -f "$dir/web/scripts/scan-worker.mts" ] && [ -f "$dir/web/lib/scan/worker.ts" ] || broken "$dir has no scan worker (web/scripts/scan-worker.mts): a release older than #836"
  read -r flag dburl < <(env_facts "$dir/.release.env")
  if [ "$flag" != 1 ]; then say "DAZL_SCAN_SHARED_QUEUE is not 1 in the live release env: scans run inside the app, no worker (see ops/aws/launch/README.md)"; exit 1; fi
  if [ "$dburl" = yes ]; then say "DATABASE_URL is set in the live release env: lib/scan/worker.ts serves the SQLite store only, so it would idle; not started"; exit 1; fi
}

if [ "${1:-}" = --resolve ]; then
  [ -r "$CADDY" ] || broken "cannot read $CADDY"
  port=$(python3 -I - "$CADDY" "$SITE" <<'PY'
import re, sys
m = re.search(r'(?m)^' + re.escape(sys.argv[2]) + r' \{[ \t]*\n(?:[^}\n]*\n)*?[ \t]*reverse_proxy localhost:(\d+)', open(sys.argv[1]).read())
print(m.group(1) if m else '')
PY
)
  [[ $port =~ ^31[0-9]{2}$ ]] || broken "the \"$SITE\" block of $CADDY names no reverse_proxy localhost:31xx port"
  conf=$PORTCONF/$port.conf
  [ -r "$conf" ] || broken "no $conf: the live port $port has no recorded release"
  dir=$(sed -n 's/^DAZL_RELEASE=//p' "$conf" | head -1)
  check_release "$dir"
  tmp=$(mktemp "$OUT.XXXXXX")
  printf 'DAZL_RELEASE=%s\nDAZL_LIVE_PORT=%s\n' "$dir" "$port" > "$tmp"
  chmod 644 "$tmp"
  mv -f -- "$tmp" "$OUT"
  say "live release on :$port is $dir"
  exit 0
fi
[ $# -eq 0 ] || broken "usage: run-scan-worker.sh [--resolve]"
[ "$(id -un)" != root ] || broken "the worker runs as the app user ($APP_USER), never root"
[ -r "$OUT" ] || broken "no $OUT: the unit's ExecCondition (run-scan-worker.sh --resolve, as root) did not run"
dir=$(sed -n 's/^DAZL_RELEASE=//p' "$OUT" | head -1)
check_release "$dir"
set -a
# shellcheck disable=SC1091
. "$dir/.release.env"
set +a
unset PORT
# the same thread pool as the app (run-release.sh, #1463): a scan's slow lookups must not queue every file read
export UV_THREADPOOL_SIZE=${UV_THREADPOOL_SIZE:-32}
export NODE_ENV=production
cd "$dir/web"
exec node --experimental-strip-types --no-warnings --max-old-space-size="${SCAN_WORKER_HEAP_MB:-768}" scripts/scan-worker.mts
