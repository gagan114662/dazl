#!/usr/bin/env bash
# The one production deploy script installed by hand (as /usr/local/lib/dazl-prod/deploy-prod.sh, so the deploy key's
# command stays the same). Everything else a release needs travels with the release: this fetches main, refuses a commit
# that is not on it, unpacks that commit's ops/ into a root-only folder and runs the scripts from there.
#
#   deploy-prod.sh <40-hex sha>              release <sha> to dazl.ai with that commit's ops/prod/deploy-prod.sh
#   deploy-prod.sh --staging <40-hex sha>    release <sha> to staging with that commit's ops/staging scripts, and hold
#                                            staging on it while its checks run
#   deploy-prod.sh --prepare <40-hex sha>    unpack <sha>'s scripts without releasing (first install)
#   deploy-prod.sh --rollback | --status | --stop-port P
#                                            run with the scripts of the last release; no network needed
#   --bridge-check=fatal|warn|off            passed on to deploy-prod.sh
#
# The commit id is the content check: git refuses an object whose bytes do not hash to its name. The ancestry check
# matters as much, because a public host also serves commits from forks by their id.
set -euo pipefail
umask 022
REPO_URL=${DAZL_REPO_URL:-https://github.com/gagan114662/dazl.git}
STORE=${DAZL_RELEASE_STORE:-/usr/local/lib/dazl-release}     # <sha>/ops, root-owned; current -> the last release
MIRROR=${DAZL_RELEASE_MIRROR:-/var/lib/dazl-release/repo.git}
LOCK=${DAZL_RELEASE_LOCK:-/run/lock/dazl-release.lock}
PORTCONF=${PROD_PORTCONF_DIR:-/etc/dazl-prod/ports}
STAGING_UNIT=${DAZL_STAGING_UNIT:-dazl-staging-prebuilt.service}
STAGING_PSTATE=${DAZL_STAGING_PSTATE:-/var/lib/dazl-staging-prebuilt}
# Long enough for the checks on both sites: they compare staging with dazl.ai, so staging must not move under them.
HOLD_S=${DAZL_STAGING_HOLD_S:-3600}
KEEP=5

log() { echo "release: $*"; }
die() { log "FAIL: $*" >&2; exit 1; }
is_sha() { [[ ${1:-} =~ ^[0-9a-f]{40}$ ]]; }

# The deploy key's forced command hands everything after the script's path over as ONE argument.
if [ $# -eq 1 ] && [[ $1 == *[[:space:]]* ]] && [[ $1 != *$'\n'* ]]; then
  read -r -a WORDS <<<"$1"; split=0; [ ${#WORDS[@]} -ge 2 ] && split=1
  for w in ${WORDS[@]+"${WORDS[@]}"}; do [[ $w =~ ^([0-9a-f]{40}|--bridge-check=(fatal|warn|off)|--staging)$ ]] || split=0; done
  [ "$split" = 1 ] && set -- "${WORDS[@]}"
fi
FLAGS=(); ARGS=(); mode=prod
for a in "$@"; do
  case "$a" in
    --bridge-check=*) FLAGS+=("$a") ;;
    --staging) mode=staging ;;
    --prepare) mode=prepare ;;
    *) ARGS+=("$a") ;;
  esac
done
set -- ${ARGS[@]+"${ARGS[@]}"}

current_bundle() { local t; t=$(readlink -- "$STORE/current" 2>/dev/null) || return 1; is_sha "${t##*/}" && [ -d "$STORE/${t##*/}/ops" ] && echo "$STORE/${t##*/}"; }

case "${1:-}" in
  --rollback|--status|--stop-port)
    [ "$mode" = prod ] || die "$1 takes no --staging or --prepare"
    b=$(current_bundle) || die "no release has been unpacked here yet; run --prepare <sha> first"
    exec bash "$b/ops/prod/deploy-prod.sh" "$@" ${FLAGS[@]+"${FLAGS[@]}"} ;;
esac
[ $# -eq 1 ] && is_sha "$1" || die "usage: deploy-prod.sh [--staging|--prepare] <40-hex sha> | --rollback | --status | --stop-port <port>"
SHA=$1

mkdir -p "$STORE" "$(dirname -- "$MIRROR")"
exec 7>"$LOCK"; flock -n 7 || die "another release is running (lock $LOCK); nothing done"

[ -d "$MIRROR" ] || git init -q --bare "$MIRROR"
git -C "$MIRROR" fetch -q --no-tags "$REPO_URL" '+refs/heads/main:refs/heads/main' || die "could not fetch main from $REPO_URL; nothing done"
git -C "$MIRROR" merge-base --is-ancestor "$SHA" refs/heads/main 2>/dev/null || die "$SHA is not a commit on main; nothing from it was run"

# Unpacked afresh every time and swapped in only when it differs, so a half-written or edited copy is never run.
tmp=$(mktemp -d "$STORE/.tmp-XXXXXX"); trap 'rm -rf -- "$tmp"' EXIT
git -C "$MIRROR" archive --format=tar "$SHA" -- ops | tar -x -C "$tmp" --no-same-owner || die "could not unpack $SHA; nothing done"
chmod -R u=rwX,go=rX "$tmp"
if [ -d "$STORE/$SHA" ] && diff -r -q --no-dereference "$tmp" "$STORE/$SHA" >/dev/null 2>&1; then rm -rf -- "$tmp"
else
  rm -rf -- "$STORE/.old"; [ ! -e "$STORE/$SHA" ] || mv -T -- "$STORE/$SHA" "$STORE/.old"
  mv -T -- "$tmp" "$STORE/$SHA"; rm -rf -- "$STORE/.old"
fi
log "$SHA is on main; its scripts are in $STORE/$SHA"

point_current() { ln -sfn -- "$1" "$STORE/current.next" && mv -Tf -- "$STORE/current.next" "$STORE/current"; }
# A commit from before releases carried their scripts is still releasable, with the last release's scripts.
BUNDLE=$STORE/$SHA
if [ ! -f "$BUNDLE/ops/release/installer.sh" ]; then
  BUNDLE=$(current_bundle) || die "$SHA is older than release-carried scripts and no newer release is unpacked here; nothing done"
  log "$SHA is older than release-carried scripts: using the scripts of ${BUNDLE##*/}"
fi

# Drops unpacked scripts nothing points at, keeping the newest few. A running release keeps the folder its runner is in.
prune() {
  local d n=0
  for d in $(ls -1dt "$STORE"/*/ 2>/dev/null); do
    d=${d%/}; is_sha "${d##*/}" || continue
    n=$((n + 1)); [ "$n" -gt "$KEEP" ] || continue
    [ "$d" = "$BUNDLE" ] || [ "$d" = "$(current_bundle || true)" ] && continue
    grep -qsF "/${d##*/}/" "$PORTCONF"/*.conf && continue
    rm -rf -- "$d"
  done
}

case "$mode" in
  prepare) point_current "$BUNDLE"; log "prepared; nothing released" ;;
  staging)
    # Staging never runs the production scripts, so at least refuse ones that do not parse before anything moves.
    for f in "$BUNDLE"/ops/prod/*.sh; do bash -n "$f" || die "$f does not parse; nothing released"; done
    # The staging timer's unit holds this box's staging settings (where production's env file is, the disk floor).
    read -r -a ENVS <<<"$(systemctl show -p Environment --value "$STAGING_UNIT" 2>/dev/null || true)"
    for e in ${ENVS[@]+"${ENVS[@]}"}; do [[ $e =~ ^[A-Z_][A-Z0-9_]*= ]] || die "cannot read the settings of $STAGING_UNIT; nothing released"; done
    [ ! -L "$STAGING_PSTATE" ] || die "$STAGING_PSTATE is a symlink; nothing released"
    install -d -m 700 "$STAGING_PSTATE"
    echo $(( $(date +%s) + HOLD_S )) > "$STAGING_PSTATE/hold"
    env ${ENVS[@]+"${ENVS[@]}"} STAGING_SHA="$SHA" STAGING_DEPLOY_SH="$BUNDLE/ops/staging/deploy.sh" \
      bash "$BUNDLE/ops/staging/pull-prebuilt.sh" 7>&- || die "staging did not take $SHA; dazl.ai is untouched"
    log "staging serves $SHA" ;;
  prod)
    st=0; bash "$BUNDLE/ops/prod/deploy-prod.sh" "$SHA" ${FLAGS[@]+"${FLAGS[@]}"} 7>&- || st=$?
    [ "$st" = 0 ] || exit "$st"
    point_current "$BUNDLE"; prune ;;
esac
