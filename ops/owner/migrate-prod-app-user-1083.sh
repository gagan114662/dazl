#!/usr/bin/env bash
# #1083, run ONCE on the prod box as root: move dazl.ai from the ubuntu account (NOPASSWD sudo) to the dedicated dazl-prod user.
#
#   sudo bash migrate-prod-app-user-1083.sh            # dry run: prints every step and checks every precondition, changes nothing
#   sudo bash migrate-prod-app-user-1083.sh --apply    # does it; dazl.ai is down from "stop" to "start" (measured: printed at the end)
#   sudo bash migrate-prod-app-user-1083.sh --rollback # puts the ubuntu layout back (the replaced files are kept in /var/lib/dazl-1083-rollback)
#
# Run it from a checkout of the commit that carries it (the new unit, runner, deploy script and journald file are taken from
# ops/prod/ next to it), in a maintenance window, with no deploy running.
#
# What moves (same filesystem, so `mv` keeps every inode; the database is the same file, never copied):
#   /home/ubuntu/dazl-data            -> /srv/dazl-prod/dazl-data       (a symlink stays at the old path for the backup job and the ops door)
#   /home/ubuntu/dazl-<sha8>-prod     -> /srv/dazl-prod/dazl-<sha8>-prod
#   /home/ubuntu/dazl-pr16-run.env    -> /srv/dazl-prod/dazl-pr16-run.env  (paths inside rewritten /home/ubuntu/ -> /srv/dazl-prod/; a symlink
#                                        stays at the old path: the ops door, the staging deploy and swap-anthropic-key.sh read and write it there)
#   /home/ubuntu/dazl-current         -> /srv/dazl-prod/dazl-current
#   ~ubuntu/.cache/ms-playwright      copied to /srv/dazl-prod/home/.cache (the deploy's hydration check finds Chromium there)
# Every running dazl-prod@ instance is stopped; only the one Caddy points at is started again, and the deploy re-creates the spare.
set -euo pipefail
MODE=dry; case "${1:-}" in --apply) MODE=apply ;; --rollback) MODE=rollback ;; '') ;; *) echo "usage: $0 [--apply|--rollback]" >&2; exit 2 ;; esac
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/../prod" && pwd)
OLD=/home/ubuntu NEW=/srv/dazl-prod U=dazl-prod
UNIT=/etc/systemd/system/dazl-prod@.service LIB=/usr/local/lib/dazl-prod PORTCONF=/etc/dazl-prod/ports
CADDY=/etc/caddy/Caddyfile
KEEP=/var/lib/dazl-1083-rollback  # the replaced files; not in $LIB, where check-installed.sh refuses any extra file (#1191)
log() { echo "$(date -u +%H:%M:%S) $*"; }
die() { log "FAIL: $*"; exit 1; }
run() { if [ "$MODE" = dry ]; then echo "  would: $*"; else "$@"; fi; }
[ "$(id -u)" = 0 ] || die "run as root"
exec 9>/run/lock/dazl-prod-deploy.lock; flock -n 9 || die "a deploy holds /run/lock/dazl-prod-deploy.lock; nothing done"
live_port=$(sed -n '/^dazl.ai, www.dazl.ai/,/^}/s/^[[:space:]]*reverse_proxy[[:space:]]\+[^:]*:\(31[0-9][0-9]\).*/\1/p' "$CADDY" | head -1)
[[ $live_port =~ ^31[0-9]{2}$ ]] || die "cannot read the live port from $CADDY"
health() { curl -fsS --max-time 5 "http://127.0.0.1:$live_port/api/health" 2>/dev/null | grep -o '"commit":"[0-9a-f]*"' || true; }

if [ "$MODE" = rollback ]; then
  for f in dazl-prod@.service run-release.sh deploy-prod.sh pull-release.sh; do [ -f "$KEEP/$f" ] || die "no $KEEP/$f to roll back to"; done
  [ -d "$NEW/dazl-data" ] && [ -L "$OLD/dazl-data" ] || die "the layout is not the migrated one; nothing done"
  t0=$(date +%s)
  for u in $(systemctl list-units --plain --no-legend 'dazl-prod@*' | awk '{print $1}'); do systemctl stop "$u"; done
  rm "$OLD/dazl-data"; mv "$NEW/dazl-data" "$OLD/dazl-data"
  for d in "$NEW"/dazl-*-prod; do [ -d "$d" ] && mv "$d" "$OLD/"; done
  rm -f "$OLD/dazl-pr16-run.env"; mv "$NEW/dazl-pr16-run.env" "$OLD/dazl-pr16-run.env"; sed -i "s#$NEW/#$OLD/#g" "$OLD/dazl-pr16-run.env"
  for d in "$OLD"/dazl-*-prod; do [ -f "$d/.release.env" ] && sed -i "s#$NEW/#$OLD/#g" "$d/.release.env"; done
  chown -R ubuntu:ubuntu "$OLD/dazl-data" "$OLD"/dazl-*-prod "$OLD/dazl-pr16-run.env"
  chgrp -R ubuntu /var/lib/dazl-ledger
  sed -i "s#$NEW/#$OLD/#" "$PORTCONF"/*.conf
  ln -sfn "$(readlink "$NEW/dazl-current" | sed "s#$NEW/#$OLD/#")" "$OLD/dazl-current"
  cp -p "$KEEP/dazl-prod@.service" "$UNIT"; for f in run-release.sh deploy-prod.sh pull-release.sh; do cp -p "$KEEP/$f" "$LIB/$f"; done
  rm -f "$NEW/dazl-current"
  rm -f /etc/systemd/system/dazl-backup.service.d/1083-umask.conf /etc/systemd/system/dazl-backup-check.service.d/1083-umask.conf
  systemctl daemon-reload; systemctl start "dazl-prod@$live_port"
  for _ in $(seq 60); do [ -n "$(health)" ] && break; sleep 1; done
  log "rolled back; dazl.ai answered $(health) after $(( $(date +%s) - t0 ))s down"; exit 0
fi

# --- preconditions (dry run and apply) ---
log "mode=$MODE live port=$live_port health=[$(health)]"
[ -n "$(health)" ] || die "the live port does not answer health; fix that first"
[ -d "$OLD/dazl-data" ] && [ ! -L "$OLD/dazl-data" ] || die "$OLD/dazl-data is not the old data directory (already migrated?)"
[ ! -e "$NEW/dazl-data" ] || die "$NEW/dazl-data already exists"
[ "$(stat -c %d "$OLD")" = "$(stat -c %d /srv)" ] || die "$OLD and /srv are on different filesystems: mv would copy the database"
[ -f "$OLD/dazl-pr16-run.env" ] && [ ! -L "$OLD/dazl-pr16-run.env" ] || die "$OLD/dazl-pr16-run.env is missing or already a link"
live_rel=$(sed -n 's/^DAZL_RELEASE=//p' "$PORTCONF/$live_port.conf")
[[ $live_rel == "$OLD"/dazl-*-prod && -d $live_rel ]] || die "the live release '$live_rel' is not under $OLD"
for f in dazl-prod@.service run-release.sh deploy-prod.sh pull-release.sh journald-dazl.conf; do [ -f "$HERE/$f" ] || die "$HERE/$f missing"; done
grep -q '^User=dazl-prod$' "$HERE/dazl-prod@.service" || die "$HERE/dazl-prod@.service is not the #1083 unit"
grep -q -- '-H 127.0.0.1' "$HERE/run-release.sh" || die "$HERE/run-release.sh is not the #1083 runner"
db_ino=$(stat -c %i "$OLD/dazl-data/dazl-pr16.db")
log "database inode $db_ino; releases: $(ls -d "$OLD"/dazl-*-prod | tr '\n' ' ')"
log "running instances: $(systemctl list-units --plain --no-legend 'dazl-prod@*' | awk '{print $1}' | tr '\n' ' ')"

# --- before the stop: everything that needs no downtime ---
id "$U" >/dev/null 2>&1 || run useradd --system --user-group --home-dir "$NEW/home" --no-create-home --shell /usr/sbin/nologin "$U"
run usermod -aG "$U" ubuntu
run install -d -o "$U" -g "$U" -m 2770 "$NEW"
run install -d -o "$U" -g "$U" -m 2770 "$NEW/home" "$NEW/home/.cache"
[ -d "$OLD/.cache/ms-playwright" ] && run cp -a "$OLD/.cache/ms-playwright" "$NEW/home/.cache/"
run install -d -o root -g root -m 700 "$KEEP"
run cp -p "$UNIT" "$KEEP/"
for f in run-release.sh deploy-prod.sh pull-release.sh; do run cp -p "$LIB/$f" "$KEEP/"; done
run install -d -m 755 /etc/systemd/journald.conf.d
run install -o root -g root -m 644 "$HERE/journald-dazl.conf" /etc/systemd/journald.conf.d/dazl.conf
for s in dazl-backup dazl-backup-check; do
  run install -d -m 755 "/etc/systemd/system/$s.service.d"
  if [ "$MODE" = apply ]; then printf '[Service]\n# #1083: share the database files with the app (group dazl-prod)\nUMask=0007\n' > "/etc/systemd/system/$s.service.d/1083-umask.conf"
  else echo "  would: write /etc/systemd/system/$s.service.d/1083-umask.conf (UMask=0007)"; fi
done

# --- downtime: stop, move, own, start ---
t0=$(date +%s)
for u in $(systemctl list-units --plain --no-legend 'dazl-prod@*' | awk '{print $1}'); do run systemctl stop "$u"; done
run mv "$OLD/dazl-data" "$NEW/dazl-data"
run ln -s "$NEW/dazl-data" "$OLD/dazl-data"
for d in "$OLD"/dazl-*-prod; do run mv "$d" "$NEW/"; done
run mv "$OLD/dazl-pr16-run.env" "$NEW/dazl-pr16-run.env"
run sed -i "s#$OLD/#$NEW/#g" "$NEW/dazl-pr16-run.env"
run ln -s "$NEW/dazl-pr16-run.env" "$OLD/dazl-pr16-run.env"
if [ "$MODE" = apply ]; then for d in "$NEW"/dazl-*-prod; do [ -f "$d/.release.env" ] && sed -i "s#$OLD/#$NEW/#g" "$d/.release.env"; done
else echo "  would: rewrite $OLD/ -> $NEW/ in each release's .release.env"; fi
run chown -R "$U:$U" "$NEW"
run chmod -R g+rwX,o-rwx "$NEW"
run find "$NEW" -type d -exec chmod g+s {} +
run chgrp -R "$U" /var/lib/dazl-ledger
run chmod -R g+rwX /var/lib/dazl-ledger
run sed -i "s#^DAZL_RELEASE=$OLD/#DAZL_RELEASE=$NEW/#" "$PORTCONF"/*.conf
run ln -sfn "$NEW/$(basename "$live_rel")" "$NEW/dazl-current"
run rm -f "$OLD/dazl-current"
run install -o root -g root -m 644 "$HERE/dazl-prod@.service" "$UNIT"
for f in run-release.sh deploy-prod.sh pull-release.sh; do run install -o root -g root -m 755 "$HERE/$f" "$LIB/$f"; done
run systemctl daemon-reload
run systemctl restart systemd-journald
run systemctl start "dazl-prod@$live_port"
[ "$MODE" = dry ] && { log "dry run complete: every precondition holds; nothing changed"; exit 0; }
for _ in $(seq 90); do [ -n "$(health)" ] && break; sleep 1; done
down=$(( $(date +%s) - t0 ))
[ -n "$(health)" ] || die "dazl.ai did not come back on :$live_port after ${down}s: run --rollback"
systemctl enable --quiet "dazl-prod@$live_port"
for p in $(ls "$PORTCONF" | sed -n 's/\.conf$//p'); do [ "$p" = "$live_port" ] || systemctl disable --quiet "dazl-prod@$p" 2>/dev/null || true; done

# --- verify (issue #1083's own live checks) ---
pid=$(systemctl show -p MainPID --value "dazl-prod@$live_port")
log "down for ${down}s; health $(health)"
log "user: $(ps -o user= -p "$pid")  (want $U)"
log "listen: $(ss -ltnH "sport = :$live_port" | awk '{print $4}' | tr '\n' ' ') (want 127.0.0.1:$live_port only)"
log "database inode: $(stat -c %i "$NEW/dazl-data/dazl-pr16.db") (was $db_ino)"
log "sudo: $(runuser -u "$U" -- sudo -n true 2>&1 | head -1)"
log "https: $(curl -sS -o /dev/null -w '%{http_code}' https://dazl.ai/api/health)"
