#!/usr/bin/env bash
# #1083, run ONCE on the prod box as root: move dazl.ai from the ubuntu account (NOPASSWD sudo) to the dedicated dazl-prod user.
#
#   sudo bash migrate-prod-app-user-1083.sh            # dry run: checks every precondition and prints every step, changes nothing
#   sudo bash migrate-prod-app-user-1083.sh --apply    # does it; dazl.ai is down from "stop" to "up" (measured, printed)
#   sudo bash migrate-prod-app-user-1083.sh --rollback # puts the ubuntu layout back, from ANY half-done state; safe to run twice
#
# If any step after the stop fails (or the run is interrupted) before the site answers on the new layout, --apply puts the old layout
# back and starts the site again by itself. A check that fails after that (boot enable, journal cap, backups, public HTTPS) exits 1 and
# leaves the new layout serving: read the log, then fix it or run --rollback.
# Run it from a checkout of the commit that carries it (the new files come from ops/prod/ next to it), in a maintenance window.
# Rehearsal, including a failure at every step: ops/owner/rehearse-prod-app-user-1083.sh.
#
# What moves (same filesystem, so `mv` is a rename: the database is the same file, never copied):
#   /home/ubuntu/dazl-data, dazl-<sha8>-prod, dazl-pr16-run.env, dazl-current  -> /srv/dazl-prod/
#   Links stay at the old data and run env paths: the backup job, the ops door, the staging deploy and swap-anthropic-key.sh use them.
# Every dazl-prod@ instance is stopped and only the one Caddy points at is started again, so `deploy-prod.sh --rollback` has no
# target until the next deploy. The replaced files are kept in /var/lib/dazl-1083-rollback.
# The backup units (dazl-backup, dazl-backup-check) run the live release's own scripts, which the app user can change from here on:
# they move to the app user too, never staying on ubuntu (NOPASSWD sudo). Their backup directory and the off-host recipients follow.
set -euo pipefail
MODE=dry; case "${1:-}" in --apply) MODE=apply ;; --rollback) MODE=rollback ;; '') ;; *) echo "usage: $0 [--apply|--rollback]" >&2; exit 2 ;; esac
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/../prod" && pwd)
OLD=/home/ubuntu NEW=/srv/dazl-prod U=dazl-prod
UNIT=/etc/systemd/system/dazl-prod@.service LIB=/usr/local/lib/dazl-prod PORTCONF=/etc/dazl-prod/ports
CADDY=/etc/caddy/Caddyfile JOURNALD=/etc/systemd/journald.conf.d/dazl.conf
KEEP=/var/lib/dazl-1083-rollback  # not in $LIB, where check-installed.sh refuses any extra file (#1191)
LEDGER_DIR=/var/lib/dazl-ledger LEDGER=/var/lib/dazl-ledger/tombstones.jsonl
# Only these two are installed by hand; the installer (ops/release/installer.sh, installed as deploy-prod.sh) unpacks every other script with the release it deploys.
SCRIPTS='run-release.sh deploy-prod.sh'
# deploy-prod.sh on the box is the installer, not the script of that name in ops/prod
src() { if [ "$1" = deploy-prod.sh ]; then echo "$HERE/../release/installer.sh"; else echo "$HERE/$1"; fi; }
JOBS='dazl-backup dazl-backup-check dazl-staging-prebuilt'  # timers that read the database or the run env
BACKUPS='dazl-backup dazl-backup-check'  # units that run code from the live release
BACKUP_ETC=/etc/dazl-backup
backup_dir=$(sed -n 's/^BACKUP_DIR=//p' "$BACKUP_ETC/env" 2>/dev/null | head -1 || true)
recip=$(sed -n 's/^OFFHOST_AGE_RECIPIENTS=//p' "$BACKUP_ETC/env" 2>/dev/null | head -1 || true)
WAIT_UP=${MIGRATE_WAIT_UP_S:-60}
RUNLOG=/var/log/dazl-1083-migrate.log
STOPPED=0 DONE=0 JOBS_PAUSED=0 T0=0 TEE=
trap '' PIPE  # a lost ssh connection must not kill the script before it has put the site back
log() { echo "$(date -u +%H:%M:%S) $*" || true; }
die() { log "FAIL: $*"; exit 1; }
run() { if [ "$MODE" = dry ]; then echo "  would: $*"; else "$@"; fi; }
[ "$(id -u)" = 0 ] || die "run as root"
if [ "$MODE" != dry ]; then  # everything also goes to $RUNLOG, which outlives the connection
  (umask 077; : >> "$RUNLOG"); exec > >(trap '' INT TERM HUP PIPE; exec tee -p -a "$RUNLOG") 2>&1; TEE=$!
fi
exec 9>/run/lock/dazl-prod-deploy.lock; flock -n 9 || die "a deploy holds /run/lock/dazl-prod-deploy.lock; nothing done"
live_port=$(sed -n '/^dazl.ai, www.dazl.ai/,/^}/s/^[[:space:]]*reverse_proxy[[:space:]]\+[^:]*:\(31[0-9][0-9]\).*/\1/p' "$CADDY" | head -1)
[[ $live_port =~ ^31[0-9]{2}$ ]] || die "cannot read the live port from $CADDY"
health() { curl -fsS --max-time "${1:-5}" "http://127.0.0.1:$live_port/api/health" 2>/dev/null | grep -o '"commit":"[0-9a-f]*"' || true; }
# WAIT_UP is a deadline in seconds, not a count of tries: a request that hangs only spends what is left of it
wait_up() {
  local end=$(( $(date +%s) + WAIT_UP )) left
  while left=$(( end - $(date +%s) )); [ "$left" -gt 0 ]; do
    [ -z "$(health $(( left < 5 ? left : 5 )))" ] || return 0
    [ $(( end - $(date +%s) )) -le 0 ] || sleep 1
  done; return 1
}
stop_all() { local u; for u in $(systemctl list-units --plain --no-legend 'dazl-prod@*' | awk '{print $1}'); do run systemctl stop "$u"; done; }
# rename only when it is still at $1 and nothing is at $2, so a repeated or half-done run is safe
move() { if [ -e "$1" ] && [ ! -L "$1" ] && [ ! -e "$2" ] && [ ! -L "$2" ]; then run mv -T "$1" "$2"; fi; }
append_only() { [[ $(lsattr -d -- "$LEDGER" | cut -d' ' -f1) == *a* ]]; }
# The deletion ledger is append-only (chattr +a, #1089): the kernel refuses chown and chmod until root clears the flag. Clear it, hand
# the group over, set it again and read it back. $1 = the app's user and group.
ledger_to() {
  run chattr -a "$LEDGER"
  run chown "$1:$1" "$LEDGER_DIR"; run chgrp "$1" "$LEDGER"; run chmod 660 "$LEDGER"
  run chattr +a "$LEDGER"
  [ "$MODE" = dry ] || append_only || { log "the deletion ledger is not append-only"; return 1; }
}
pause_jobs() {  # which timers ran is kept on disk, so a rollback after a hard kill starts exactly those again
  local j i; JOBS_PAUSED=1
  if [ "$MODE" != dry ] && [ ! -f "$KEEP/timers" ]; then
    for j in $JOBS; do if [ "$(systemctl is-active "$j.timer" || true)" = active ]; then echo "$j"; fi; done > "$KEEP/timers.new"; mv -T "$KEEP/timers.new" "$KEEP/timers"
  fi
  for j in $JOBS; do run systemctl stop "$j.timer"; done
  [ "$MODE" = dry ] && return 0
  for j in $JOBS; do
    for i in $(seq 300); do case "$(systemctl is-active "$j.service" || true)" in active|activating|deactivating|reloading) sleep 1 ;; *) continue 2 ;; esac; done
    die "$j.service is still running after 5 minutes; nothing moved"
  done
}
resume_jobs() {
  local j bad=0; [ "$JOBS_PAUSED" = 1 ] || return 0
  for j in $(if [ "$MODE" = dry ]; then echo "$JOBS"; else cat "$KEEP/timers"; fi); do run systemctl start "$j.timer" || { bad=1; log "WARNING: start $j.timer by hand"; }; done
  [ "$MODE" = dry ] || [ "$bad" = 1 ] || rm -f "$KEEP/timers"
}

# Called as `to_old || ...`: set -e is off inside, every step is tried, and the result is judged by old_ok and the health check.
to_old() {
  local d f
  stop_all
  [ ! -L "$OLD/dazl-data" ] || [ ! -d "$NEW/dazl-data" ] || rm -f "$OLD/dazl-data"
  move "$NEW/dazl-data" "$OLD/dazl-data"
  for d in "$NEW"/dazl-*-prod; do move "$d" "$OLD/$(basename "$d")"; done
  [ ! -L "$OLD/dazl-pr16-run.env" ] || [ ! -f "$NEW/dazl-pr16-run.env" ] || rm -f "$OLD/dazl-pr16-run.env"
  move "$NEW/dazl-pr16-run.env" "$OLD/dazl-pr16-run.env"
  for f in "$OLD/dazl-pr16-run.env" "$OLD"/dazl-*-prod/.release.env "$PORTCONF"/*.conf; do [ ! -f "$f" ] || sed -i "s#$NEW/#$OLD/#g" "$f"; done
  chown -R ubuntu:ubuntu "$OLD/dazl-data" "$OLD"/dazl-*-prod "$OLD/dazl-pr16-run.env"; chmod 600 "$OLD/dazl-pr16-run.env"
  ledger_to ubuntu
  d=$(sed -n 's/^DAZL_RELEASE=//p' "$PORTCONF/$live_port.conf"); [ ! -d "$d" ] || ln -sfn "$d" "$OLD/dazl-current"
  rm -f "$NEW/dazl-current"
  [ ! -f "$KEEP/dazl-prod@.service" ] || cp -p "$KEEP/dazl-prod@.service" "$UNIT"
  for f in $SCRIPTS; do [ ! -f "$KEEP/$f" ] || cp -p "$KEEP/$f" "$LIB/$f"; done
  for f in $BACKUPS; do rm -f "/etc/systemd/system/$f.service.d/1083-umask.conf"; rmdir "/etc/systemd/system/$f.service.d" 2>/dev/null; done
  [ -z "$backup_dir" ] || [ ! -d "$backup_dir" ] || chown -R ubuntu:ubuntu "$backup_dir"
  [ ! -d "$BACKUP_ETC" ] || chgrp ubuntu "$BACKUP_ETC"; [ -z "$recip" ] || [ ! -f "$recip" ] || chgrp ubuntu "$recip"
  [ ! -f "$JOURNALD" ] || { rm -f "$JOURNALD"; systemctl restart systemd-journald; }
  systemctl daemon-reload
  systemctl start "dazl-prod@$live_port"
  wait_up
}
old_ok() {
  [ -d "$OLD/dazl-data" ] && [ ! -L "$OLD/dazl-data" ] && [ -f "$OLD/dazl-pr16-run.env" ] && [ ! -L "$OLD/dazl-pr16-run.env" ] &&
    grep -q '^User=ubuntu$' "$UNIT" && grep -q "^DAZL_RELEASE=$OLD/" "$PORTCONF/$live_port.conf" && append_only && [ -n "$(health)" ] &&
    [ "$(app_user)" = ubuntu ]
}
app_user() { stat -c %U "/proc/$(systemctl show -p MainPID --value "dazl-prod@$live_port")" 2>/dev/null; }
put_back() {
  to_old || true
  if old_ok; then log "the old layout is back and dazl.ai answers $(health); down for $(( $(date +%s) - T0 ))s"; return 0; fi
  log "NOT RESTORED: the old layout or the site is not right. Run --rollback again, then: journalctl -u dazl-prod@$live_port -n 50"; return 1
}
finish() {
  local rc=$?; trap - EXIT; trap '' INT TERM HUP
  if [ "$STOPPED" = 1 ] && [ "$DONE" = 0 ]; then log "a step failed after the stop: putting the old layout back"; put_back || true; rc=1; fi
  resume_jobs || true
  if [ -n "$TEE" ]; then exec >&- 2>&-; wait "$TEE" || true; fi
  exit "$rc"
}
trap finish EXIT; trap 'exit 130' INT TERM HUP

if [ "$MODE" = rollback ]; then
  for f in dazl-prod@.service $SCRIPTS; do [ -f "$KEEP/$f" ] || die "no $KEEP/$f: --apply never got as far as changing anything"; done
  pause_jobs; T0=$(date +%s); put_back || exit 1; exit 0
fi

# --- preconditions (dry run and apply) ---
log "mode=$MODE live port=$live_port health=[$(health)]"
[ -n "$(health)" ] || die "the live port does not answer health; fix that first"
[ -d "$OLD/dazl-data" ] && [ ! -L "$OLD/dazl-data" ] || die "$OLD/dazl-data is not the old data directory (already migrated?)"
[ ! -e "$NEW/dazl-data" ] || die "$NEW/dazl-data already exists"
dest=$NEW; [ -d "$NEW" ] || dest=$(dirname "$NEW")
for f in "$OLD/dazl-data" "$OLD/dazl-data/dazl-pr16.db" "$OLD"/dazl-*-prod "$OLD/dazl-pr16-run.env"; do
  [ ! -e "$f" ] || [ "$(stat -c %d "$f")" = "$(stat -c %d "$dest")" ] || die "$f and $dest are on different filesystems: mv would copy it while the site is down"
done
[ -f "$OLD/dazl-pr16-run.env" ] && [ ! -L "$OLD/dazl-pr16-run.env" ] || die "$OLD/dazl-pr16-run.env is missing or already a link"
live_rel=$(sed -n 's/^DAZL_RELEASE=//p' "$PORTCONF/$live_port.conf")
[[ $live_rel == "$OLD"/dazl-*-prod && -d $live_rel ]] || die "the live release '$live_rel' is not under $OLD"
for f in dazl-prod@.service $SCRIPTS journald-dazl.conf; do [ -f "$(src "$f")" ] || die "$(src "$f") missing"; done
grep -q '^User=dazl-prod$' "$HERE/dazl-prod@.service" || die "$HERE/dazl-prod@.service is not the #1083 unit"
grep -q -- '-H 127.0.0.1' "$HERE/run-release.sh" || die "$HERE/run-release.sh is not the #1083 runner"
grep -q '^User=ubuntu$' "$UNIT" || die "$UNIT is not the old unit (a half-done rollback?): run --rollback first"
for f in chattr lsattr runuser; do command -v "$f" >/dev/null || die "$f is not installed"; done
[ -f "$LEDGER" ] || die "no deletion ledger at $LEDGER"
[[ $backup_dir == /* && -d $backup_dir && $backup_dir != "$OLD"/* && $backup_dir != "$NEW"/* ]] || die "BACKUP_DIR in $BACKUP_ETC/env is not a directory outside $OLD and $NEW: '$backup_dir'"
[ -z "$recip" ] || [ -f "$recip" ] || die "OFFHOST_AGE_RECIPIENTS in $BACKUP_ETC/env names no file: '$recip'"
grep -q "^\(export \)\?DAZL_TOMBSTONE_LEDGER=[\"']\?${LEDGER}[\"']\?\$" "$OLD/dazl-pr16-run.env" || die "the app's ledger is not $LEDGER"
append_only || die "$LEDGER is not append-only: run ops/backup/install-prod.sh first"
node=$(PATH=/usr/local/bin:/usr/bin:/bin command -v node) || die "no node on the unit's PATH"
[[ $(readlink -f "$node") != /home/* && $(readlink -f "$node") != /root/* ]] || die "node is under a home directory, which the unit cannot see"
[ -d "$OLD/.cache/ms-playwright" ] || die "no $OLD/.cache/ms-playwright: the next deploy's browser check would fail"
# only paths this script rewrites may name the old home; anything else would be invisible to the sandboxed app
stray() { grep -HoE "$OLD([^A-Za-z0-9_].*)?\$" "$@" 2>/dev/null | grep -vE "$OLD/dazl-(data|current|pr16-run\.env|[0-9a-f]{8}-prod)" | cut -c1-120 || true; }
left=$(stray "$OLD/dazl-pr16-run.env" "$OLD"/dazl-*-prod/.release.env); [ -z "$left" ] || die "paths this script does not move: $left"
db_ino=$(stat -c %i "$OLD/dazl-data/dazl-pr16.db")
log "database inode $db_ino; releases: $(ls -d "$OLD"/dazl-*-prod | tr '\n' ' ')"
log "running instances: $(systemctl list-units --plain --no-legend 'dazl-prod@*' | awk '{print $1}' | tr '\n' ' ')"
log "journal now: $(journalctl --disk-usage 2>/dev/null | grep -oE '[0-9.]+[KMGT]' | head -1) (the new cap is 500M: anything above it is deleted)"

# --- before the stop: everything that needs no downtime ---
run install -d -o root -g root -m 700 "$KEEP"
run cp -p "$UNIT" "$KEEP/"
# never replace a kept original with the new file an unfinished rollback may have left installed
for f in $SCRIPTS; do if [ -f "$KEEP/$f" ] && cmp -s "$LIB/$f" "$(src "$f")"; then log "keeping the earlier copy of $f"; else run cp -p "$LIB/$f" "$KEEP/"; fi; done
id "$U" >/dev/null 2>&1 || run useradd --system --user-group --home-dir "$NEW/home" --no-create-home --shell /usr/sbin/nologin "$U"
run usermod -aG "$U" ubuntu
run install -d -o "$U" -g "$U" -m 2770 "$NEW" "$NEW/home" "$NEW/home/.cache"
run cp -a "$OLD/.cache/ms-playwright" "$NEW/home/.cache/"
# the sandbox itself, before anything stops: the new user can run node with the unit's restrictions
run systemd-run --quiet --wait --collect -p "User=$U" -p "Group=$U" -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes -p NoNewPrivileges=yes -p "ReadWritePaths=$NEW $LEDGER_DIR" "$node" -e 'require("fs").accessSync(process.argv[1], 2)' "$NEW"
pause_jobs

# --- downtime: stop, move, own, start. Any failure from here puts the old layout back (finish) ---
T0=$(date +%s); [ "$MODE" = dry ] || STOPPED=1
stop_all
move "$OLD/dazl-data" "$NEW/dazl-data"
run ln -s "$NEW/dazl-data" "$OLD/dazl-data"
for d in "$OLD"/dazl-*-prod; do move "$d" "$NEW/$(basename "$d")"; done
move "$OLD/dazl-pr16-run.env" "$NEW/dazl-pr16-run.env"
run ln -s "$NEW/dazl-pr16-run.env" "$OLD/dazl-pr16-run.env"
if [ "$MODE" = dry ]; then echo "  would: rewrite $OLD/ -> $NEW/ in the run env, each .release.env and $PORTCONF/*.conf"
else
  for f in "$NEW/dazl-pr16-run.env" "$NEW"/dazl-*-prod/.release.env "$PORTCONF"/*.conf; do if [ -f "$f" ]; then sed -i "s#$OLD/#$NEW/#g" "$f"; fi; done
  if grep -l "$OLD" "$NEW/dazl-pr16-run.env" "$NEW"/dazl-*-prod/.release.env "$PORTCONF/$live_port.conf" 2>/dev/null; then die "the old home is still named in the files above"; fi
fi
run chmod -R g+rwX,o-rwx "$NEW"
run find "$NEW" -type d -not -perm -2000 -exec chmod g+s '{}' +
run chown -R "$U:$U" "$NEW"
ledger_to "$U"
run ln -sfn "$NEW/$(basename "$live_rel")" "$NEW/dazl-current"
run rm -f "$OLD/dazl-current"
run install -o root -g root -m 644 "$HERE/dazl-prod@.service" "$UNIT"
for f in $SCRIPTS; do run install -o root -g root -m 755 "$(src "$f")" "$LIB/$f"; done
run chown -R "$U:$U" "$backup_dir"
run chgrp "$U" "$BACKUP_ETC"; [ -z "$recip" ] || run chgrp "$U" "$recip"
for s in $BACKUPS; do
  run install -d -m 755 "/etc/systemd/system/$s.service.d"
  if [ "$MODE" = dry ]; then echo "  would: write /etc/systemd/system/$s.service.d/1083-umask.conf (User=$U, UMask=0007)"
  else printf '[Service]\n# #1083: it runs the live release'"'"'s scripts, which the app can change: never as a sudo user\nUser=%s\nGroup=%s\nUMask=0007\n' "$U" "$U" > "/etc/systemd/system/$s.service.d/1083-umask.conf"; fi
done
run systemctl daemon-reload
if [ "$MODE" != dry ]; then for s in $BACKUPS; do [ "$(systemctl show -p User --value "$s.service")" = "$U" ] || die "$s.service does not run as $U"; done; fi
run systemctl start "dazl-prod@$live_port"
[ "$MODE" = dry ] && { resume_jobs; JOBS_PAUSED=0; log "dry run complete: every precondition holds; nothing changed"; exit 0; }
wait_up || die "dazl.ai did not come back on :$live_port within ${WAIT_UP}s"
[ "$(app_user)" = "$U" ] || die "the app does not run as $U"
[ "$(stat -c %i "$NEW/dazl-data/dazl-pr16.db")" = "$db_ino" ] || die "the database is not the same file"
runuser -u ubuntu -- test -r "$OLD/dazl-data/dazl-pr16.db" || die "ubuntu (ops door, staging) cannot read the database through the old path"
runuser -u "$U" -- test -w "$backup_dir" || die "the backup user $U cannot write $backup_dir"
runuser -u "$U" -- sh -c ': >> "$1"' sh "$LEDGER" || die "the app user cannot append to the deletion ledger"  # opens for append, writes nothing
DONE=1; log "up: down for $(( $(date +%s) - T0 ))s; health $(health); the app runs as $U"

# --- the site is up on the new layout: from here a problem is reported, never rolled back by itself ---
bad=0; warn() { log "CHECK FAILED: $*"; bad=1; }
systemctl enable --quiet "dazl-prod@$live_port" || warn "enable dazl-prod@$live_port at boot"
for p in $(ls "$PORTCONF" | sed -n 's/\.conf$//p'); do [ "$p" = "$live_port" ] || systemctl disable --quiet "dazl-prod@$p" 2>/dev/null || true; done
install -d -m 755 "$(dirname "$JOURNALD")" && install -o root -g root -m 644 "$HERE/journald-dazl.conf" "$JOURNALD" && systemctl restart systemd-journald || warn "the journal size cap"
listen=$(ss -ltnH "sport = :$live_port" | awk '{print $4}' | sort -u | tr '\n' ' '); [ "$listen" = "127.0.0.1:$live_port " ] || warn "it listens on '$listen', not only 127.0.0.1"
if runuser -u "$U" -- sudo -n true 2>/dev/null; then warn "$U has sudo"; fi
systemctl start dazl-backup.service || warn "a backup run as $U (journalctl -u dazl-backup)"
systemctl start dazl-backup-check.service || warn "the backup check (journalctl -u dazl-backup-check)"
# the shared verdict (ops/health-smoke.mjs): the request and the judge must both succeed and name a commit
public_healthy() { local got; got=$(curl -sS --max-time 15 --max-redirs 0 -w '\n%{http_code}' https://dazl.ai/api/health | node "$HERE/../health-smoke.mjs" --judge ready) || return 1; [[ ${got%% *} =~ ^[0-9a-f]{40}$ ]]; }
public_healthy || warn "https://dazl.ai/api/health is not healthy"
[ "$bad" = 0 ] && log "all checks passed" || { log "the site is up, but fix the checks above or run --rollback"; exit 1; }
