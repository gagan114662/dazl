#!/usr/bin/env bash
# Rehearses who runs the live release's backup code (review of #2409, #1083): the real ops/backup/prod-run.sh and
# release-user.sh, as root in a throwaway container with no network, so ownership can really change. Synthetic releases
# only; their run-backup.sh and backup-check.mts are stand-ins that record who ran them.
#   bash ops/backup/rehearse-release-owner.sh
set -euo pipefail
if [ "${1:-}" != --inside ]; then
  root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
  docker run --rm --init --network none -e DAZL_REHEARSAL=1 -v "$root/ops:/ops:ro" --entrypoint bash \
    pgvector/pgvector:0.8.1-pg16 /ops/backup/rehearse-release-owner.sh --inside
  exit $?
fi
[ "${DAZL_REHEARSAL:-}" = 1 ] && [ -f /.dockerenv ] || { echo "only inside the rehearsal container" >&2; exit 2; }
useradd -m -u 1000 ubuntu; useradd --system --user-group dazl-prod; useradd --system --user-group intruder
usermod -aG sudo ubuntu; usermod -aG dazl-prod ubuntu   # as on the box: ubuntu has root already, and #1083 adds it to dazl-prod
LIB=/usr/local/lib/dazl-backup; mkdir -p $LIB /etc/caddy /etc/dazl-prod/ports /srv/dazl-prod /var/backups/dazl
install -m 755 /ops/backup/prod-run.sh /ops/backup/live-release.sh /ops/backup/release-user.sh /ops/backup/code-trust.sh $LIB/
# stand-ins, root's like the real ones: node (the image has none) and getfacl (no ACL tools in the image: it reports an
# ACL when /tmp/acl exists and fails when /tmp/aclfail does; the real getfacl is not exercised here)
printf '#!/bin/sh\nexit 0\n' > /usr/local/bin/node
printf '#!/bin/sh\n[ -f /tmp/aclfail ] && exit 1\n[ -f /tmp/acl ] && echo "# file: x"\nexit 0\n' > /usr/local/bin/getfacl
chmod 755 /usr/local/bin/node /usr/local/bin/getfacl
# python3 for live-release.sh: a stand-in that reads the port from the one Caddyfile this rehearsal writes
printf '#!/bin/sh\nsed -n "s/.*reverse_proxy localhost:\\([0-9]*\\).*/\\1/p" "$2" | head -1\n' > /usr/local/bin/python3; chmod 755 /usr/local/bin/python3
printf 'dazl.ai, www.dazl.ai {\n\treverse_proxy localhost:3105\n}\n' > /etc/caddy/Caddyfile
release() {  # $1 dir, $2 owner: a release whose two entry points record who ran them
  mkdir -p "$1/ops/backup" "$1/web/scripts/backup"; : > "$1/web/scripts/backup/create-backup.ts"
  printf '#!/bin/bash\n. "$(dirname "$0")/offhost-copy.sh"\n' > "$1/ops/backup/run-backup.sh"
  printf 'id -un > /tmp/ran-backup\n' > "$1/ops/backup/offhost-copy.sh"
  mkdir -p "$1/web/lib"; : > "$1/web/lib/db.ts"
  chown -R "$2:$2" "$1"
}
live() { echo "DAZL_RELEASE=$1" > /etc/dazl-prod/ports/3105.conf; }
job() {  # $1 user, $2 backup|check: as the unit runs it
  rm -f /tmp/ran-backup /var/backups/dazl/.backup-run-failed
  chown "$1" /var/backups/dazl
  runuser -u "$1" -- env -i PATH=/usr/local/bin:/usr/bin:/bin BACKUP_DIR=/var/backups/dazl ${NODE_PATH:+NODE_PATH=$NODE_PATH} bash $LIB/prod-run.sh "$2" >/tmp/out 2>&1
}
bad=0; say() { if [ "$1" = 0 ]; then echo "ok   $2"; else echo "FAIL $2"; sed 's/^/     /' /tmp/out; bad=1; fi; }
ran() { [ -f /tmp/ran-backup ] && [ "$(cat /tmp/ran-backup)" = "$1" ]; }
marker() { [ "$(cat /var/backups/dazl/.backup-run-failed 2>/dev/null)" = "$1" ]; }

A=/srv/dazl-prod/dazl-0123abcd-prod; release $A dazl-prod; live $A
r=0; job dazl-prod backup && ran dazl-prod || r=1; say $r "the release's owner runs its backup"
r=0; job ubuntu backup && r=1; ran ubuntu && r=1; marker owner || r=1; say $r "ubuntu never runs a release dazl-prod owns: refused, recorded for backup-check"
r=0; job ubuntu check && r=1; grep -q "is not run as ubuntu" /tmp/out || r=1; say $r "nor its check (refused by the owner rule, not by a missing node)"
# installed for dazl-prod, then the release changes hands (a deploy or a rollback to an older ubuntu release)
chown -R ubuntu:ubuntu $A
r=0; job dazl-prod backup && r=1; ran dazl-prod && r=1; marker owner || r=1; say $r "ownership changed after install: the unit's user no longer owns it, nothing runs"
B=/home/ubuntu/dazl-4567cdef-prod; release $B ubuntu; live $B; chown -R dazl-prod:dazl-prod $A
r=0; job ubuntu backup && ran ubuntu || r=1; say $r "before the move: ubuntu owns the live release and runs it, as today"
# a link to a release owned by someone else is judged by the release, not the link
ln -s $A /srv/dazl-prod/dazl-89abcdef-prod; live /srv/dazl-prod/dazl-89abcdef-prod
r=0; job ubuntu backup && r=1; ran ubuntu && r=1; say $r "a link to dazl-prod's release does not pass as ubuntu's"
rm /srv/dazl-prod/dazl-89abcdef-prod

# who can WRITE the code, not only who owns the directory (a half-done move, a stray file, a shared group, an ancestor)
fresh() { rm -rf /srv/dazl-prod/* /home/ubuntu/dazl-*; chown dazl-prod:dazl-prod /srv/dazl-prod; chmod 2770 /srv/dazl-prod; }
fresh; release $A dazl-prod; live $A; chmod -R g+rwX $A; chgrp -R dazl-prod $A
r=0; job dazl-prod backup && ran dazl-prod || r=1; say $r "CONTROL after the move: dazl-prod's group-writable tree, shared with ubuntu (sudo), runs"
chown intruder $A/ops/backup/run-backup.sh
r=0; job dazl-prod backup && r=1; ran dazl-prod && r=1; grep -q "intruder owns /srv/dazl-prod/dazl-0123abcd-prod/ops/backup/" /tmp/out || r=1; say $r "one entry point owned by another account: refused"
chown dazl-prod $A/ops/backup/run-backup.sh; chown intruder $A/web/scripts/backup
r=0; job dazl-prod backup && r=1; say $r "a directory inside owned by another account: refused"
chown -R dazl-prod $A
fresh; release $B ubuntu; live $B; chown dazl-prod $B/ops/backup/run-backup.sh
r=0; job ubuntu backup && r=1; ran ubuntu && r=1; grep -q "dazl-prod owns /home/ubuntu/dazl-4567cdef-prod/ops/backup/run-backup.sh" /tmp/out || r=1; say $r "half-done move: ubuntu's release with a dazl-prod file is never run as ubuntu"
chown ubuntu $B/ops/backup/run-backup.sh; chgrp dazl-prod $B/ops/backup/run-backup.sh; chmod g+w $B/ops/backup/run-backup.sh
r=0; job ubuntu backup && r=1; grep -q "group dazl-prod can write" /tmp/out || r=1; say $r "ubuntu's release, group-writable by dazl-prod (the app): refused"
chgrp ubuntu $B/ops/backup/run-backup.sh; chmod g-w $B/ops/backup/run-backup.sh
r=0; job ubuntu backup && ran ubuntu || r=1; say $r "CONTROL: the same release put right runs as ubuntu"
chmod o+w $B/web/scripts/backup/create-backup.ts
r=0; job ubuntu backup && r=1; grep -q "anyone can write" /tmp/out || r=1; say $r "a world-writable file in it: refused"
chmod o-w $B/web/scripts/backup/create-backup.ts; chown intruder /home/ubuntu
r=0; job ubuntu backup && r=1; grep -q "intruder owns /home/ubuntu" /tmp/out || r=1; say $r "a directory above the release owned by another account: refused"
chown ubuntu /home/ubuntu; chmod o+w /home/ubuntu
r=0; job ubuntu backup && r=1; grep -q "anyone can write /home/ubuntu" /tmp/out || r=1; say $r "a directory above it writable by anyone: refused"
chmod o-w /home/ubuntu
# a link: judged by where it leads, as release-user.sh does (stat -L), ancestors included
mkdir -p /srv/links; ln -s $B /srv/links/dazl-89abcdef-prod; live /srv/links/dazl-89abcdef-prod
r=0; job ubuntu backup && ran ubuntu || r=1; say $r "CONTROL: a link to ubuntu's release runs as ubuntu (the target decides)"
r=0; (source $LIB/release-user.sh; release_user "" > /tmp/who 2>/tmp/out) && [ "$(cat /tmp/who)" = ubuntu ] || r=1; say $r "release-user.sh decides the same owner for the link"
chown intruder /srv/links
r=0; job ubuntu backup && ran ubuntu || r=1; say $r "the link's own directory does not matter once resolved (the target is what runs)"
rm -rf /srv/links; live $B
# code the entry point does not name itself: what it runs, what that imports, and where Node or PATH would find more
fresh; release $A dazl-prod; live $A
r=0; job dazl-prod backup && ran dazl-prod || r=1; say $r "CONTROL: run-backup.sh runs offhost-copy.sh (an indirect file) as dazl-prod"
chown intruder $A/ops/backup/offhost-copy.sh
r=0; job dazl-prod backup && r=1; ran dazl-prod && r=1; grep -q "intruder owns /srv/dazl-prod/dazl-0123abcd-prod/ops/backup/" /tmp/out || r=1; say $r "the indirectly run offhost-copy.sh owned by another account: nothing runs"
chown dazl-prod $A/ops/backup/offhost-copy.sh; chown intruder $A/web/lib/db.ts
r=0; job dazl-prod backup && r=1; say $r "a module the scripts import (web/lib) owned by another account: refused"
chown dazl-prod $A/web/lib/db.ts; mkdir /srv/dazl-prod/node_modules; chown intruder /srv/dazl-prod/node_modules
r=0; job dazl-prod backup && r=1; grep -q "intruder owns /srv/dazl-prod/node_modules" /tmp/out || r=1; say $r "a node_modules folder above the release, where Node also looks, owned by another account: refused"
chown dazl-prod /srv/dazl-prod/node_modules
r=0; job dazl-prod backup && ran dazl-prod || r=1; say $r "CONTROL: the same folder, dazl-prod's: runs"
rm -rf /srv/dazl-prod/node_modules; mkdir -p /opt/mods; chown intruder /opt/mods
r=0; NODE_PATH=/opt/mods job dazl-prod backup && r=1; grep -q "/opt/mods" /tmp/out || r=1; say $r "NODE_PATH naming a folder another account owns: refused"
chown root /opt/mods
r=0; NODE_PATH=/opt/mods job dazl-prod backup && ran dazl-prod || r=1; say $r "CONTROL: NODE_PATH folder root's: runs"
printf '#!/bin/sh\nexit 0\n' > /usr/local/bin/age; chmod 755 /usr/local/bin/age; chown intruder /usr/local/bin/age
r=0; job dazl-prod backup && r=1; grep -q "intruder owns /usr/local/bin/age" /tmp/out || r=1; say $r "a program it runs from PATH (age) owned by another account: refused"
chown root /usr/local/bin/age
r=0; job dazl-prod backup && ran dazl-prod || r=1; say $r "CONTROL: the same program root's: runs"
rm -f /usr/local/bin/age
fresh; release $B ubuntu; live $B
# what cannot be inspected fails closed: ACLs unknown, an unreadable directory, owners and groups with no name
touch /tmp/acl; r=0; job ubuntu backup && r=1; grep -q "extended ACLs" /tmp/out || r=1; say $r "an extended ACL (getfacl stand-in reports one): refused"
rm -f /tmp/acl; touch /tmp/aclfail; r=0; job ubuntu backup && r=1; grep -q "getfacl failed" /tmp/out || r=1; say $r "getfacl fails: ACLs unknown, refused"
rm -f /tmp/aclfail; mv /usr/local/bin/getfacl /root/getfacl
r=0; job ubuntu backup && r=1; grep -q "getfacl is missing" /tmp/out || r=1; say $r "no getfacl at all: ACLs unknown, refused"
mv /root/getfacl /usr/local/bin/getfacl
r=0; job ubuntu backup && ran ubuntu || r=1; say $r "CONTROL: getfacl present and reporting none: runs"
install -d -m 700 -o root $B/web/private
r=0; job ubuntu backup && r=1; ran ubuntu && r=1; grep -q "cannot inspect" /tmp/out || r=1; say $r "a directory in the release the job cannot read (find fails): refused"
rmdir $B/web/private; chown 4243 $B/web/lib/db.ts
r=0; job ubuntu backup && r=1; grep -q "4243 owns" /tmp/out || r=1; say $r "a file owned by a uid no account has: refused"
chown ubuntu $B/web/lib/db.ts; chgrp 4242 $B/web/lib/db.ts; chmod g+w $B/web/lib/db.ts
r=0; job ubuntu backup && r=1; grep -q "group 4242 can write" /tmp/out || r=1; say $r "group-writable by a gid no group has: refused"
chgrp ubuntu $B/web/lib/db.ts; chmod g-w $B/web/lib/db.ts
# links leading out of the release: the target, its tree and every directory above it
mkdir -p /opt/ext/pkg $B/web/node_modules; echo 'module.exports=1' > /opt/ext/pkg/index.js; chown -R ubuntu /opt/ext; ln -s /opt/ext/pkg $B/web/node_modules/pkg
chown intruder /opt/ext
r=0; job ubuntu backup && r=1; grep -q "intruder owns /opt/ext" /tmp/out || r=1; say $r "a link out of the release to a package whose parent directory another account owns: refused"
chown root /opt/ext
r=0; job ubuntu backup && ran ubuntu || r=1; say $r "CONTROL: the same link, every directory above it root's or ubuntu's: runs"
chown intruder /opt/ext/pkg/index.js
r=0; job ubuntu backup && r=1; grep -q "intruder owns /opt/ext/pkg/index.js" /tmp/out || r=1; say $r "a file inside the link's target owned by another account: refused"
chown ubuntu /opt/ext/pkg/index.js; ln -s /nonexistent $B/web/node_modules/gone
r=0; job ubuntu backup && r=1; grep -q "leads nowhere" /tmp/out || r=1; say $r "a link that leads nowhere: refused"
rm $B/web/node_modules/gone
# sticky world-writable: anyone may still CREATE a name the code would load, so it is never accepted
mkdir -p /tmp/mods; chmod 755 /tmp/mods
r=0; NODE_PATH=/tmp/mods job ubuntu backup && r=1; grep -q "anyone can write /tmp" /tmp/out || r=1; say $r "NODE_PATH under sticky world-writable /tmp: refused"
install -d -m 1777 -o ubuntu $B/web/cache
r=0; job ubuntu backup && r=1; grep -q "anyone can write $B/web/cache" /tmp/out || r=1; say $r "a sticky world-writable directory inside the release: refused"
rmdir $B/web/cache
r=0; job ubuntu backup && ran ubuntu || r=1; say $r "CONTROL: all put back: runs"

# the installers' choice of user, with the live record missing or wrong
ru() { (source $LIB/release-user.sh; LIVE_CADDYFILE=/nonexistent release_user "$1" >/tmp/who 2>/tmp/out); }
rm -rf /srv/dazl-prod/* /home/ubuntu/dazl-*
r=0; c=0; ru "" || c=$?; [ $c = 3 ] || r=1; say $r "no release anywhere: a genuine first install, the default stands"
release $A dazl-prod
r=0; { ru "" && [ "$(cat /tmp/who)" = dazl-prod ]; } || r=1; say $r "no live record, every release dazl-prod's: dazl-prod, never the default"
r=0; c=0; ru ubuntu || c=$?; [ $c = 1 ] || r=1; say $r "no live record: --user ubuntu refused for dazl-prod's releases"
release $B ubuntu
r=0; c=0; ru "" || c=$?; [ $c = 1 ] || r=1; say $r "no live record, releases of two owners: refused"
[ $bad = 0 ] && echo "REHEARSAL PASSED" || { echo "REHEARSAL FAILED"; exit 1; }
