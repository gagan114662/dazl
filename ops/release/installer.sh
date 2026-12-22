#!/usr/bin/env bash
# The one production deploy script installed by hand (as /usr/local/lib/dazl-prod/deploy-prod.sh, so the deploy key's
# command stays the same). This fetches main and refuses an app commit that is not on it. A historical app can use the
# current verified script bundle; certifying those scripts never substitutes for certifying the app build.
#
#   deploy-prod.sh --staging <40-hex sha>    release <sha> to staging with its verified script bundle, and hold
#                                            staging on it while its checks run
#   deploy-prod.sh --unhold <40-hex sha>     the staging checks failed: give staging back to its timer
#   deploy-prod.sh --staged <40-hex sha>     record that the checks on staging passed (the caller runs them after --staging)
#   deploy-prod.sh <40-hex sha>              release <sha> to dazl.ai with that commit's ops/prod/deploy-prod.sh; refused
#                                            unless the same app commit and script bundle passed on staging
#   deploy-prod.sh --prepare <40-hex sha>    unpack <sha>'s scripts without releasing (first install)
#   deploy-prod.sh --rollback | --status | --stop-port P
#                                            run with the scripts of the last release; no network needed
#   --checks=<path>                          with --staging, --staged and a production release: the batch file of the checks, as a path
#                                            in the release; its content id is recorded and must be the same at every step
#   --bridge-check=fatal|warn|off            passed on to deploy-prod.sh
#
# The commit id is the content check: git refuses an object whose bytes do not hash to its name. The ancestry check
# matters as much, because a public host also serves commits from forks by their id.
# The staging pass is a record this script writes (root-only, in $STORE/.passed) naming the commit and the id of its ops/ tree;
# it also pins the build manifests of both environments and the check list (the scripts are pinned by the ops/ tree id and by the unpacked bundle that runs them, which for a commit from before releases carried scripts is another release's), and production refuses a commit
# without a current one that still matches them, so no caller can skip staging by calling this script directly.
set -euo pipefail
umask 022
REPO_URL=${DAZL_REPO_URL:-https://github.com/gagan114662/dazl.git}
STORE=${DAZL_RELEASE_STORE:-/usr/local/lib/dazl-release}     # <sha>/ops, root-owned; current -> the last release
MIRROR=${DAZL_RELEASE_MIRROR:-/var/lib/dazl-release/repo.git}
LOCK=${DAZL_RELEASE_LOCK:-/run/lock/dazl-release.lock}
PORTCONF=${PROD_PORTCONF_DIR:-/etc/dazl-prod/ports}
STAGING_UNIT=${DAZL_STAGING_UNIT:-dazl-staging-prebuilt.service}
STAGING_PSTATE=${DAZL_STAGING_PSTATE:-/var/lib/dazl-staging-prebuilt}
# A pass is for one release: it expires, so a commit that waited a day is checked on staging again.
PASS_TTL=${DAZL_PASS_TTL_S:-21600}
# Cover the workflow's whole job while the production driver runs; after cutover, allow only its bounded SSH cleanup
# and comparisons (3 + 5 + 5 + 20 minutes) plus the margin for returning from SSH and starting the workflow steps.
PROMOTION_HOLD_S=7260
POST_SWITCH_HOLD_S=2400
# Under the workflow's 120 minutes, and below the unit's own limit.
STAGING_RUN_S=${DAZL_STAGING_RUN_S:-3000}
KEEP=5

log() { echo "release: $*"; }
die() { log "FAIL: $*" >&2; exit 1; }
is_sha() { [[ ${1:-} =~ ^[0-9a-f]{40}$ ]]; }

# The deploy key's forced command hands everything after the script's path over as ONE argument.
if [ $# -eq 1 ] && [[ $1 == *[[:space:]]* ]] && [[ $1 != *$'\n'* ]]; then
  read -r -a WORDS <<<"$1"; split=0; [ ${#WORDS[@]} -ge 2 ] && split=1
  for w in ${WORDS[@]+"${WORDS[@]}"}; do [[ $w =~ ^([0-9a-f]{40}|--bridge-check=(fatal|warn|off)|--checks=[A-Za-z0-9._/-]+|--attempt=[0-9a-f-]{36}|--staging|--staged|--unhold)$ ]] || split=0; done
  [ "$split" = 1 ] && set -- "${WORDS[@]}"
fi
FLAGS=(); ARGS=(); mode=prod; CHECKS=; GIVEN_ATTEMPT=
for a in "$@"; do
  case "$a" in
    --bridge-check=*) FLAGS+=("$a") ;;
    --checks=*) CHECKS=${a#--checks=} ;;
    --attempt=*) GIVEN_ATTEMPT=${a#--attempt=} ;;
    --staging) mode=staging ;;
    --staged) mode=staged ;;
    --unhold) mode=unhold ;;
    --prepare) mode=prepare ;;
    *) ARGS+=("$a") ;;
  esac
done
set -- ${ARGS[@]+"${ARGS[@]}"}

# The unpacked scripts run as root, so before any run: a folder only this user owns that nobody else can write, with the
# contents it had when they were unpacked from git.
tree_digest() { (cd "$1" && { find . \( -type f -o -type l \) -printf '%p %m %l\n' | LC_ALL=C sort; find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum; } | sha256sum | cut -c1-64); }
verify_bundle() {
  local b=$1 sha=${1##*/} d
  for d in "$STORE" "$b"; do
    [ -d "$d" ] && [ ! -L "$d" ] && [ "$(stat -c %u -- "$d")" = "$(id -u)" ] && [ -z "$(find "$d" -maxdepth 0 -perm /022)" ] || die "$d is not a folder only this user can write; nothing run"
  done
  [ -z "$(find "$b" ! -type l \( ! -user "$(id -u)" -o -perm /022 \) | head -n 1)" ] || die "$b holds a file someone else owns or can write; nothing run"
  [ "$(tree_digest "$b")" = "$(cat -- "$STORE/.digests/$sha" 2>/dev/null)" ] || die "$b is not what was unpacked from $sha; nothing run"
}
current_bundle() { local t; t=$(readlink -- "$STORE/current" 2>/dev/null) || return 1; is_sha "${t##*/}" && [ -d "$STORE/${t##*/}/ops" ] && echo "$STORE/${t##*/}"; }

case "${1:-}" in
  --rollback|--status|--stop-port)
    [ "$mode" = prod ] || die "$1 takes no --staging or --prepare"
    b=$(current_bundle) || die "no release has been unpacked here yet; run --prepare <sha> first"
    verify_bundle "$b"
    exec bash "$b/ops/prod/deploy-prod.sh" "$@" ${FLAGS[@]+"${FLAGS[@]}"} ;;
esac
[ $# -eq 1 ] && is_sha "$1" || die "usage: deploy-prod.sh [--staging|--staged|--unhold|--prepare] <40-hex sha> | --rollback | --status | --stop-port <port>"
SHA=$1

mkdir -p "$STORE" "$(dirname -- "$MIRROR")"
exec 7>"$LOCK"; flock -n 7 || die "another release is running (lock $LOCK); nothing done"

# Failed staging-check cleanup is local state only. It must remain available when GitHub or the archive fetch is unavailable.
read_field() { sed -n "s/^$2=//p" "$1" 2>/dev/null | head -n 1; }
staging_pstate() {
  local ps; ps=$(systemctl show -p Environment --value "$STAGING_UNIT" 2>/dev/null | tr ' ' '\n' | sed -n 's/^STAGING_PREBUILT_STATE=//p' | head -n 1 || true)
  PSTATE=${ps:-$STAGING_PSTATE}
  [ ! -L "$PSTATE" ] || die "$PSTATE is a symlink; nothing released"
}
hold_owner() { awk 'NR == 1 {print $2 " " $3}' "$PSTATE/hold" 2>/dev/null; }
unhold() {
  staging_pstate
  # Only the attempt that took the hold ends it, and only its own records go: a late cleanup of an older attempt of the same commit leaves a newer one whole.
  [ -n "$GIVEN_ATTEMPT" ] || return 0
  [ "$(hold_owner)" != "$SHA $GIVEN_ATTEMPT" ] || rm -f -- "$PSTATE/hold"
  for f in "$STORE/.staging/$SHA" "$STORE/.passed/$SHA"; do
    [ "$(read_field "$f" attempt)" != "$GIVEN_ATTEMPT" ] || rm -f -- "$f"
  done
}
if [ "$mode" = unhold ]; then
  unhold
  log "staging is given back to its timer"
  exit 0
fi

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
install -d -m 755 "$STORE/.digests" "$STORE/.staging" "$STORE/.passed"
tree_digest "$STORE/$SHA" > "$STORE/.digests/$SHA"
OPS_TREE=$(git -C "$MIRROR" rev-parse "$SHA:ops")
log "$SHA is on main; its scripts are in $STORE/$SHA"

point_current() { ln -sfn -- "$1" "$STORE/current.next" && mv -Tf -- "$STORE/current.next" "$STORE/current"; }
# A commit from before releases carried their scripts is still releasable, with the last release's scripts.
BUNDLE=$STORE/$SHA
if [ ! -f "$BUNDLE/ops/release/installer.sh" ]; then
  BUNDLE=$(current_bundle) || die "$SHA is older than release-carried scripts and no newer release is unpacked here; nothing done"
  log "$SHA is older than release-carried scripts: using the scripts of ${BUNDLE##*/}"
fi
verify_bundle "$BUNDLE"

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

# One line of facts about a staging run or pass, in a root-only folder: which commit, which scripts, which staging build.
record_line() { echo "$1=$2"; }
fresh_record() { # <file> -> succeeds when it names this commit's current scripts and is not older than the pass allows
  local f=$1 at; [ -f "$f" ] && [ ! -L "$f" ] || return 1
  [ "$(read_field "$f" sha)" = "$SHA" ] && [ "$(read_field "$f" ops_tree)" = "$OPS_TREE" ] || return 1
  [ "$(read_field "$f" checks)" = "$(checks_id "this release")" ] && [ "$(read_field "$f" bundle)" = "${BUNDLE##*/}:$(tree_digest "$BUNDLE")" ] || return 1
  [ -n "$(read_field "$f" scripts)" ] && [ "$(read_field "$f" scripts)" = "$(scripts_id)" ] && [ "$(read_field "$f" attempt)" = "$GIVEN_ATTEMPT" ] || return 1
  at=$(read_field "$f" at); [[ $at =~ ^[0-9]+$ ]] && [ $(( $(date +%s) - at )) -le "$PASS_TTL" ]
}

scripts_id() {
  [ -f "$BUNDLE/ops/staging/deploy.sh" ] && [ -f "$BUNDLE/ops/staging/pull-prebuilt.sh" ] || return 0
  cat -- "$BUNDLE/ops/staging/deploy.sh" "$BUNDLE/ops/staging/pull-prebuilt.sh" | sha256sum | cut -c1-64
}

# What a pass is bound to besides the commit: the check list's content id in the release, and the production build's manifest.
checks_id() {
  [[ $CHECKS =~ ^[A-Za-z0-9._/-]+$ && $CHECKS != /* && $CHECKS != *..* ]] || die "$1 needs --checks=<the batch file of the checks, a path in the release>"
  [ "$(git -C "$MIRROR" cat-file -t "$SHA:$CHECKS" 2>/dev/null)" = blob ] || die "$CHECKS is not a file in $SHA; nothing done"
  git -C "$MIRROR" rev-parse "$SHA:$CHECKS"
}
prod_manifest_digest() {
  local f st=0 code; f=$(mktemp "$STORE/.tmp-XXXXXX")
  code=$(curl -sSL --proto '=https' --max-time 60 --max-filesize 65536 -o "$f" -w '%{http_code}' "${PROD_PREBUILT_BASE_URL:-https://github.com/${PROD_PREBUILT_REPO:-gagan114662/dazl}/releases/download/${PROD_PREBUILT_TAG:-prod-prebuilt}}/prod-prebuilt-$SHA.json" 2>/dev/null) || st=$?
  [ "$st" = 0 ] && [ "$code" = 200 ] || { rm -f -- "$f"; die "no production build is published for $SHA (run the prod-prebuilt workflow for it); dazl.ai is untouched"; }
  python3 -c 'import json, sys; m = json.load(open(sys.argv[1])); sys.exit(not (isinstance(m, dict) and m.get("commit") == sys.argv[2]))' "$f" "$SHA" 2>/dev/null \
    || { rm -f -- "$f"; die "the production build manifest does not name $SHA; dazl.ai is untouched"; }
  sha256sum -- "$f" | cut -c1-64; rm -f -- "$f"
}

# Staging must still serve exactly the build the pass was recorded for: pull-prebuilt writes `live` only once a commit is live.
staging_still_serves() { # <record file>
  local hold_until
  staging_pstate
  [ "$(cat -- "$PSTATE/live" 2>/dev/null)" = "$SHA $(read_field "$1" staging_manifest) $(read_field "$1" attempt) $(read_field "$1" scripts)" ] || die "staging no longer serves the build $SHA was checked on; run --staging again; dazl.ai is untouched"
  hold_until=$(awk 'NR == 1 {print $1}' "$PSTATE/hold" 2>/dev/null || true)
  [ "$(hold_owner)" = "$SHA $(read_field "$1" attempt)" ] && [[ $hold_until =~ ^[0-9]+$ ]] && [ "$hold_until" -gt "$(date +%s)" ] || die "the staging check of $SHA no longer holds staging; run --staging again; dazl.ai is untouched"
}

renew_hold() {
  printf '%s %s %s\n' "$(( $(date +%s) + $1 ))" "$SHA" "$GIVEN_ATTEMPT" > "$PSTATE/hold.next"
  mv -f -- "$PSTATE/hold.next" "$PSTATE/hold"
}

case "$mode" in
  prepare) point_current "$BUNDLE"; log "prepared; nothing released" ;;
  staging)
    rm -f -- "$STORE/.staging/$SHA" "$STORE/.passed/$SHA"
    CHECKS_ID=$(checks_id --staging); PROD_MANIFEST=$(prod_manifest_digest)
    SCRIPTS_ID=$(scripts_id); [ -n "$SCRIPTS_ID" ] || die "the verified bundle lacks staging scripts; nothing released"
    # Staging never runs the production scripts, so at least refuse ones that do not parse before anything moves.
    for f in "$BUNDLE"/ops/prod/*.sh; do bash -n "$f" || die "$f does not parse; nothing released"; done
    # Starting the existing unit preserves its settings, lock and time limit. Its state folder carries both the app
    # commit and the separate verified deploy path, since a historical app need not carry those scripts.
    staging_pstate
    install -d -m 700 "$PSTATE"
    ATTEMPT=$(cat /proc/sys/kernel/random/uuid); GIVEN_ATTEMPT=$ATTEMPT
    (umask 077; printf '%s %s %s\n' "$SHA" "$BUNDLE/ops/staging/deploy.sh" "$ATTEMPT" > "$PSTATE/want.next")
    mv -f -- "$PSTATE/want.next" "$PSTATE/want"
    st=0; timeout --kill-after=30 "$STAGING_RUN_S" systemctl start "$STAGING_UNIT" 7>&- || st=$?
    if [ "$st" != 0 ] || [ -e "$PSTATE/want" ]; then
      rm -f -- "$PSTATE/want"
      # The unit is shared: only the attempt that holds staging may stop it or give the hold back; a timeout while another run owns it leaves that run alone.
      # The unit is stopped before the hold goes: a released hold lets the timer move staging while the unit may still be writing.
      if [ "$(hold_owner)" = "$SHA $GIVEN_ATTEMPT" ]; then [ "$st" != 124 ] || systemctl stop "$STAGING_UNIT" 2>/dev/null || true; rm -f -- "$PSTATE/hold"; fi
      die "staging did not take $SHA (exit $st); dazl.ai is untouched"
    fi
    STAGING_MANIFEST=$(cat -- "$PSTATE/manifest-$SHA.sha256" 2>/dev/null || true)
    [ "$(cat -- "$PSTATE/live" 2>/dev/null)" = "$SHA $STAGING_MANIFEST $ATTEMPT $SCRIPTS_ID" ] || STAGING_MANIFEST=
    [[ $STAGING_MANIFEST =~ ^[0-9a-f]{64}$ ]] || die "staging did not report which build it took for $SHA; dazl.ai is untouched"
    {
      record_line sha "$SHA"; record_line ops_tree "$OPS_TREE"; record_line at "$(date +%s)"
      record_line checks "$CHECKS_ID"; record_line bundle "${BUNDLE##*/}:$(tree_digest "$BUNDLE")"
      record_line scripts "$SCRIPTS_ID"; record_line attempt "$ATTEMPT"; record_line staging_manifest "$STAGING_MANIFEST"; record_line prod_manifest "$PROD_MANIFEST"
    } > "$STORE/.staging/$SHA"
    staging_still_serves "$STORE/.staging/$SHA"
    log "staging serves $SHA"; echo "attempt=$ATTEMPT" ;;
  unhold) unhold; log "staging is given back to its timer" ;;
  staged)
    fresh_record "$STORE/.staging/$SHA" || die "$SHA was not released to staging with these scripts a short while ago; run --staging first"
    staging_still_serves "$STORE/.staging/$SHA"
    # One staging run authorises one pass: the run's record is spent here, so a second check needs a second staging run.
    { cat -- "$STORE/.staging/$SHA"; record_line passed_at "$(date +%s)"; } > "$STORE/.passed/$SHA.new"
    mv -f -- "$STORE/.passed/$SHA.new" "$STORE/.passed/$SHA"; rm -f -- "$STORE/.staging/$SHA"
    log "the staging checks of $SHA are on record" ;;
  prod)
    fresh_record "$STORE/.passed/$SHA" || die "$SHA has no current pass on staging (same commit, same scripts); run --staging, its checks and --staged first; dazl.ai is untouched"
    PM=$(read_field "$STORE/.passed/$SHA" prod_manifest); [[ $PM =~ ^[0-9a-f]{64}$ ]] || die "the pass of $SHA names no production build; dazl.ai is untouched"
    staging_pstate
    (
      # Check and extend while the timer cannot slip in between expiry and renewal.
      flock -w 10 8 || die "staging is busy; dazl.ai is untouched"
      staging_still_serves "$STORE/.passed/$SHA"
      renew_hold "$PROMOTION_HOLD_S"
    ) 8>"$PSTATE/.lock"
    st=0; PROD_EXPECT_MANIFEST_SHA256=$PM bash "$BUNDLE/ops/prod/deploy-prod.sh" "$SHA" ${FLAGS[@]+"${FLAGS[@]}"} 7>&- || st=$?
    if [ "$st" != 0 ]; then unhold; exit "$st"; fi
    rm -f -- "$STORE/.passed/$SHA"
    [ "$(hold_owner)" != "$SHA $GIVEN_ATTEMPT" ] || renew_hold "$POST_SWITCH_HOLD_S"
    point_current "$BUNDLE"; prune ;;
esac
