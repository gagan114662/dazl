#!/usr/bin/env bash
# release_user [USER]: the account that may run the live release's code, which is the release's owner (review of #2409).
# After #1083 the app user (dazl-prod) owns the releases and can change their files; running those files as anyone else,
# above all ubuntu (NOPASSWD sudo), would hand that account to the app. Prints the owner when USER is empty or is the
# owner. Exit 1: USER is another account (nothing printed). Exit 2: the live release cannot be told (live-release.sh says why).
# Sourced by install-prod.sh and install-prod-offhost.sh; LIVE_CADDYFILE / LIVE_PORTCONF_DIR as for live-release.sh.
release_user() {
  local rel owner
  rel=$(bash "$(dirname "${BASH_SOURCE[0]}")/live-release.sh") || return 2
  owner=$(stat -c %U -- "$rel") || return 2
  if [ -z "${1:-}" ] || [ "$1" = "$owner" ]; then printf '%s\n' "$owner"; return 0; fi
  echo "release-user: the live release $rel belongs to $owner: its code is never run as $1" >&2
  return 1
}
