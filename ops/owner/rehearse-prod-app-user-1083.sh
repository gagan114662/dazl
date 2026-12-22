#!/usr/bin/env bash
# Rehearses migrate-prod-app-user-1083.sh in a throwaway container with no network. Never run the inner part on a real box.
#   bash ops/owner/rehearse-prod-app-user-1083.sh
# systemctl, curl, ss, sudo, node and the sandbox probe are stubs, so it proves the file moves, ownership, the append-only ledger and
# the recovery; it does NOT prove the app starts under the real systemd sandbox.
set -euo pipefail
if [ "${1:-}" != --inside ]; then
  root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
  # one container per part, side by side: they share nothing
  out=$(mktemp -d); trap 'rm -rf "$out"' EXIT; pids=(); rc=0
  for part in paths fail term kill gone mount; do extra=(); [ $part != mount ] || extra=(--tmpfs /srv/dazl-prod)
    docker run --rm --init --network none --cap-add LINUX_IMMUTABLE -e DAZL_REHEARSAL=1 "${extra[@]}" -v "$root/ops:/ops:ro" --entrypoint bash \
      pgvector/pgvector:0.8.1-pg16 /ops/owner/rehearse-prod-app-user-1083.sh --inside $part > "$out/$part" 2>&1 & pids+=($!)
  done
  for p in "${pids[@]}"; do wait "$p" || rc=1; done
  for part in paths fail term kill gone mount; do echo "== $part"; cat "$out/$part"; grep -qx 'PART PASSED' "$out/$part" || rc=1; done
  [ $rc = 0 ] && echo "REHEARSAL PASSED" || echo "REHEARSAL FAILED"; exit $rc
fi
PART=$2
[ "${DAZL_REHEARSAL:-}" = 1 ] && [ -f /.dockerenv ] || { echo "only inside the rehearsal container" >&2; exit 2; }
M=/ops/owner/migrate-prod-app-user-1083.sh S=/stub ST=/stubstate LEDGER=/var/lib/dazl-ledger/tombstones.jsonl
export MIGRATE_WAIT_UP_S=2
useradd -m -u 1000 ubuntu; mkdir -p $S $ST
cat > $S/systemctl <<'X'
#!/bin/bash
st=/stubstate; a=(); for x in "$@"; do case $x in --quiet|--plain|--no-legend|--value) ;; *) a+=("$x") ;; esac; done
u=${a[1]:-}
case "${a[0]}" in
  list-units) for f in $st/dazl-prod@*.pid; do [ -e "$f" ] && echo "$(basename "$f" .pid).service loaded active running"; done; exit 0 ;;
  is-active) [ -f "$st/$u.on" ] && echo active || { echo inactive; exit 3; } ;;
  show) if [ "${a[2]:-}" = User ]; then u=${a[-1]%.service}; v=$(cat /etc/systemd/system/$u.service.d/*.conf 2>/dev/null | sed -n 's/^User=//p' | tail -1); echo "${v:-ubuntu}"
    else cat "$st/${a[-1]}.pid"; fi ;;
  stop) u=${u%.service}; [ -f "$st/$u.pid" ] && { kill "$(cat "$st/$u.pid")"; /bin/rm "$st/$u.pid"; }; /bin/rm -f "$st/$u.on"; exit 0 ;;
  start) case $u in
      dazl-prod@*) u=${u%.service}; p=${u#*@}; usr=$(sed -n 's/^User=//p' /etc/systemd/system/dazl-prod@.service); rel=$(sed -n 's/^DAZL_RELEASE=//p' /etc/dazl-prod/ports/$p.conf)
        [ -e "$st/broken" ] && [ "$usr" = dazl-prod ] && exit 0
        db=$(sed -n 's/^DB_PATH=//p' "$rel/.release.env"); runuser -u "$usr" -- test -w "$db" && runuser -u "$usr" -- sh -c 'echo l >> /var/lib/dazl-ledger/tombstones.jsonl' || { echo "stub: $usr cannot use $db or the ledger" >&2; exit 1; }
        setsid runuser -u "$usr" -- sleep 9999 >/dev/null 2>&1 9>&- & sleep 0.1; pgid=$!
        c=$(cat /proc/$pgid/task/$pgid/children 2>/dev/null | awk '{print $1}'); echo "${c:-$pgid}" > "$st/$u.pid" ;;
      dazl-backup.service|dazl-backup-check.service) usr=$("$0" show -p User --value "$u")
        runuser -u "$usr" -- test -r /home/ubuntu/dazl-data/dazl-pr16.db && runuser -u "$usr" -- test -w /var/backups/dazl && runuser -u "$usr" -- test -r /etc/dazl-backup/recipients.txt ;;
      *.service) ;;  # a oneshot job that has finished is inactive again
      *) touch "$st/$u.on" ;; esac ;;
esac
X
cat > $S/curl <<'X'
#!/bin/bash
case "$*" in *https://*) printf '{"ok":true,"commit":"2222222222222222222222222222222222fd9c13"}\n200\n' ;; *) p=$(grep -oE '127.0.0.1:[0-9]+' <<<"$*" | cut -d: -f2); [ -f /stubstate/dazl-prod@$p.pid ] && echo '{"commit":"22fd9c13"}' && exit 0
  [ -f /stubstate/slow ] && sleep "$(grep -oE 'max-time [0-9]+' <<<"$*" | cut -d' ' -f2)"; exit 7 ;; esac
X
printf '#!/bin/bash\necho "LISTEN 0 511 127.0.0.1:3105 *:*"\n' > $S/ss
printf '#!/bin/bash\nexit 1\n' > $S/sudo
printf '#!/bin/bash\nexit 0\n' > $S/systemd-run; cp $S/systemd-run $S/journalctl
cat > /usr/local/bin/node <<'X'
#!/bin/bash
if [ "$1" = /ops/health-smoke.mjs ] && [ "$2" = --judge ]; then
  input=$(cat)
  case "$input" in *'"ok":true'*# every command that changes something counts; the Nth one after the stop fails, is interrupted, or kills the script outright
for c in mv ln chown chgrp chmod sed install chattr find rm systemctl; do
  if [ $c = systemctl ]; then real=$S/systemctl.real; mv $S/systemctl $real; else real=$(command -v $c); fi
  cat > $S/$c <<X
#!/bin/bash
t=/stubstate/at; down=0; ls /stubstate/dazl-prod@*.pid >/dev/null 2>&1 || down=1
if [ -f \$t ] && [ \$down = 1 ]; then case "$c \$*" in "sed -n"*|"systemctl list"*|"systemctl is"*) ;; *)
  n=\$(( \$(cat \$t) - 1 )); if [ \$n -le 0 ]; then /bin/rm \$t; echo "$c \${*:0:60}" | cut -c1-90 > /stubstate/hit
    case \$(cat /stubstate/how) in fail) exit 1 ;; term) kill -TERM \$PPID; sleep 0.1 ;; kill) kill -KILL \$PPID; exit 1 ;; esac
  else echo \$n > \$t; fi ;; esac; fi
exec $real "\$@"
X
done
chmod +x $S/* /usr/local/bin/node; export PATH=$S:$PATH
setup() {
  local f r p; for f in $ST/*.pid; do [ -e "$f" ] && kill "$(cat $f)" 2>/dev/null || true; done; /bin/rm -rf $ST/*
  [ ! -f $LEDGER ] || /usr/bin/chattr -a $LEDGER
  /bin/rm -rf /srv/dazl-prod/* /srv/dazl-prod/.[!.]* /home/ubuntu/* /home/ubuntu/.cache /var/lib/dazl-* /etc/dazl-prod /usr/local/lib/dazl-prod /etc/systemd/system/dazl* /etc/systemd/journald.conf.d /etc/dazl-backup /var/backups/dazl
  mountpoint -q /srv/dazl-prod || /bin/rm -rf /srv/dazl-prod; userdel dazl-prod 2>/dev/null || true; groupdel dazl-prod 2>/dev/null || true
  mkdir -p /etc/caddy /etc/dazl-prod/ports /usr/local/lib/dazl-prod /etc/systemd/system /var/lib/dazl-ledger /run/lock /home/ubuntu/dazl-data/sub /home/ubuntu/.cache/ms-playwright
  printf 'dazl.ai, www.dazl.ai {\n\treverse_proxy localhost:3105\n}\n' > /etc/caddy/Caddyfile
  printf '[Service]\nUser=ubuntu\n' > /etc/systemd/system/dazl-prod@.service
  for f in run-release.sh deploy-prod.sh pull-release.sh; do echo "old $f" > /usr/local/lib/dazl-prod/$f; done
  cd /home/ubuntu; echo data > dazl-data/dazl-pr16.db; echo w > dazl-data/dazl-pr16.db-wal; echo x > dazl-data/sub/x
  printf 'DB_PATH=/home/ubuntu/dazl-data/dazl-pr16.db\nDAZL_TOMBSTONE_LEDGER=%s\n' $LEDGER > dazl-pr16-run.env; chmod 600 dazl-pr16-run.env
  mkdir -p /etc/dazl-backup /var/backups/dazl; printf 'BACKUP_DIR=/var/backups/dazl\nOFFHOST_AGE_RECIPIENTS=/etc/dazl-backup/recipients.txt\n' > /etc/dazl-backup/env
  echo age1rehearsal > /etc/dazl-backup/recipients.txt; echo b > /var/backups/dazl/dazl-old.db; chmod 750 /etc/dazl-backup; chmod 640 /etc/dazl-backup/*; chmod 700 /var/backups/dazl
  chown -R root:ubuntu /etc/dazl-backup; chown -R ubuntu:ubuntu /var/backups/dazl
  for p in 3104:ed8fd6b4 3105:22fd9c13; do r=dazl-${p#*:}-prod; mkdir -p $r/web/scripts/backup $r/ops/backup; echo app > $r/web/a
    echo backup > $r/ops/backup/run-backup.sh; echo check > $r/web/scripts/backup/backup-check.mts
    printf 'DB_PATH=/home/ubuntu/dazl-data/dazl-pr16.db\nINIT_CWD=/home/ubuntu/dazl-27916980-prod/web\nDAZL_LIVE_LINK=/home/ubuntu/dazl-current\n' > $r/.release.env
    echo "DAZL_RELEASE=/home/ubuntu/$r" > /etc/dazl-prod/ports/${p%:*}.conf; done
  echo DAZL_RELEASE=/home/ubuntu/dazl-f9d57e25-prod > /etc/dazl-prod/ports/3181.conf
  ln -s /home/ubuntu/dazl-22fd9c13-prod dazl-current; : > $LEDGER; chmod 600 $LEDGER; chown -R ubuntu:ubuntu /home/ubuntu /var/lib/dazl-ledger; chown -h root:root dazl-current
  /usr/bin/chattr +a $LEDGER; systemctl start dazl-prod@3104; systemctl start dazl-prod@3105; systemctl start dazl-backup.timer; systemctl start dazl-staging-prebuilt.timer; cd /; snap > $ST/before
}
# path, owner, link target and content of everything the migration touches, except the spare instance and the ledger's test lines
snap() {
  { find /home/ubuntu /etc/dazl-prod /usr/local/lib/dazl-prod /etc/systemd/system/dazl-prod@.service /var/lib/dazl-ledger /etc/dazl-backup /var/backups/dazl \( -type f -o -type d -o -type l \) -printf '%p %u:%g %l\n'
    ls -d /etc/systemd/system/dazl-backup*.service.d 2>/dev/null || true
    find /home/ubuntu /etc/dazl-prod /usr/local/lib/dazl-prod /etc/systemd/system/dazl-prod@.service -type f -exec md5sum '{}' +; stat -c 'ino %i' /home/ubuntu/dazl-data/dazl-pr16.db; lsattr $LEDGER | cut -d' ' -f1 | tr -cd a; } | sort
}
restored() { snap > $ST/after; diff $ST/before $ST/after >$ST/diff && [ -f $ST/dazl-prod@3105.pid ]; }
# the check timer is off before the run, so it must still be off after it
jobs_on() { [ -f $ST/dazl-backup.timer.on ] && [ -f $ST/dazl-staging-prebuilt.timer.on ] && [ ! -f $ST/dazl-backup-check.timer.on ]; }
bad=0; say() { if [ "$1" = 0 ]; then echo "ok   $2"; else echo "FAIL $2"; tail -15 /out; head $ST/diff 2>/dev/null || true; bad=1; fi; }
if [ $PART = paths ]; then
setup; r=0; { bash $M > /out 2>&1 && restored; } || r=1; say $r "dry run passes and changes nothing"
bash $M --rollback > /out 2>&1 && r=1 || r=0; restored || r=1; say $r "rollback before any apply refuses and changes nothing"
r=0; { bash $M --apply > /out 2>&1 && grep -q 'all checks passed' /out && [ "$(stat -c %U /srv/dazl-prod/dazl-data/dazl-pr16.db)" = dazl-prod ] && [ "$(lsattr $LEDGER | cut -d' ' -f1 | tr -cd a)" = a ] && jobs_on; } || r=1; say $r "apply: site up as dazl-prod, ledger append-only and writable, timers on"
r=0; rel=/srv/dazl-prod/dazl-22fd9c13-prod; for s in dazl-backup dazl-backup-check; do usr=$(systemctl show -p User --value $s.service)
  for f in $rel/ops/backup/run-backup.sh $rel/web/scripts/backup/backup-check.mts; do
    if runuser -u dazl-prod -- test -w $f && [ "$usr" != dazl-prod ]; then echo "$s runs $f as $usr, and dazl-prod can change it" >> /out; r=1; fi; done; done
say $r "no backup unit runs code the app can change as another user (both entry points)"
r=0; systemctl start dazl-backup.service && systemctl start dazl-backup-check.service || r=1; say $r "both backup jobs can read the database, write their directory and read the recipients as the user they run as"
bash $M --apply > /out 2>&1 && r=1 || r=0; [ -f $ST/dazl-prod@3105.pid ] || r=1; say $r "a second apply refuses, the site stays up"
r=0; { bash $M --rollback > /out 2>&1 && restored && jobs_on; } || r=1; say $r "rollback restores every path, owner and content"
r=0; { bash $M --rollback > /out 2>&1 && restored; } || r=1; say $r "a second rollback is harmless"
r=0; { bash $M --apply > /out 2>&1 && grep -q 'all checks passed' /out; } || r=1; say $r "apply again after a rollback"
setup; touch $ST/broken; t0=$(date +%s); bash $M --apply > /out 2>&1 && r=1 || r=0; fast=$(( $(date +%s) - t0 )); restored || r=1; jobs_on || r=1; say $r "the app never comes up on the new layout: put back by itself"
setup; touch $ST/broken $ST/slow; t0=$(date +%s); MIGRATE_WAIT_UP_S=6 bash $M --apply > /out 2>&1 && r=1 || r=0; slow=$(( $(date +%s) - t0 )); restored || r=1
[ $slow -le $(( fast + 6 + 3 )) ] || { echo "a hanging health check: $slow s against $fast s, with a 6 s wait" >> /out; r=1; }
say $r "a health check that hangs: the wait is a deadline, not a count of tries"
elif [ $PART = mount ]; then
setup; r=0; { bash $M > /out 2>&1; } && r=1; grep -q 'different filesystems' /out || r=1; restored || r=1; say $r "/srv/dazl-prod on its own mount: the dry run refuses"
r=0; { bash $M --apply > /out 2>&1; } && r=1; grep -q 'different filesystems' /out || r=1; grep -q 'putting the old layout back' /out && r=1; restored || r=1; jobs_on || r=1
say $r "/srv/dazl-prod on its own mount: apply refuses before the stop, nothing moved"
else
  how=$PART; n=0; while :; do n=$((n+1)); setup; echo ${how/gone/fail} > $ST/how; echo $n > $ST/at
    # gone: the reader of the output has left before the stop, as when the ssh connection drops, and then a step fails
    if [ $how = gone ]; then { bash $M --apply 2>&1; echo $? > $ST/rc; } | head -1 > /out || true; r=$(cat $ST/rc)
    else bash $M --apply > /out 2>&1 && r=0 || r=$?; fi
    [ -f $ST/hit ] || break
    hit=$(cat $ST/hit)
    if [ $how = kill ]; then bash $M --rollback > /out 2>&1 || true; fi
    if [ $r != 0 ] && restored && jobs_on; then :; else say 1 "$how at step $n ($hit)"; fi
    [ $n -lt 80 ] || { echo "FAIL runaway"; exit 1; }
  done; echo "     $how: tried at each of $((n-1)) steps after the stop"; [ $n -gt 20 ] || { echo "FAIL too few steps were reached"; bad=1; }
fi
[ $bad = 0 ] && echo "PART PASSED" || { echo "PART FAILED"; exit 1; }
\n200') echo '2222222222222222222222222222222222fd9c13 -' ;; *) echo '- -' ;; esac
  exit 0
fi
exit 0
X
# every command that changes something counts; the Nth one after the stop fails, is interrupted, or kills the script outright
for c in mv ln chown chgrp chmod sed install chattr find rm systemctl; do
  if [ $c = systemctl ]; then real=$S/systemctl.real; mv $S/systemctl $real; else real=$(command -v $c); fi
  cat > $S/$c <<X
#!/bin/bash
t=/stubstate/at; down=0; ls /stubstate/dazl-prod@*.pid >/dev/null 2>&1 || down=1
if [ -f \$t ] && [ \$down = 1 ]; then case "$c \$*" in "sed -n"*|"systemctl list"*|"systemctl is"*) ;; *)
  n=\$(( \$(cat \$t) - 1 )); if [ \$n -le 0 ]; then /bin/rm \$t; echo "$c \${*:0:60}" | cut -c1-90 > /stubstate/hit
    case \$(cat /stubstate/how) in fail) exit 1 ;; term) kill -TERM \$PPID; sleep 0.1 ;; kill) kill -KILL \$PPID; exit 1 ;; esac
  else echo \$n > \$t; fi ;; esac; fi
exec $real "\$@"
X
done
chmod +x $S/* /usr/local/bin/node; export PATH=$S:$PATH
setup() {
  local f r p; for f in $ST/*.pid; do [ -e "$f" ] && kill "$(cat $f)" 2>/dev/null || true; done; /bin/rm -rf $ST/*
  [ ! -f $LEDGER ] || /usr/bin/chattr -a $LEDGER
  /bin/rm -rf /srv/dazl-prod/* /srv/dazl-prod/.[!.]* /home/ubuntu/* /home/ubuntu/.cache /var/lib/dazl-* /etc/dazl-prod /usr/local/lib/dazl-prod /etc/systemd/system/dazl* /etc/systemd/journald.conf.d /etc/dazl-backup /var/backups/dazl
  mountpoint -q /srv/dazl-prod || /bin/rm -rf /srv/dazl-prod; userdel dazl-prod 2>/dev/null || true; groupdel dazl-prod 2>/dev/null || true
  mkdir -p /etc/caddy /etc/dazl-prod/ports /usr/local/lib/dazl-prod /etc/systemd/system /var/lib/dazl-ledger /run/lock /home/ubuntu/dazl-data/sub /home/ubuntu/.cache/ms-playwright
  printf 'dazl.ai, www.dazl.ai {\n\treverse_proxy localhost:3105\n}\n' > /etc/caddy/Caddyfile
  printf '[Service]\nUser=ubuntu\n' > /etc/systemd/system/dazl-prod@.service
  for f in run-release.sh deploy-prod.sh pull-release.sh; do echo "old $f" > /usr/local/lib/dazl-prod/$f; done
  cd /home/ubuntu; echo data > dazl-data/dazl-pr16.db; echo w > dazl-data/dazl-pr16.db-wal; echo x > dazl-data/sub/x
  printf 'DB_PATH=/home/ubuntu/dazl-data/dazl-pr16.db\nDAZL_TOMBSTONE_LEDGER=%s\n' $LEDGER > dazl-pr16-run.env; chmod 600 dazl-pr16-run.env
  mkdir -p /etc/dazl-backup /var/backups/dazl; printf 'BACKUP_DIR=/var/backups/dazl\nOFFHOST_AGE_RECIPIENTS=/etc/dazl-backup/recipients.txt\n' > /etc/dazl-backup/env
  echo age1rehearsal > /etc/dazl-backup/recipients.txt; echo b > /var/backups/dazl/dazl-old.db; chmod 750 /etc/dazl-backup; chmod 640 /etc/dazl-backup/*; chmod 700 /var/backups/dazl
  chown -R root:ubuntu /etc/dazl-backup; chown -R ubuntu:ubuntu /var/backups/dazl
  for p in 3104:ed8fd6b4 3105:22fd9c13; do r=dazl-${p#*:}-prod; mkdir -p $r/web/scripts/backup $r/ops/backup; echo app > $r/web/a
    echo backup > $r/ops/backup/run-backup.sh; echo check > $r/web/scripts/backup/backup-check.mts
    printf 'DB_PATH=/home/ubuntu/dazl-data/dazl-pr16.db\nINIT_CWD=/home/ubuntu/dazl-27916980-prod/web\nDAZL_LIVE_LINK=/home/ubuntu/dazl-current\n' > $r/.release.env
    echo "DAZL_RELEASE=/home/ubuntu/$r" > /etc/dazl-prod/ports/${p%:*}.conf; done
  echo DAZL_RELEASE=/home/ubuntu/dazl-f9d57e25-prod > /etc/dazl-prod/ports/3181.conf
  ln -s /home/ubuntu/dazl-22fd9c13-prod dazl-current; : > $LEDGER; chmod 600 $LEDGER; chown -R ubuntu:ubuntu /home/ubuntu /var/lib/dazl-ledger; chown -h root:root dazl-current
  /usr/bin/chattr +a $LEDGER; systemctl start dazl-prod@3104; systemctl start dazl-prod@3105; systemctl start dazl-backup.timer; systemctl start dazl-staging-prebuilt.timer; cd /; snap > $ST/before
}
# path, owner, link target and content of everything the migration touches, except the spare instance and the ledger's test lines
snap() {
  { find /home/ubuntu /etc/dazl-prod /usr/local/lib/dazl-prod /etc/systemd/system/dazl-prod@.service /var/lib/dazl-ledger /etc/dazl-backup /var/backups/dazl \( -type f -o -type d -o -type l \) -printf '%p %u:%g %l\n'
    ls -d /etc/systemd/system/dazl-backup*.service.d 2>/dev/null || true
    find /home/ubuntu /etc/dazl-prod /usr/local/lib/dazl-prod /etc/systemd/system/dazl-prod@.service -type f -exec md5sum '{}' +; stat -c 'ino %i' /home/ubuntu/dazl-data/dazl-pr16.db; lsattr $LEDGER | cut -d' ' -f1 | tr -cd a; } | sort
}
restored() { snap > $ST/after; diff $ST/before $ST/after >$ST/diff && [ -f $ST/dazl-prod@3105.pid ]; }
# the check timer is off before the run, so it must still be off after it
jobs_on() { [ -f $ST/dazl-backup.timer.on ] && [ -f $ST/dazl-staging-prebuilt.timer.on ] && [ ! -f $ST/dazl-backup-check.timer.on ]; }
bad=0; say() { if [ "$1" = 0 ]; then echo "ok   $2"; else echo "FAIL $2"; tail -15 /out; head $ST/diff 2>/dev/null || true; bad=1; fi; }
if [ $PART = paths ]; then
setup; r=0; { bash $M > /out 2>&1 && restored; } || r=1; say $r "dry run passes and changes nothing"
bash $M --rollback > /out 2>&1 && r=1 || r=0; restored || r=1; say $r "rollback before any apply refuses and changes nothing"
r=0; { bash $M --apply > /out 2>&1 && grep -q 'all checks passed' /out && [ "$(stat -c %U /srv/dazl-prod/dazl-data/dazl-pr16.db)" = dazl-prod ] && [ "$(lsattr $LEDGER | cut -d' ' -f1 | tr -cd a)" = a ] && jobs_on; } || r=1; say $r "apply: site up as dazl-prod, ledger append-only and writable, timers on"
r=0; rel=/srv/dazl-prod/dazl-22fd9c13-prod; for s in dazl-backup dazl-backup-check; do usr=$(systemctl show -p User --value $s.service)
  for f in $rel/ops/backup/run-backup.sh $rel/web/scripts/backup/backup-check.mts; do
    if runuser -u dazl-prod -- test -w $f && [ "$usr" != dazl-prod ]; then echo "$s runs $f as $usr, and dazl-prod can change it" >> /out; r=1; fi; done; done
say $r "no backup unit runs code the app can change as another user (both entry points)"
r=0; systemctl start dazl-backup.service && systemctl start dazl-backup-check.service || r=1; say $r "both backup jobs can read the database, write their directory and read the recipients as the user they run as"
bash $M --apply > /out 2>&1 && r=1 || r=0; [ -f $ST/dazl-prod@3105.pid ] || r=1; say $r "a second apply refuses, the site stays up"
r=0; { bash $M --rollback > /out 2>&1 && restored && jobs_on; } || r=1; say $r "rollback restores every path, owner and content"
r=0; { bash $M --rollback > /out 2>&1 && restored; } || r=1; say $r "a second rollback is harmless"
r=0; { bash $M --apply > /out 2>&1 && grep -q 'all checks passed' /out; } || r=1; say $r "apply again after a rollback"
setup; touch $ST/broken; t0=$(date +%s); bash $M --apply > /out 2>&1 && r=1 || r=0; fast=$(( $(date +%s) - t0 )); restored || r=1; jobs_on || r=1; say $r "the app never comes up on the new layout: put back by itself"
setup; touch $ST/broken $ST/slow; t0=$(date +%s); MIGRATE_WAIT_UP_S=6 bash $M --apply > /out 2>&1 && r=1 || r=0; slow=$(( $(date +%s) - t0 )); restored || r=1
[ $slow -le $(( fast + 6 + 3 )) ] || { echo "a hanging health check: $slow s against $fast s, with a 6 s wait" >> /out; r=1; }
say $r "a health check that hangs: the wait is a deadline, not a count of tries"
elif [ $PART = mount ]; then
setup; r=0; { bash $M > /out 2>&1; } && r=1; grep -q 'different filesystems' /out || r=1; restored || r=1; say $r "/srv/dazl-prod on its own mount: the dry run refuses"
r=0; { bash $M --apply > /out 2>&1; } && r=1; grep -q 'different filesystems' /out || r=1; grep -q 'putting the old layout back' /out && r=1; restored || r=1; jobs_on || r=1
say $r "/srv/dazl-prod on its own mount: apply refuses before the stop, nothing moved"
else
  how=$PART; n=0; while :; do n=$((n+1)); setup; echo ${how/gone/fail} > $ST/how; echo $n > $ST/at
    # gone: the reader of the output has left before the stop, as when the ssh connection drops, and then a step fails
    if [ $how = gone ]; then { bash $M --apply 2>&1; echo $? > $ST/rc; } | head -1 > /out || true; r=$(cat $ST/rc)
    else bash $M --apply > /out 2>&1 && r=0 || r=$?; fi
    [ -f $ST/hit ] || break
    hit=$(cat $ST/hit)
    if [ $how = kill ]; then bash $M --rollback > /out 2>&1 || true; fi
    if [ $r != 0 ] && restored && jobs_on; then :; else say 1 "$how at step $n ($hit)"; fi
    [ $n -lt 80 ] || { echo "FAIL runaway"; exit 1; }
  done; echo "     $how: tried at each of $((n-1)) steps after the stop"; [ $n -gt 20 ] || { echo "FAIL too few steps were reached"; bad=1; }
fi
[ $bad = 0 ] && echo "PART PASSED" || { echo "PART FAILED"; exit 1; }
