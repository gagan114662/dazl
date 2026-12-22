#!/usr/bin/env bash
# dazl.ai production deploy, v2 (2026-11-13, after the 14:20Z outage). Run as root by the installed installer
# (ops/release/installer.sh), from the unpacked copy of the commit being released, so these scripts and the app
# come from one commit.
#
#   deploy-prod.sh <40-hex sha>    blue/green deploy of the PREBUILT build of <sha> (never builds on the box)
#   deploy-prod.sh --rollback      point dazl.ai back at the previous release (still running), verified; then the home page's
#                                  bridge is asked whether its searches reach it too (never undone for that: it ends non-zero and says so)
#   deploy-prod.sh --stop-port P   stop the release on port P to free memory; REFUSES if Caddy points at P
#   deploy-prod.sh --status        live port, both ports' commit/instance, unit states, rollback target
#   --bridge-check=warn            with a deploy or --rollback: log a failed bridge check instead of acting on it (see bridge_check)
#
# Exit status: 0 done | 1 refused, or failed (see the final routing and boot diagnostics) | 3 --rollback only:
# the rollback SUCCEEDED and stands, and the check after it failed: the home page's searches do not reach the rolled-back release.
#
# Deploy steps (any failure before the switch leaves dazl.ai untouched; on failure after switching, return only to a verified fallback):
#   0. preflight: one deploy at a time (global lock), live port read from Caddy, live release answers, enough RAM
#   1. verified sqlite .backup of the prod DB (online backup API + integrity_check), BEFORE anything else changes
#   2. pull-release.sh fetch: download the GitHub-built prebuilt artifact, verify size + sha256 + .build-commit
#   3. source checkout + pull-release.sh extract (as the app user); env = live process env + run env, parsed as data
#   4. migrate (as the app user)
#   5. free the SPARE port: stop whatever release runs there (never the live port), wait until the port is closed
#   6. start dazl-prod@<spare>.service: a supervised systemd unit (Restart=on-failure), NOT a child of this script,
#      so it survives the deploy/ops door exiting. Wait until /api/health = sha AND the listener is that unit's process
#   7. local smoke on the spare port (/, /sign-in = 200)
#   8. enable and verify the target at boot, then switch Caddy: write Caddyfile.next, caddy validate, swap, reload (restore + reload on failure)
#   9. public smoke (/, /sign-in = 200, /api/health commit = sha, instance = the new process), then a stability window
#      (unit still active, no restarts, public still = sha). Any failure: switch Caddy back to the old port, verify it,
#      then stop the failed new unit. The same for the home page's bridge (GetFoolish/dazl-qa#49): asked, after the switch and
#      again after the window, which release a home-page search reaches; anything but the new one switches back
#  10. verify the target is still enabled, disable and verify the old port at boot (it keeps running), record state
#
# Invariant: this script never stops the port Caddy points at, and never stops the port it just started while Caddy
# points at it (stop_port() re-reads the Caddyfile and refuses).
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SELF=$HERE/$(basename "${BASH_SOURCE[0]}")
PULL=$HERE/pull-release.sh
RUNNER=$HERE/run-release.sh
PAGES=$HERE/check-pages.py   # #1116: can a stranger use /sign-up (the page, its form, every bundle it names)
HYD=$HERE/check-hydration.mjs   # #1116: did React attach to the sign-up / sign-in forms (a real headless browser, as the app user)
BRIDGE=$HERE/check-bridge.py   # GetFoolish/dazl-qa#49: do the home page's searches reach the release Caddy now serves
OPS_DIR=$(dirname -- "$HERE")
VERDICT=$OPS_DIR/health-smoke.mjs     # the one health verdict
CARRY=$OPS_DIR/carry-static.sh        # the previous release's page files
PUBLISH=$OPS_DIR/publish-static.py    # both live releases' page files, in a folder the web server serves ahead of the app processes
STATIC_DIR=${PROD_STATIC_DIR:-/var/lib/dazl-static}
# The home page's bridge (GetFoolish/dazl-next, unit dazl-next-compat): it carries a visitor's search into this app on loopback and reads
# the live port from $CADDY for every request. Nothing here restarts or reconfigures it; it is asked, on loopback, what it reaches.
BRIDGE_URL=${PROD_BRIDGE_URL:-http://127.0.0.1:3110}
# Dec 2026: the bridge is only asked on a box that has it. dazl.ai/ is now this app's own landing page, served through Caddy (the public
# smoke checks it), and the box may have no dazl-next-compat at all. When systemd has never heard of $BRIDGE_UNIT (LoadState not-found) AND
# nothing listens on the bridge's port, there is no home-page bridge to follow the release: the check says so and passes. An installed unit
# that is stopped, failed or masked, or anything listening on the port, is still asked and still fatal.
BRIDGE_UNIT=${PROD_BRIDGE_UNIT:-dazl-next-compat.service}
CADDY=${PROD_CADDYFILE:-/etc/caddy/Caddyfile}
CADDY_SITE=${PROD_CADDY_SITE:-dazl.ai, www.dazl.ai}          # the site block whose reverse_proxy port is switched
CADDY_RELOAD=${PROD_CADDY_RELOAD:-systemctl reload caddy}
OPS=${PROD_OPS_DIR:-/etc/dazl-ops}
STATE=$OPS/prod-state
PORTCONF=${PROD_PORTCONF_DIR:-/etc/dazl-prod/ports}             # fixed: the unit template reads it
DB=${PROD_DB:-/srv/dazl-prod/dazl-data/dazl-pr16.db}
RELEASE_ROOT=${PROD_RELEASE_ROOT:-/srv/dazl-prod}
RELEASE_ROOT=${RELEASE_ROOT%/}
BACKUPS=${PROD_BACKUP_DIR:-/var/lib/dazl-prod-backups}
KEEP_BACKUPS=${PROD_KEEP_BACKUPS-3}
APP_USER=${PROD_APP_USER:-dazl-prod}               # #1083: no shell, no sudo (dazl-prod@.service User=)
RUN_ENV=${PROD_RUN_ENV:-/srv/dazl-prod/dazl-pr16-run.env}
REPO_URL=${PROD_REPO_URL:-https://github.com/gagan114662/dazl.git}
PUBLIC_URL=${PROD_PUBLIC_URL:-https://dazl.ai}
PORTS=${PROD_PORTS:-3104 3105}
SMOKE_PATHS=${PROD_SMOKE_PATHS:-/ /sign-in}
STABLE_S=${PROD_STABLE_S:-15}
MIN_AVAIL_MB=${PROD_MIN_AVAIL_MB:-300}
ENABLE_AT_BOOT=${PROD_ENABLE_AT_BOOT:-1}
PRUNE=${PROD_PRUNE:-1}
GLOBAL_LOCK=/run/lock/dazl-prod-deploy.lock
export PROD_MIN_FREE_BYTES=${PROD_MIN_FREE_BYTES:-3221225472}

log() { echo "$(date -Is) $*"; }
die() { log "FAIL: $*"; exit 1; }
as_user() { local u=$1; shift; if [ "$(id -un)" = "$u" ]; then "$@"; else sudo -u "$u" -- "$@"; fi; }
as_app() { as_user "$APP_USER" "$@"; }
CURRENT_LINK=${PROD_CURRENT_LINK:-$RELEASE_ROOT/dazl-current}
# Points $CURRENT_LINK at release $1 (a directory under $RELEASE_ROOT), or removes the link when there is none. Never fatal: a switch
# that worked is not undone for a convenience link.
point_current() {
  local d=${1:-}
  if [ -n "$d" ] && [ -d "$d" ] && [ ! -L "$d" ] && [[ $d == "$RELEASE_ROOT"/dazl-*-prod ]]; then
    ln -sfn -- "$d" "$CURRENT_LINK.next" && mv -Tf -- "$CURRENT_LINK.next" "$CURRENT_LINK" && log "$CURRENT_LINK -> $d" && return 0
    log "WARNING: could not point $CURRENT_LINK at $d"; return 0
  fi
  [ -L "$CURRENT_LINK" ] && [ ! -e "$CURRENT_LINK" ] && rm -f -- "$CURRENT_LINK" && log "removed $CURRENT_LINK: it pointed at a deleted folder"
  return 0
}
# #1116: the headless-browser hydration check (check-hydration.mjs), as the app user (its ~/.cache/ms-playwright has the browser). Fatal by
# default; PROD_HYDRATION_CHECK=warn only logs a failure. Its proof-only HYDRATION_CHECK_BLOCK is never passed on.
[[ ${PROD_HYDRATION_CHECK:-fatal} =~ ^(fatal|warn)$ ]] || { echo "PROD_HYDRATION_CHECK must be fatal or warn" >&2; exit 1; }
# Bounded twice (the script's own 90 s watchdog, then timeout 120 s), never handed the deploy lock (fd 8). $2 = tries (the public check after the
# switch tries twice, 5 s apart, before the rollback: a cold first load must not roll back a good release).
hydration_check() {
  local t tries=${2:-1}
  for t in $(seq 1 "$tries"); do
    as_app timeout -k 5 120 env -u HYDRATION_CHECK_BLOCK HYDRATION_CHECK_DEADLINE_S=90 node "$HYD" "$1" 8>&- && return 0
    [ "$t" -lt "$tries" ] && { log "hydration check try $t on $1 failed; trying again"; sleep 5; }
  done
  [ "${PROD_HYDRATION_CHECK:-fatal}" = warn ] && { log "WARNING: the hydration check failed on $1 (PROD_HYDRATION_CHECK=warn: not fatal)"; return 0; }
  return 1
}
# GetFoolish/dazl-qa#49: does a search from the home page reach commit $1 on port $2? Asks the bridge (check-bridge.py: GET /live-app, a few
# tries); starts no search. Fatal by default; PROD_BRIDGE_CHECK=warn only logs a failure, =off does not ask (a box without the home page).
# --bridge-check=fatal|warn|off, anywhere on the command line, sets it for this run: sudo does not carry the environment, so this is how the
# deploy workflow's bridge_check input (and an ops door that passes it on) reaches here. THE ESCAPE HATCH for when the bridge is down for a
# reason that has nothing to do with the app, and the app must still be deployed: warn deploys and logs the failed check. Default: enforced.
# The deploy key's forced command on the box hands everything after the script's path over as ONE argument, so the workflow's
# "--bridge-check=warn <sha>" arrived as a single word and failed the value check (prod-deploy #116). Split exactly that shape and
# nothing else: a single line whose every word is a 40-hex sha or --bridge-check=fatal|warn|off. Anything else is left as it came.
if [ $# -eq 1 ] && [[ $1 == *[[:space:]]* ]] && [[ $1 != *$'\n'* ]]; then
  read -r -a WORDS <<<"$1"; ONE_ARG_OK=0; [ ${#WORDS[@]} -ge 2 ] && ONE_ARG_OK=1
  for w in ${WORDS[@]+"${WORDS[@]}"}; do [[ $w =~ ^([0-9a-f]{40}|--bridge-check=(fatal|warn|off))$ ]] || ONE_ARG_OK=0; done
  [ "$ONE_ARG_OK" = 1 ] && set -- "${WORDS[@]}"
fi
ARGS=(); for a in "$@"; do case "$a" in --bridge-check=*) PROD_BRIDGE_CHECK=${a#--bridge-check=} ;; *) ARGS+=("$a") ;; esac; done
set -- ${ARGS[@]+"${ARGS[@]}"}
[[ ${PROD_BRIDGE_CHECK-fatal} =~ ^(fatal|warn|off)$ ]] || { echo "PROD_BRIDGE_CHECK must be fatal, warn or off" >&2; exit 1; }
[[ $BRIDGE_URL =~ ^http://127\.0\.0\.1:[1-9][0-9]{1,4}$ ]] || { echo "PROD_BRIDGE_URL must be http://127.0.0.1:<port>" >&2; exit 1; }
[[ $BRIDGE_UNIT =~ ^[A-Za-z0-9@._-]+\.service$ ]] || { echo "PROD_BRIDGE_UNIT must be a systemd unit name ending .service" >&2; exit 1; }
# 0 = this box has no home-page bridge: systemd does not know $BRIDGE_UNIT and ss ran and found nothing listening on the bridge's port.
# Anything else (ss failing included) = ask it.
bridge_absent() {
  local listening
  [ "$(systemctl show -p LoadState --value "$BRIDGE_UNIT" 2>/dev/null)" = not-found ] || return 1
  listening=$(ss -l -t -n -H "sport = :${BRIDGE_URL##*:}" 2>/dev/null) || return 1   # ss failed: cannot say the port is free, so ask
  [ -z "$listening" ]
}
bridge_check() {
  [ "${PROD_BRIDGE_CHECK-fatal}" = off ] && { log "NOT CHECKED (PROD_BRIDGE_CHECK=off): whether home-page searches reach $1 on :$2"; return 0; }
  bridge_absent && { log "NOT CHECKED: this box has no home-page bridge ($BRIDGE_UNIT is not installed and nothing listens on ${BRIDGE_URL##*:}); dazl.ai/ is this app's own page, checked by the public smoke"; return 0; }
  timeout -k 5 60 python3 -I "$BRIDGE" "$BRIDGE_URL" "$1" "$2" 8>&- && return 0
  [ "${PROD_BRIDGE_CHECK-fatal}" = warn ] && { log "WARNING: home-page searches do not reach $1 on :$2 (PROD_BRIDGE_CHECK=warn: not fatal)"; return 0; }
  return 1
}
[[ ${PROD_HEALTH_MAX_TIME:-10} =~ ^[1-9][0-9]?$ ]] || { echo "PROD_HEALTH_MAX_TIME must be 1-99 seconds" >&2; exit 1; }
# Prints "<commit> <instance>", or "- -" when the check fails. Identity reads can still report an unhealthy live build.
health() {
  local response
  response=$(curl -s --connect-timeout 5 --max-time "${PROD_HEALTH_MAX_TIME:-10}" -w $'\n%{http_code}' "$1/api/health" 2>/dev/null) || response=''
  node "$VERDICT" --judge "${2:-identity}" <<<"$response" 2>/dev/null || echo "- -"
}
health_sha() { health "$1" | cut -d" " -f1 | sed 's/^-$//'; }
http_code() { curl -s -o /dev/null --connect-timeout 5 --max-time "${PROD_HEALTH_MAX_TIME:-10}" -w '%{http_code}' "$1" || echo 000; }

read -r PORT_A PORT_B <<< "$PORTS"
[[ $PORT_A =~ ^31[0-9]{2}$ && $PORT_B =~ ^31[0-9]{2}$ && $PORT_A != "$PORT_B" ]] || die "PROD_PORTS must be two different 31xx ports; nothing done"
[[ $STABLE_S =~ ^[0-9]{1,3}$ ]] || die "PROD_STABLE_S must be 0-999; nothing done"
[[ $MIN_AVAIL_MB =~ ^[0-9]{1,5}$ ]] || die "PROD_MIN_AVAIL_MB must be a number; nothing done"
[[ $KEEP_BACKUPS =~ ^[1-9][0-9]{0,3}$ ]] || die "PROD_KEEP_BACKUPS must be >= 1; nothing done"
[[ $ENABLE_AT_BOOT = 0 || $ENABLE_AT_BOOT = 1 ]] || die "PROD_ENABLE_AT_BOOT must be 0 or 1; nothing done"
other_port() { [ "$1" = "$PORT_A" ] && echo "$PORT_B" || echo "$PORT_A"; }

# files root runs must be root-owned and not group/world-writable, in root-owned directories
trusted_path() {
  local p=$1 owner mode dir
  [ -f "$p" ] && [ ! -L "$p" ] || return 1
  read -r owner mode < <(stat -c '%u %a' -- "$p") || return 1
  [ "$owner" = 0 ] && (( (8#$mode & 8#022) == 0 )) || return 1
  dir=$(dirname -- "$p")
  while :; do
    [ ! -L "$dir" ] && [ -d "$dir" ] || return 1
    read -r owner mode < <(stat -c '%u %a' -- "$dir") || return 1
    [ "$owner" = 0 ] || return 1
    (( (8#$mode & 8#022) == 0 )) || (( (8#$mode & 8#1000) != 0 )) || return 1
    [ "$dir" = / ] && break
    dir=$(dirname -- "$dir")
  done
}
for f in "$SELF" "$PULL" "$RUNNER" "$PAGES" "$HYD" "$BRIDGE" "$VERDICT" "$CARRY" "$PUBLISH"; do
  trusted_path "$f" || die "$f is not root-owned / root-writable only; nothing done"
done

# Which port is live: the port on the site block's own proxy line in the Caddy file. ONE pattern, here and in the home page's bridge
# (GetFoolish/dazl-next live_port.py), held together by caddy-live-port-vectors.json, which both repositories carry byte for byte
# (GetFoolish/dazl-qa#49). The site name starts its line (a site whose name merely ends the same, or the name in a comment, is not it);
# then whole lines of that block, none closing a brace, up to the first line that itself starts with the proxy directive, so a
# commented-out copy of the line is passed over.
caddy_port_of() {  # $1 = Caddy file, $2 = site block name. Prints the port, or nothing when there is no such line.
python3 - "$1" "$2" <<'PY'
import re, sys
m = re.search(r'(?m)^' + re.escape(sys.argv[2]) + r' \{[ \t]*\n(?:[^}\n]*\n)*?[ \t]*reverse_proxy localhost:(\d+)', open(sys.argv[1]).read())
print(m.group(1) if m else '')
PY
}
caddy_with_port() {  # $1 = Caddy file, $2 = site block name, $3 = port, $4 = file to write: $1 with that one line's port replaced.
python3 - "$1" "$2" "$3" "$4" <<'PY'
import re, sys
t = open(sys.argv[1]).read()
n, hits = re.subn(r'(?m)(^' + re.escape(sys.argv[2]) + r' \{[ \t]*\n(?:[^}\n]*\n)*?[ \t]*reverse_proxy localhost:)\d+', r'\g<1>' + sys.argv[3], t, count=1)
if hits != 1:
    sys.exit('caddy site block not found')
open(sys.argv[4], 'w').write(n)
PY
}
live_port() { caddy_port_of "$CADDY" "$CADDY_SITE"; }
# Return 1 for a refused or restored switch, 2 if either slot may still be serving.
switch_caddy() {  # $1 = port. Validate before replacing the live file.
  local bak; bak="$CADDY.bak-ops-$(date +%Y%m%dT%H%M%S)"
  # Callers use || and !, so errexit cannot protect these file operations.
  cp -a "$CADDY" "$bak" || { log "cannot back up $CADDY; switch refused"; return 1; }
  caddy_with_port "$CADDY" "$CADDY_SITE" "$1" "$CADDY.next" || { rm -f -- "$CADDY.next"; log "no '$CADDY_SITE' proxy line in $CADDY to switch"; return 1; }
  caddy validate --config "$CADDY.next" --adapter caddyfile >/dev/null 2>&1 || { rm -f -- "$CADDY.next"; log "caddy validate refused the new config"; return 1; }
  if ! chown --reference="$CADDY" "$CADDY.next" || ! chmod --reference="$CADDY" "$CADDY.next"; then
    rm -f -- "$CADDY.next"; log "cannot preserve $CADDY permissions; switch refused"; return 1
  fi
  mv -f -- "$CADDY.next" "$CADDY" || { rm -f -- "$CADDY.next"; log "cannot replace $CADDY; switch refused"; return 1; }
  if ! $CADDY_RELOAD >/dev/null 2>&1; then
    # A failed command may already have changed the running proxy. Never reload
    # the candidate again if restoring the old file failed.
    if ! cp -a "$bak" "$CADDY.next" || ! mv -f -- "$CADDY.next" "$CADDY"; then
      rm -f -- "$CADDY.next"; log "CRITICAL: cannot restore Caddyfile from $bak"; return 2
    fi
    if ! $CADDY_RELOAD >/dev/null 2>&1; then
      log "CRITICAL: previous Caddyfile is on disk but reload failed; routing unknown"; return 2
    fi
    log "caddy reload failed; previous config restored"; return 1
  fi
  [ "$(live_port)" = "$1" ] || { log "Caddyfile does not point at :$1 after the switch"; return 2; }
  log "caddy: $CADDY_SITE -> localhost:$1 (validated, reloaded; backup $bak)"
  # Cleanup cannot undo the switch. Always continue to public smoke after a successful reload.
  ls -1t "$CADDY".bak-ops-* 2>/dev/null | tail -n +21 | xargs -r rm -f -- || log "WARNING: could not prune old Caddy backups"
  return 0
}

port_pids() { ss -l -t -n -p -H "sport = :$1" | grep -oP 'pid=\K[0-9]+' | sort -u || true; }
pid_cgroup() { sed -n 's/^0:://p' "/proc/$1/cgroup" 2>/dev/null || true; }
unit_of() { local cg; cg=$(pid_cgroup "$1"); basename -- "${cg:-/}"; }
release_web() { [[ $1 =~ ^/.+/dazl-[0-9a-f]{8}-prod/web$ ]]; }
unit_active() { systemctl is-active --quiet "dazl-prod@$1.service"; }

# Stop whatever release listens on port $1. Refuses when Caddy points at $1 (re-read NOW, not cached).
# Knows three kinds: our unit dazl-prod@$1, a legacy transient dazl-prod-deploy-*.scope/.service, or a process whose
# cwd is a dazl-<sha8>-prod/web release dir. Anything else on the port is not ours: refuse. Waits until it is closed.
stop_port() {
  local port=$1 why=$2 p u cwd live real
  live=$(live_port)
  [ -n "$live" ] || { log "REFUSING to stop :$port: cannot read the live port from $CADDY"; return 1; }
  [ "$port" != "$live" ] || { log "REFUSING to stop :$port: Caddy points dazl.ai at it ($why)"; return 1; }
  # absolute guard, independent of PROD_CADDYFILE/PROD_CADDY_SITE overrides: never stop the port the REAL dazl.ai
  # Caddy block points at (a test run or a mis-set override must not be able to take prod down)
  real=$(caddy_port_of /etc/caddy/Caddyfile 'dazl.ai, www.dazl.ai' 2>/dev/null || true)
  [ -n "$real" ] || { log "REFUSING to stop :$port: cannot read the real dazl.ai port from /etc/caddy/Caddyfile"; return 1; }
  [ "$port" != "$real" ] || { log "REFUSING to stop :$port: the REAL dazl.ai Caddy block points at it ($why)"; return 1; }
  # always stop the unit (also catches 'activating'/auto-restart after a crash, which is-active does not report)
  if [ "$(systemctl show -p ActiveState --value "dazl-prod@$port.service" 2>/dev/null)" != inactive ]; then
    log "stopping dazl-prod@$port.service ($why)"
  fi
  systemctl stop "dazl-prod@$port.service" 2>/dev/null || true
  systemctl reset-failed "dazl-prod@$port.service" 2>/dev/null || true
  for p in $(port_pids "$port"); do
    u=$(unit_of "$p"); cwd=$(readlink "/proc/$p/cwd" 2>/dev/null || true)
    if [[ $u =~ ^dazl-prod-deploy-[A-Za-z0-9-]+\.(scope|service)$ ]]; then
      log "stopping legacy $u (pid $p, $cwd) on :$port ($why)"; systemctl stop "$u" || kill "$p" || true
    elif release_web "$cwd"; then
      log "stopping legacy release pid $p ($cwd, cgroup $u) on :$port ($why)"; kill "$p" || true
      local pp; pp=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' '); [ -n "$pp" ] && ps -o args= -p "$pp" 2>/dev/null | grep -q "next start -p $port" && kill "$pp" 2>/dev/null || true
    else
      log "REFUSING: pid $p on :$port is not a dazl release (cwd ${cwd:-?}, cgroup ${u:-?})"; return 1
    fi
  done
  for _ in $(seq 1 30); do [ -z "$(port_pids "$port")" ] && { log ":$port is closed"; return 0; }; sleep 1; done
  for p in $(port_pids "$port"); do log "pid $p still on :$port after 30s: SIGKILL"; kill -9 "$p" 2>/dev/null || true; done
  sleep 2; [ -z "$(port_pids "$port")" ] || { log ":$port is still in use"; return 1; }
}

write_state() {
  [ ! -d "$STATE" ] && printf 'PREV_PORT=%s\nPREV_SHA=%s\nNEW_SHA=%s\nNEW_PORT=%s\n' "$1" "$2" "$3" "$4" > "$STATE.tmp" &&
    mv -f "$STATE.tmp" "$STATE"
}

# #1189. Inspect persistent enablement, not running state. A masked, transient or
# missing unit, a bus error and an empty reply are not evidence of "disabled".
boot_state() {
  local state rc=0
  state=$(systemctl is-enabled "dazl-prod@$1.service") || rc=$?
  case "$state:$rc" in
    enabled:0|disabled:1) printf '%s\n' "$state" ;;
    *) return 1 ;;
  esac
}
boot_set() {
  case "$2" in
    enabled) systemctl enable --quiet "dazl-prod@$1.service" ;;
    disabled) systemctl disable --quiet "dazl-prod@$1.service" ;;
    *) return 1 ;;
  esac && [ "$(boot_state "$1")" = "$2" ] ||
    { log "cannot verify dazl-prod@$1 $2 at boot"; return 1; }
}
boot_ensure() { [ "$(boot_state "$1")" = "$2" ] || boot_set "$1" "$2"; }

# The old slot stays bootable through smoke and the stability window. An
# interrupted or unverified reversal must never disable a possible live slot.
boot_hold() {
  local p
  log "CRITICAL: routing or boot state uncertain. Keeping both releases running. Check Caddy and both units before reboot."
  for p in "$BOOT_TO" "$BOOT_FROM"; do
    boot_ensure "$p" enabled || log "CRITICAL: cannot ensure boot on :$p"
  done
  [ -z "$BOOT_LEGACY" ] || log "Previous port configuration saved under $BOOT_LEGACY"
}
boot_done() {
  [ "$ENABLE_AT_BOOT" = 1 ] || return 0
  trap - EXIT
  if [ -n "$BOOT_LEGACY" ]; then
    rm -f -- "$BOOT_LEGACY/previous" "$BOOT_LEGACY/next" && rmdir "$BOOT_LEGACY" ||
      log "WARNING: could not clean temporary port configuration in $BOOT_LEGACY"
  fi
}

# Called only before a switch, after an explicitly refused/restored switch,
# or after successfully routing back. Restore exactly the previous choices.
boot_restore() {
  [ "$ENABLE_AT_BOOT" = 1 ] || return 0
  [ "$(live_port)" = "$BOOT_FROM" ] || die "cannot confirm the previous Caddy target"
  boot_ensure "$BOOT_FROM" "$BOOT_FROM_STATE" || die "could not restore boot on :$BOOT_FROM"
  if [ -n "$BOOT_LEGACY" ]; then
    if [ -f "$BOOT_LEGACY/previous" ]; then
      mv -f -- "$BOOT_LEGACY/previous" "$PORTCONF/$BOOT_TO.conf" || die "could not restore :$BOOT_TO configuration"
    else
      rm -f -- "$PORTCONF/$BOOT_TO.conf" || die "could not remove temporary :$BOOT_TO configuration"
    fi
  fi
  boot_ensure "$BOOT_TO" "$BOOT_TO_STATE" || die "could not restore boot on :$BOOT_TO"
  boot_done
}
boot_prepare() {
  [ "$ENABLE_AT_BOOT" = 1 ] || return 0
  local lp lc
  BOOT_TO=$1 BOOT_FROM=$2 BOOT_LEGACY=
  [ "$1" != "$2" ] && [ "$(live_port)" = "$2" ] || { log "Caddy changed before boot preparation"; return 1; }
  BOOT_FROM_STATE=$(boot_state "$2") || { log "unknown boot state on :$2; switch refused"; return 1; }
  BOOT_TO_STATE=$(boot_state "$1") || { log "unknown boot state on :$1; switch refused"; return 1; }
  if ! unit_active "$1"; then
    # A legacy rollback target serves from its existing process. Its boot unit
    # must point at that same release without restarting it.
    lp=$(port_pids "$1" | head -1) || { log "cannot inspect legacy process on :$1"; return 1; }
    lc=$(readlink "/proc/${lp:-0}/cwd" 2>/dev/null || true)
    release_web "$lc" && [ -f "${lc%/web}/.release.env" ] || { log "no bootable legacy release on :$1; switch refused"; return 1; }
    BOOT_LEGACY=$(mktemp -d "$PORTCONF/.boot-XXXXXX") || { log "cannot stage legacy port configuration"; return 1; }
    if [ -e "$PORTCONF/$1.conf" ]; then
      cp -p -- "$PORTCONF/$1.conf" "$BOOT_LEGACY/previous" || { boot_done; log "cannot save legacy port configuration"; return 1; }
    fi
    printf 'DAZL_RELEASE=%s\n' "${lc%/web}" > "$BOOT_LEGACY/next" && chmod 644 "$BOOT_LEGACY/next" &&
      mv -f -- "$BOOT_LEGACY/next" "$PORTCONF/$1.conf" || { boot_done; log "cannot prepare legacy port configuration"; return 1; }
  fi
  trap boot_hold EXIT
  boot_set "$1" enabled || { boot_restore; log "target boot enablement failed; Caddy unchanged"; return 1; }
}
boot_rearm() {
  [ "$ENABLE_AT_BOOT" = 1 ] || return 0
  # A failed disable can still have removed the old unit's symlink. Verify it
  # before switching back, even if the command itself reported failure.
  boot_ensure "$BOOT_FROM" enabled || die "previous boot state unavailable; not switching back"
}
boot_commit() {
  [ "$ENABLE_AT_BOOT" = 1 ] || return 0
  [ "$(live_port)" = "$BOOT_TO" ] && [ "$(boot_state "$BOOT_TO")" = enabled ] &&
    boot_set "$BOOT_FROM" disabled && [ "$(boot_state "$BOOT_TO")" = enabled ]
}
# public smoke: every path 200, health commit = $1, and (if given) instance = $2; with $3 = pages, also the sign-up pages check (#1116), which is
# run on the NEW release only: a rollback target may predate it (no form action before #1218), and a rollback must never be refused for that.
# Retries for ~20 s.
public_smoke() {
  local want=$1 inst=${2:-} pages=${3:-} t c i code pth ok
  for t in $(seq 1 10); do
    ok=1
    read -r c i < <(health "$PUBLIC_URL" ready)
    [ "$c" = "$want" ] || ok=0
    [ -z "$inst" ] || [ "$i" = "$inst" ] || ok=0
    for pth in $SMOKE_PATHS; do code=$(http_code "$PUBLIC_URL$pth"); [ "$code" = 200 ] || { ok=0; log "smoke try $t: $PUBLIC_URL$pth -> $code"; }; done
    [ $ok = 1 ] && [ "$pages" = pages ] && { python3 -I "$PAGES" "$PUBLIC_URL" || { ok=0; log "smoke try $t: the sign-up pages check failed"; }; }
    if [ $ok = 1 ]; then log "public smoke ok: $PUBLIC_URL commit $c instance $i; paths [$SMOKE_PATHS] all 200${pages:+; sign-up pages ok}"; return 0; fi
    log "smoke try $t: health commit=${c} instance=${i} (want $want${inst:+ / $inst})"; sleep 2
  done
  return 1
}

[ ! -L "$OPS" ] || die "$OPS is a symlink; nothing done"

status() {
  local live p ports prev; live=$(live_port); echo "live port (Caddy $CADDY_SITE): ${live:-?}"
  ports="$PORT_A $PORT_B"
  prev=$( [ -f "$STATE" ] && sed -n 's/^PREV_PORT=//p' "$STATE" | head -1 || true)
  for p in "$live" "$prev"; do [[ $p =~ ^31[0-9]{2}$ ]] && [ "$p" != "$PORT_A" ] && [ "$p" != "$PORT_B" ] && [[ " $ports " != *" $p "* ]] && ports="$ports $p"; done
  for p in $ports; do
    echo ":$p health=[$(health "http://127.0.0.1:$p")] unit=$(systemctl is-active "dazl-prod@$p.service" 2>/dev/null) enabled=$(systemctl is-enabled "dazl-prod@$p.service" 2>/dev/null) pids=[$(port_pids "$p" | tr '\n' ' ')] cgroup=[$(for x in $(port_pids "$p"); do unit_of "$x"; done | tr '\n' ' ')]"
  done
  [ -f "$STATE" ] && sed 's/^/state: /' "$STATE" || echo "state: none"
  if bridge_absent; then echo "home-page bridge ($BRIDGE_URL): none on this box ($BRIDGE_UNIT not installed, nothing on the port)"
  else echo "home-page bridge ($BRIDGE_URL): $(timeout -k 5 20 python3 -I "$BRIDGE" "$BRIDGE_URL" --show 2>&1 || echo 'did not answer')"; fi
  free -m | sed -n 2p
}
[ "${1:-}" = --status ] && { status; exit 0; }   # read-only: no lock needed
install -d -m 700 "$OPS"; install -d -m 755 "$(dirname "$PORTCONF")"; install -d -m 755 "$PORTCONF"
exec 8>"$GLOBAL_LOCK"; flock -n 8 || die "another prod deploy/rollback is running (lock $GLOBAL_LOCK); nothing done"
case "${1:-}" in
  --stop-port)
    P=${2:-}
    if ! { [ "$P" = "$PORT_A" ] || [ "$P" = "$PORT_B" ]; }; then
      [[ $P =~ ^31[0-9]{2}$ ]] && [ -f "$STATE" ] && grep -qx "PREV_PORT=$P" "$STATE" || die "--stop-port takes $PORT_A or $PORT_B (or the recorded rollback port)"
    fi
    stop_port "$P" "--stop-port by operator" || die "did not stop :$P"
    systemctl disable --quiet "dazl-prod@$P.service" 2>/dev/null || true
    if [ -f "$STATE" ] && grep -qx "PREV_PORT=$P" "$STATE"; then NEW_SHA=; NEW_PORT=; . "$STATE"; write_state none "" "${NEW_SHA:-}" "${NEW_PORT:-}"; log "rollback target on :$P is gone: state updated"; fi
    log "stopped :$P"; free -m | sed -n 2p; exit 0 ;;
  --rollback)
    [ -f "$STATE" ] || die "no previous deploy recorded"
    PREV_PORT=; PREV_SHA=; NEW_SHA=; NEW_PORT=
    . "$STATE"
    [[ $PREV_PORT =~ ^31[0-9]{2}$ ]] && [[ $PREV_SHA =~ ^[0-9a-f]{40}$ ]] || die "no rollback target recorded; deploy the commit you want instead"
    cur=$(live_port); [ -n "$cur" ] || die "cannot read the live port"
    [ "$cur" != "$PREV_PORT" ] || die "dazl.ai already points at :$PREV_PORT"
    read -r got ginst < <(health "http://127.0.0.1:$PREV_PORT" ready)
    [ "$got" = "$PREV_SHA" ] || die "previous port $PREV_PORT answers '$got', not the recorded $PREV_SHA; refusing (nothing changed)"
    [[ $ginst =~ ^[A-Za-z0-9._-]{1,64}$ && $ginst != - ]] || die "previous port $PREV_PORT reported no valid instance; refusing (nothing changed)"
    log "rollback: dazl.ai :$cur ($NEW_SHA) -> :$PREV_PORT ($PREV_SHA, instance $ginst)"
    boot_prepare "$PREV_PORT" "$cur" || die "rollback boot preparation failed; leaving both releases running"
    switch_caddy "$PREV_PORT" || {
      [ "$?" = 1 ] || die "caddy routing uncertain; leaving both releases running. Verify routing before retrying"
      boot_restore
      die "caddy switch failed; leaving both releases running. Verify routing before retrying"
    }
    reason=
    if ! public_smoke "$PREV_SHA" "$ginst"; then reason="public smoke failed"
    elif ! boot_commit; then reason="boot verification failed"
    elif ! write_state "$cur" "$NEW_SHA" "$PREV_SHA" "$PREV_PORT"; then reason="state update failed"
    fi
    if [ -n "$reason" ]; then
      # The origin may be the failed release that prompted this rollback. A
      # boot or state error must never send traffic back to an unverified slot.
      # A healthy rollback itself never depends on the origin answering.
      if [[ $cur != "$NEW_PORT" || ! $NEW_SHA =~ ^[0-9a-f]{40}$ ]] ||
         ! read -r return_sha return_inst < <(health "http://127.0.0.1:$cur" ready) ||
         [[ $return_sha != "$NEW_SHA" || ! $return_inst =~ ^[A-Za-z0-9._-]{1,64}$ || $return_inst = - ]]; then
        die "$reason after rollback and origin :$cur did not verify. Keeping Caddy on :$PREV_PORT. Check deploy-prod.sh --status before retrying"
      fi
      boot_rearm
      switch_caddy "$cur" || die "$reason and switching back to :$cur failed; leaving both releases running. Verify routing before retrying"
      public_smoke "$NEW_SHA" "$return_inst" || die "$reason and the return to :$cur did not verify; leaving both releases running"
      boot_restore
      die "$reason after the rollback: switched back to :$cur"
    fi
    boot_done
    # GetFoolish/dazl-qa#49: the rollback stands whatever the bridge says (an emergency rollback is never undone or refused for it), but a
    # bridge that does not follow it is said, and ends this run non-zero.
    point_current "$(sed -n 's/^DAZL_RELEASE=//p' "$PORTCONF/$PREV_PORT.conf" 2>/dev/null | head -1)"
    log "ROLLED BACK: dazl.ai now $PREV_SHA on :$PREV_PORT; $NEW_SHA still running on :$cur (rollback again to return)"
    bridge_check "$PREV_SHA" "$PREV_PORT" || { log "THE ROLLBACK SUCCEEDED AND STANDS (exit status 3): dazl.ai serves $PREV_SHA on :$PREV_PORT. What failed is the check after it: home-page searches do not reach that release (see the bridge check above; 'deploy-prod.sh --status' shows what the bridge reaches). Do not roll back again for this: look at dazl-next-compat"; exit 3; }
    exit 0 ;;
esac

SHA=${1:?usage: deploy-prod.sh <40-hex sha> | --rollback | --stop-port <port> | --status}
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || die "not a full commit: $SHA"
S8=${SHA:0:8}
DIR=$RELEASE_ROOT/dazl-$S8-prod
T0=$(date +%s)
LIVE=$(live_port); ADOPTED=0
if [ "$LIVE" = "$PORT_A" ] || [ "$LIVE" = "$PORT_B" ]; then NEW=$(other_port "$LIVE")
elif [[ $LIVE =~ ^31[0-9]{2}$ ]]; then
  # Caddy points at a 31xx release outside the pair (a slot started by hand, e.g. dazl-prod@3181): adopt it as the rollback slot, keep it
  # running, and deploy to a pair port nothing listens on. Never a pair port that is busy: that would stop a release nobody chose to stop.
  ADOPTED=1; NEW=
  for p in $PORT_A $PORT_B; do [ -z "$(port_pids "$p")" ] && { NEW=$p; break; }; done
  [ -n "$NEW" ] || die "Caddy points $CADDY_SITE at :$LIVE (outside $PORT_A/$PORT_B) and both $PORT_A and $PORT_B are in use; free one with --stop-port; nothing done"
else die "Caddy points $CADDY_SITE at '${LIVE:-nothing}', not $PORT_A/$PORT_B; nothing done"; fi
LIVE_PID=$(port_pids "$LIVE" | head -1)
[[ $LIVE_PID =~ ^[0-9]+$ ]] || die "nothing listens on the live port $LIVE; nothing done"
LIVE_WEB=$(readlink "/proc/$LIVE_PID/cwd" 2>/dev/null || true)
[ -n "$LIVE_WEB" ] || die "cannot read the live process's directory; nothing done"
if [ "$ADOPTED" = 1 ] && [ "$(unit_of "$LIVE_PID")" != "dazl-prod@$LIVE.service" ] && ! release_web "$LIVE_WEB"; then
  die "the live :$LIVE (pid $LIVE_PID, $LIVE_WEB, cgroup $(unit_of "$LIVE_PID")) is neither dazl-prod@$LIVE nor a dazl release; not adopting it; nothing done"
fi
OLD_SHA=; OLD_INST=
for _ in 1 2 3; do read -r OLD_SHA OLD_INST < <(health "http://127.0.0.1:$LIVE"); [[ $OLD_SHA =~ ^[0-9a-f]{40}$ ]] && break; sleep 2; done
[[ $OLD_SHA =~ ^[0-9a-f]{40}$ ]] || { log "WARNING: live :$LIVE did not report its commit: no rollback target after this deploy"; OLD_SHA=; }
if [ "$ADOPTED" = 1 ]; then
  # the recorded state described a pair deploy that is no longer what serves: record what is live now (no rollback target yet)
  [ -f "$STATE" ] && log "prod-state was: $(tr '\n' ' ' < "$STATE")"
  write_state none "" "$OLD_SHA" "$LIVE"
  log "adopted live :$LIVE (${OLD_SHA:-?}) as the rollback slot; deploying to free pair port :$NEW; prod-state rewritten from what is live"
fi
log "START deploy $SHA: live :$LIVE (pid $LIVE_PID, $LIVE_WEB, ${OLD_SHA:-?} instance $OLD_INST, unit $(unit_of "$LIVE_PID")), spare :$NEW"
log "memory before: $(free -m | awk '/^Mem/{print "used "$3" MB, available "$7" MB"} /^Swap/{print "swap used "$3" MB"}' | tr '\n' ' ')"

# --- DB checks
[ -f "$DB" ] && [ ! -L "$DB" ] || die "the database $DB is missing or not a regular file; nothing done"
[ "$(stat -c %h -- "$DB")" = 1 ] || die "the database $DB has another hard link; nothing done"
as_app test -w "$DB" || die "$DB is not writable by $APP_USER; nothing done"
as_app test -w "$(dirname -- "$DB")" || die "$(dirname -- "$DB") is not writable by $APP_USER; nothing done"

[ -d "$STATIC_DIR" ] && [ ! -L "$STATIC_DIR" ] && as_app test -w "$STATIC_DIR" || die "$STATIC_DIR is missing or not a folder $APP_USER can write: the page files of both releases are published there and served by Caddy (web/docs/DEPLOY.md, Serve page files ahead of the app); nothing done"

# --- 0. disk preflight (Dec 2026): this deploy puts a database backup in $BACKUPS and a second release under $RELEASE_ROOT, and the
# box keeps PROD_MIN_FREE_BYTES free. When that does not fit, stop HERE: before the backup, the download, any pruning or any switch.
# (pull-release.sh fetch re-checks the download itself; this check is the one that runs before anything is written.)
[[ $PROD_MIN_FREE_BYTES =~ ^[0-9]+$ ]] || die "PROD_MIN_FREE_BYTES must be a whole number of bytes; nothing done"
LIVE_REL=$LIVE_WEB; [ "${LIVE_REL##*/}" = web ] && LIVE_REL=${LIVE_REL%/web}
db_bytes=$(stat -c %s -- "$DB") || die "cannot size the database $DB; nothing done"
rel_bytes=$(du -sxb -- "$LIVE_REL" 2>/dev/null | cut -f1) || true
[[ $rel_bytes =~ ^[0-9]+$ ]] || die "cannot size the live release $LIVE_REL; nothing done"
bk_fs=$BACKUPS; [ -d "$bk_fs" ] || bk_fs=$(dirname -- "$BACKUPS")
declare -A disk_need=() disk_path=()
for spot in "$bk_fs $db_bytes" "$RELEASE_ROOT $rel_bytes"; do
  p=${spot% *}; n=${spot##* }
  d=$(stat -c %d -- "$p") || die "cannot read the filesystem of $p; nothing done"
  disk_need[$d]=$(( ${disk_need[$d]:-0} + n )); disk_path[$d]=$p
done
for d in "${!disk_need[@]}"; do
  avail=$(df -B1 --output=avail -- "${disk_path[$d]}" 2>/dev/null | tail -n 1 | tr -d ' ') || true
  [[ $avail =~ ^[0-9]+$ ]] || die "cannot read the free space on ${disk_path[$d]}; nothing done"
  [ $(( avail - disk_need[$d] )) -ge "$PROD_MIN_FREE_BYTES" ] || die "ALERT low_disk: $avail bytes free on ${disk_path[$d]}, this deploy puts about ${disk_need[$d]} bytes there (the database backup and a second release), and the box keeps $PROD_MIN_FREE_BYTES free; nothing done. Free space (local backups, staging releases, apt cache, journal) and retry"
done
log "0/10 disk ok: room for the backup ($db_bytes bytes) and a release ($rel_bytes bytes) with $PROD_MIN_FREE_BYTES kept free"

# --- 1. verified backup FIRST
[ ! -L "$BACKUPS" ] || die "$BACKUPS is a symlink; nothing done"
install -d -m 700 "$BACKUPS"
BK=$BACKUPS/predeploy-$S8-$(date +%Y%m%dT%H%M%S).db
python3 - "$DB" "$BK.tmp" <<'PY' || { rm -f -- "$BK.tmp"; die "the database backup failed; prod untouched"; }
import sqlite3, sys, urllib.parse
src = sqlite3.connect('file:%s?mode=ro' % urllib.parse.quote(sys.argv[1]), uri=True)
dst = sqlite3.connect(sys.argv[2])
src.backup(dst); dst.close(); src.close()
r = sqlite3.connect(sys.argv[2]).execute('pragma integrity_check').fetchone()[0]
if r != 'ok': sys.exit('integrity_check: %s' % r)
PY
mv -f -- "$BK.tmp" "$BK"
ls -1t "$BACKUPS"/predeploy-*.db 2>/dev/null | tail -n +$(( KEEP_BACKUPS + 1 )) | xargs -r rm -f --
log "1/10 db backup $BK ($(stat -c %s "$BK") bytes, integrity ok)"

# --- env for the new release: live process env + run env, parsed as DATA (never sourced by root)
[ -n "$(as_app bash -c '[ -f "$1" ] && echo yes' _ "$RUN_ENV")" ] || die "the run env $RUN_ENV is missing; nothing done"
as_app cat -- "$RUN_ENV" > "$OPS/run.env.read" || die "cannot read $RUN_ENV as $APP_USER; nothing done"
python3 - "$LIVE_PID" "$OPS/run.env.read" > "$OPS/prod.env.next" <<'PY' || { rm -f -- "$OPS/run.env.read" "$OPS/prod.env.next"; die "the run env has a line that is not KEY=value data; nothing done"; }
import re, shlex, sys
env = {}
for kv in open(f'/proc/{sys.argv[1]}/environ', 'rb').read().split(b'\0'):
    if b'=' in kv:
        k, v = kv.decode(errors='replace').split('=', 1); env[k] = v
for n, line in enumerate(open(sys.argv[2], encoding='utf-8', errors='strict').read().splitlines(), 1):
    if not line.strip() or line.lstrip().startswith('#'):
        continue
    m = re.match(r"""^(?:export\s+)?([A-Z][A-Z0-9_]*)=(?:'([^']*)'|"([^"$`\\]*)"|([A-Za-z0-9_./:,@%+=-]*))\s*$""", line)
    if not m:
        print(f'prod deploy: run env line {n} is not KEY=value data', file=sys.stderr); sys.exit(1)
    env[m.group(1)] = next(g for g in m.groups()[1:] if g is not None)
drop = {'PORT', '_', 'PWD', 'OLDPWD', 'SHLVL', 'HOME', 'USER', 'LOGNAME', 'MAIL', 'PATH', 'XDG_RUNTIME_DIR', 'INVOCATION_ID', 'JOURNAL_STREAM', 'SYSTEMD_EXEC_PID', 'DAZL_RELEASE', 'MANAGERPID'}
for k, v in env.items():
    if k in drop or k.startswith('SUDO_') or not re.match(r'^[A-Za-z_][A-Za-z0-9_]*$', k):
        continue
    print(f'{k}={shlex.quote(v)}')
PY
rm -f -- "$OPS/run.env.read"
envdb=$(python3 - "$OPS/prod.env.next" <<'PY'
import shlex, sys
for line in open(sys.argv[1]):
    if line.startswith('DB_PATH='):
        print(shlex.split(line.split('=', 1)[1])[0] if line.split('=', 1)[1].strip() else ''); break
PY
)
[ "$(readlink -f -- "${envdb:-/nonexistent}")" = "$(readlink -f -- "$DB")" ] || die "the release's DB_PATH (${envdb:-unset}) is not $DB; nothing done"
# #1089: without both mail settings nobody receives dazl's own mail: password reset and email verification answer 503, sign-up
# skips the email confirmation, and email-change and play-run mails stay in system_mail_outbox on this host (lib/system-mail.ts).
# A release env that lost them is refused here, before anything is deployed (the pre-deploy backup above is already taken).
python3 - "$OPS/prod.env.next" <<'PY' || die "the release env has no SYSTEM_MAIL_SMTP_URL and SYSTEM_MAIL_FROM (both non-empty): its verification, reset and play emails would never leave this host; add them to $RUN_ENV; nothing deployed (backup $BK)"
import shlex, sys
got = {}
for line in open(sys.argv[1]):
    k, _, v = line.rstrip('\n').partition('=')
    if k in ('SYSTEM_MAIL_SMTP_URL', 'SYSTEM_MAIL_FROM'):
        got[k] = (shlex.split(v) or [''])[0].strip()   # a blank value is no setting
sys.exit(0 if got.get('SYSTEM_MAIL_SMTP_URL') and got.get('SYSTEM_MAIL_FROM') else 1)
PY

# --- 2+3. prebuilt artifact: fetch (verify size/sha256/.build-commit), checkout, extract. Never npm ci / next build.
live_lock=
as_app test -d "$LIVE_WEB/node_modules" && live_lock=$(as_app sha256sum -- "$LIVE_WEB/package-lock.json" 2>/dev/null | cut -c1-64 || true)
db_bytes=$(stat -c %s -- "$BK")
if [ "$DIR/web" = "$LIVE_WEB" ]; then
  die "$SHA is already the live release on :$LIVE (same directory); nothing to deploy"
fi
PROD_RELEASE_ROOT=$RELEASE_ROOT PROD_BACKUP_DIR=$BACKUPS PROD_BACKUP_BYTES=0 PROD_LIVE_LOCK_SHA=$live_lock bash "$PULL" fetch "$SHA" || die "prebuilt fetch/verify failed; prod untouched"
log "2/10 prebuilt artifact verified"
# the spare's old release may run from $DIR (same sha redeployed): it is stopped in step 5 before $DIR is replaced
SPARE_FROM_DIR=0
for p in $(port_pids "$NEW"); do [ "$(readlink "/proc/$p/cwd" 2>/dev/null)" = "$DIR/web" ] && SPARE_FROM_DIR=1; done
[ "$(systemctl show -p ActiveState --value "dazl-prod@$NEW.service" 2>/dev/null)" != inactive ] && [ "$(sed -n 's/^DAZL_RELEASE=//p' "$PORTCONF/$NEW.conf" 2>/dev/null)" = "$DIR" ] && SPARE_FROM_DIR=1
if [ $SPARE_FROM_DIR = 1 ]; then stop_port "$NEW" "its release dir is about to be replaced" || die "could not free :$NEW; prod untouched"; fi
for p in $(ss -l -t -n -p -H | grep -oP 'pid=\K[0-9]+' | sort -u); do
  c=$(readlink "/proc/$p/cwd" 2>/dev/null || true); [[ $c == "$DIR" || $c == "$DIR"/* ]] && die "$DIR is in use by pid $p (not the spare port); refusing"
done
as_app rm -rf -- "$DIR"
as_app git clone -q --filter=blob:none "$REPO_URL" "$DIR" || die "git clone failed; prod untouched"
as_app git -C "$DIR" checkout -q "$SHA" || die "git checkout $SHA failed; prod untouched"
as_app bash "$PULL" extract "$SHA" "$DIR/web" "$LIVE_WEB" "$PROD_MIN_FREE_BYTES" 0 || { as_app rm -rf -- "$DIR"; die "the prebuilt build did not unpack; prod untouched"; }
as_app bash "$CARRY" "$LIVE_WEB" "$DIR/web" || { as_app rm -rf -- "$DIR"; die "could not keep the live release's page files; prod untouched"; }
as_app bash -c 'umask 077; cat > "$1"' _ "$DIR/.release.env" < "$OPS/prod.env.next"
log "3/10 release ready in $DIR (no build ran on this box)"

# --- 4. migrate
as_app bash -c 'cd "$1/web" && set -a && . "$1/.release.env" && set +a && npm run -s db:migrate' _ "$DIR" 8>&- || die "migration failed; prod untouched (backup $BK)"
log "4/10 migrate done"

# --- memory preflight (a new next-server needs ~150-250 MB)
avail=$(awk '/^MemAvailable/{print int($2/1024)}' /proc/meminfo)
[ "$avail" -ge "$MIN_AVAIL_MB" ] || die "only $avail MB RAM available (< $MIN_AVAIL_MB): not starting a second release; prod untouched. Free memory (--stop-port on the old rollback target, or stop orphans) and retry"

# --- 5. free the spare port (never the live one)
stop_port "$NEW" "spare port for $S8" || die "could not free the spare :$NEW; prod untouched"
if [ -f "$STATE" ] && grep -qx "PREV_PORT=$NEW" "$STATE"; then NEW_SHA=; NEW_PORT=; . "$STATE"; write_state none "" "${NEW_SHA:-}" "${NEW_PORT:-}"; fi
log "5/10 spare :$NEW free"

# --- 6. start the supervised unit
# DAZL_RUNNER: the installed run-release.sh hands over to this release's own.
printf 'DAZL_RELEASE=%s\nDAZL_RUNNER=%s\n' "$DIR" "$RUNNER" > "$PORTCONF/$NEW.conf.tmp"; chmod 644 "$PORTCONF/$NEW.conf.tmp"; mv -f "$PORTCONF/$NEW.conf.tmp" "$PORTCONF/$NEW.conf"
systemctl reset-failed "dazl-prod@$NEW.service" 2>/dev/null || true
systemctl start "dazl-prod@$NEW.service" || { journalctl -u "dazl-prod@$NEW.service" -n 30 --no-pager || true; die "dazl-prod@$NEW did not start; NOT switching (dazl.ai still on :$LIVE)"; }
MAINPID=; c=; NEW_INST=; ok=0
for _ in $(seq 1 "${PROD_HEALTH_TRIES:-90}"); do
  MAINPID=$(systemctl show -p MainPID --value "dazl-prod@$NEW.service")
  read -r c NEW_INST < <(health "http://127.0.0.1:$NEW" ready)
  if [ "$c" = "$SHA" ]; then
    lp=$(port_pids "$NEW" | head -1)
    if [ -n "$lp" ] && [ "$(unit_of "$lp")" = "dazl-prod@$NEW.service" ]; then ok=1; break; fi
    log "WARNING: :$NEW answers $SHA but the listener (pid ${lp:-?}, $(unit_of "${lp:-0}")) is not dazl-prod@$NEW"
  fi
  sleep "${PROD_HEALTH_SLEEP:-2}"
done
if [ $ok != 1 ]; then
  journalctl -u "dazl-prod@$NEW.service" -n 30 --no-pager || true
  stop_port "$NEW" "failed health" || true
  die "dazl-prod@$NEW did not report $SHA from its own process; NOT switching (dazl.ai still on :$LIVE)"
fi
log "6/10 dazl-prod@$NEW.service active (MainPID $MAINPID), /api/health = $SHA, instance $NEW_INST ($(( $(date +%s) - T0 ))s since start)"

# --- 7. local smoke on the spare
for pth in $SMOKE_PATHS; do
  code=$(http_code "http://127.0.0.1:$NEW$pth")
  [ "$code" = 200 ] || { stop_port "$NEW" "failed local smoke" || true; die "local smoke $pth on :$NEW -> $code; NOT switching (dazl.ai still on :$LIVE)"; }
done
python3 -I "$PAGES" "http://127.0.0.1:$NEW" || { stop_port "$NEW" "failed the sign-up pages check" || true; die "the sign-up pages check failed on :$NEW; NOT switching (dazl.ai still on :$LIVE)"; }
hydration_check "http://127.0.0.1:$NEW" || { stop_port "$NEW" "failed the hydration check" || true; die "the hydration check failed on :$NEW (the sign-up / sign-in form did not hydrate); NOT switching (dazl.ai still on :$LIVE)"; }
log "7/10 local smoke on :$NEW ok [$SMOKE_PATHS] + sign-up pages + hydration"

# Next lists its page files once, at start: only files outside the app processes follow a switch, or a rollback, in either direction.
# Publishing here only adds files under names no live release uses with other bytes, so a deploy that aborts later (boot, switch
# or public smoke) leaves every file the live release serves as it was; older releases' files are dropped only after the switch held.
as_app python3 -I "$PUBLISH" --no-prune "$STATIC_DIR" "$LIVE_WEB" "$DIR/web" || { stop_port "$NEW" "page files not published" || true; die "could not publish the page files of both releases; NOT switching (dazl.ai still on :$LIVE)"; }
marker_ok() { # the public site answers 200, completely, with exactly the value this publication wrote (no redirect followed)
  local t code; t=$(mktemp) || return 1
  code=$(curl -sS --max-time 10 -o "$t" -w '%{http_code}' "$PUBLIC_URL/_next/static/dazl-static-probe" 2>/dev/null) || { rm -f "$t"; return 1; }
  [ "$code" = 200 ] && [ -s "$t" ] && cmp -s -- "$t" "$STATIC_DIR/_next/static/dazl-static-probe"; local r=$?; rm -f "$t"; return $r
}
marker_ok || { stop_port "$NEW" "page files not served" || true; die "$PUBLIC_URL does not serve $STATIC_DIR ahead of the app (web/docs/DEPLOY.md, Serve page files ahead of the app); NOT switching (dazl.ai still on :$LIVE)"; }

# --- 8+9. switch, public smoke, stability window; auto-rollback on any failure
if ! boot_prepare "$NEW" "$LIVE"; then
  # Only deploy started this candidate. Keep both running if routing changed.
  [ "$(live_port)" = "$LIVE" ] || die "boot preparation failed and routing is uncertain; leaving both releases running"
  stop_port "$NEW" "boot preparation failed" || die "boot preparation failed and could not stop :$NEW"
  die "boot preparation failed; stopped :$NEW without switching Caddy"
fi
fail_back() {
  local reason=$1 rollback_sha rollback_inst
  log "AUTO-ROLLBACK: $reason"
  if ! read -r rollback_sha rollback_inst < <(health "http://127.0.0.1:$LIVE" ready) ||
     [ -z "$OLD_SHA" ] || [ "$rollback_sha" != "$OLD_SHA" ] ||
     [ -z "$rollback_inst" ] || [ "$rollback_inst" = - ]; then
    # Keep the known fallback available for a manual retry after it recovers.
    if [ -n "$OLD_SHA" ]; then write_state "$LIVE" "$OLD_SHA" "$SHA" "$NEW"; fi
    die "deploy of $SHA failed after the switch ($reason); rollback target :$LIVE did not report the expected healthy commit and a current instance. Leaving Caddy on :$NEW and both releases running. Check: deploy-prod.sh --status"
  fi
  # A supervised restart changes the instance ID without changing the release.
  boot_rearm
  if ! switch_caddy "$LIVE" || ! public_smoke "$OLD_SHA" "$rollback_inst"; then
    die "deploy of $SHA failed after the switch ($reason); switching back to :$LIVE did not verify. Leaving both releases running. Check: deploy-prod.sh --status"
  fi
  boot_restore
  log "dazl.ai is back on :$LIVE ($OLD_SHA, instance $rollback_inst)"
  bridge_check "$OLD_SHA" "$LIVE" || log "CRITICAL: dazl.ai is back on :$LIVE but home-page searches do not reach it. Check: deploy-prod.sh --status"
  stop_port "$NEW" "failed after the switch; Caddy is back on :$LIVE" || true
  die "deploy of $SHA failed after the switch and was rolled back ($reason)"
}
switch_caddy "$NEW" || {
  [ "$?" = 1 ] || die "caddy routing uncertain; leaving both releases running. Verify routing before retrying"
  boot_restore
  stop_port "$NEW" "caddy switch failed" || true
  die "caddy switch failed; dazl.ai still on :$LIVE"
}
TSW=$(date +%s)
log "8/10 switched Caddy to :$NEW"
public_smoke "$SHA" "$NEW_INST" pages || fail_back "public smoke failed"
hydration_check "$PUBLIC_URL" 2 || fail_back "the hydration check failed on $PUBLIC_URL (the sign-up / sign-in form did not hydrate)"
bridge_check "$SHA" "$NEW" || fail_back "home-page searches do not reach $SHA on :$NEW (the bridge check failed)"
NR0=$(systemctl show -p NRestarts --value "dazl-prod@$NEW.service") || fail_back "cannot inspect the restart count"
# stability window: checked every second, so a crash of the new release switches back within ~1-2 s, not at the end
for _ in $(seq 1 "$STABLE_S"); do
  sleep 1
  unit_active "$NEW" || fail_back "dazl-prod@$NEW is no longer active"
  [ "$(systemctl show -p NRestarts --value "dazl-prod@$NEW.service")" = "$NR0" ] || fail_back "dazl-prod@$NEW restarted during the stability window"
  [ "$(systemctl show -p MainPID --value "dazl-prod@$NEW.service")" = "$MAINPID" ] || fail_back "dazl-prod@$NEW changed MainPID (its process died)"
done
public_smoke "$SHA" "$NEW_INST" pages || fail_back "public smoke failed after the ${STABLE_S}s stability window"
bridge_check "$SHA" "$NEW" || fail_back "home-page searches do not reach $SHA on :$NEW (the bridge check failed after the ${STABLE_S}s stability window)"
log "9/10 public smoke + ${STABLE_S}s stability ok"

# --- 10. verify boot, record, prune (the old release keeps running for an instant rollback)
boot_commit || fail_back "boot verification failed"
mv -f "$OPS/prod.env.next" "$OPS/prod.env" || fail_back "could not record the release environment"
if [ -n "$OLD_SHA" ]; then write_state "$LIVE" "$OLD_SHA" "$SHA" "$NEW"
else write_state none "" "$SHA" "$NEW"; fi || fail_back "could not record deploy state"
boot_done
as_app python3 -I "$PUBLISH" "$STATIC_DIR" "$LIVE_WEB" "$DIR/web" || log "WARNING: could not drop the page files of older releases (they stay; harmless)"
if [ "$PRUNE" = 1 ]; then
  keep=" $DIR ${LIVE_WEB%/web} "
  cwds=$(for p in $(ss -l -t -n -p -H | grep -oP 'pid=\K[0-9]+' | sort -u); do readlink "/proc/$p/cwd" 2>/dev/null || echo '?'; done)
  if printf '%s\n' "$cwds" | grep -qxF '?'; then log "not pruning: a listener's directory cannot be read"
  else
    for d in "$RELEASE_ROOT"/dazl-*-prod; do
      [ -d "$d" ] && [ ! -L "$d" ] || continue
      case "$keep" in *" $d "*) continue ;; esac
      printf '%s\n' "$cwds" | grep -q -- "^$d" && continue
      # Only a port whose unit is still running holds its release: a stopped old slot's port file no longer keeps a release on disk.
      held=0; for c in "$PORTCONF"/*.conf; do [ -f "$c" ] || continue; grep -qxF "DAZL_RELEASE=$d" "$c" || continue
        unit_active "$(basename "$c" .conf)" && held=1; done
      [ "$held" = 1 ] && { log "keeping $d: a running port uses it"; continue; }
      [ "$(stat -c %U -- "$d")" != root ] || continue
      log "removing unused release $d"; as_user "$(stat -c %U -- "$d")" rm -rf -- "$d" 2>/dev/null || log "could not remove all of $d"
    done
  fi
fi
# /srv/dazl-prod/dazl-current names the release dazl.ai serves (Quest, Dec 14: it pointed at a deleted folder). Kept true on every switch.
point_current "$DIR"
log "memory after: $(free -m | awk '/^Mem/{print "used "$3" MB, available "$7" MB"} /^Swap/{print "swap used "$3" MB"}' | tr '\n' ' ')"
log "10/10 DONE: dazl.ai now $SHA on :$NEW (dazl-prod@$NEW, instance $NEW_INST). Switch at +$(( TSW - T0 ))s, total $(( $(date +%s) - T0 ))s. Previous ${OLD_SHA:-?} still running on :$LIVE: 'deploy-prod.sh --rollback' to switch back."
