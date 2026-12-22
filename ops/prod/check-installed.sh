#!/usr/bin/env bash
# Compares the hand-installed deploy files (the installer and run-release.sh) on the box with the copies in this repository, by sha256.
# Checks the entire deploy directory, including hidden entries. The systemd directory is shared.
# Read-only: it changes nothing and installs nothing. Exit 0 = every file matches and the direct entry points are
# accessible; exit 1 names a discrepancy; exit 2 = bad usage. Run it on the box (or give it a directory to check):
#
#   ops/prod/check-installed.sh                 # compares /usr/local/lib/dazl-prod/* with this checkout
#   ops/prod/check-installed.sh /some/dir       # compares /some/dir/* instead
#
# With no argument, run as root or the service user. It also compares /etc/systemd/system/dazl-prod@.service (#1083).
# When run as root it tests the runner's access as the user from the reviewed unit. A non-root directory check uses
# the caller's access and is suitable for checking local copies.
# PROD_UNIT_DIR=<dir> looks for the unit in that directory instead (and makes a run with a directory argument check it too).
#
# Why: the box's deploy script is run as root by the ops door. If the installed copy is not exactly a reviewed file
# from this repository, nobody has reviewed what runs (NEVER-AGAIN #2, #1140).
set -euo pipefail
REPO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
INSTALLED=${1:-/usr/local/lib/dazl-prod}
# The only files installed by hand; every other deploy script travels with the release it deploys.
# deploy-prod.sh is the installer, installed under that name so the deploy key's command stays the same.
FILES=(deploy-prod.sh run-release.sh)
source_of() { [ "$1" = deploy-prod.sh ] && echo "$REPO_DIR/../release/installer.sh" || echo "$REPO_DIR/$1"; }
UNIT=dazl-prod@.service
UNIT_DIR=${PROD_UNIT_DIR:-}; [ $# -ge 1 ] || UNIT_DIR=${UNIT_DIR:-/etc/systemd/system}
[ $# -le 1 ] || { echo "usage: check-installed.sh [installed-dir]" >&2; exit 2; }
[ -d "$INSTALLED" ] || { echo "check-installed: $INSTALLED is not a directory" >&2; exit 1; }
APP_USER=$(sed -n 's/^User=//p' "$REPO_DIR/$UNIT")
CALLER_UID=$(id -u)
if [[ $# == 0 && $CALLER_UID != 0 && $(id -un) != "$APP_USER" ]]; then
  echo "check-installed: run as root or $APP_USER to verify service access" >&2; exit 1
fi
bad=0
compare() {  # $1 = file name, $2 = the directory it is installed in
  local f=$1 dir=$2 want have
  want=$(sha256sum -- "$(source_of "$f")" | cut -c1-64)
  if [ ! -f "$dir/$f" ] || [ -L "$dir/$f" ]; then
    echo "$f: MISSING in $dir (repo $want)"; bad=1; return 0
  fi
  if [[ ( $f == deploy-prod.sh || $f == run-release.sh ) && ! -x "$dir/$f" ]]; then
    echo "$f: NOT EXECUTABLE in $dir"; bad=1; return 0
  fi
  if [[ $f == run-release.sh ]]; then
    if [[ $CALLER_UID == 0 ]]; then
      runuser -u "$APP_USER" -- test -r "$dir/$f" -a -x "$dir/$f" || {
        echo "$f: NOT ACCESSIBLE to $APP_USER in $dir"; bad=1; return 0
      }
    elif [[ ! -r "$dir/$f" ]]; then
      echo "$f: NOT READABLE in $dir"; bad=1; return 0
    fi
  fi
  have=$(sha256sum -- "$dir/$f" | cut -c1-64)
  if [ "$have" = "$want" ]; then echo "$f: installed = repo ($want)"
  else echo "$f: DIFFERS: installed $have, repo $want"; bad=1; fi
}
# A checksum of the known scripts cannot account for additional programs.
# Examine names only. Never execute, hash or follow an unexpected entry.
if [[ -L "$INSTALLED" || ! -r "$INSTALLED" || ! -x "$INSTALLED" ]]; then
  echo "check-installed: cannot inspect the deploy directory safely" >&2
  exit 1
fi
unset GLOBIGNORE
shopt -s dotglob nullglob
for path in "$INSTALLED"/*; do
  name=${path##*/}
  for expected in "${FILES[@]}"; do
    [[ "$name" == "$expected" ]] && continue 2
  done
  printf 'UNEXPECTED in deploy directory: %q\n' "$name"
  bad=1
done
for f in "${FILES[@]}"; do compare "$f" "$INSTALLED"; done
[ -z "$UNIT_DIR" ] || compare "$UNIT" "$UNIT_DIR"
[ $bad = 0 ] || { echo "check-installed: the installed deploy scripts are NOT the reviewed ones in ops/prod/"; exit 1; }
echo "check-installed: every installed deploy script${UNIT_DIR:+ and the unit template} is the reviewed repo copy"
