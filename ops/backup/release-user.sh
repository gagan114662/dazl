#!/usr/bin/env bash
# release_user [USER]: the account that may run the live release's code, which is the release's owner (review of #2409).
# After #1083 the app user (dazl-prod) owns the releases and can change their files; running those files as anyone else,
# above all ubuntu (NOPASSWD sudo), would hand that account to the app. Prints that owner when USER is empty or is it.
# When the live release cannot be told (Caddyfile, port record or DAZL_RELEASE missing or wrong), the releases on disk
# decide, never a default: units installed now run whichever release is live later (prod-run.sh checks again each run).
# Exit 0: printed. 1: USER is another account, or the releases on disk have several owners. 2: the owner cannot be read.
# 3: no release exists anywhere (a genuine first install): nothing printed, the caller keeps its default.
# LIVE_CADDYFILE / LIVE_PORTCONF_DIR as for live-release.sh; RELEASE_ROOTS: where releases live (tests).
release_user() {
  local rel owner owners count
  if rel=$(bash "$(dirname "${BASH_SOURCE[0]}")/live-release.sh" 2>/dev/null); then
    owner=$(stat -L -c %U -- "$rel") || return 2
  else
    shopt -s nullglob
    local dirs=() r
    for r in ${RELEASE_ROOTS:-/srv/dazl-prod /home/ubuntu}; do dirs+=("$r"/dazl-*-prod); done
    shopt -u nullglob
    [ "${#dirs[@]}" -gt 0 ] || return 3
    owners=$(stat -L -c %U -- "${dirs[@]}" | sort -u) || return 2
    count=$(grep -c . <<< "$owners")
    if [ "$count" != 1 ]; then
      echo "release-user: the live release cannot be told and the releases on disk belong to several users ($(echo $owners)): fix the live-release record first" >&2
      return 1
    fi
    owner=$owners
    echo "release-user: the live release cannot be told; every release on disk belongs to $owner" >&2
  fi
  if [ -z "${1:-}" ] || [ "$1" = "$owner" ]; then echo "$owner"; return 0; fi
  echo "release-user: the releases belong to $owner: their code is never run as $1" >&2
  return 1
}
