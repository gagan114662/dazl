#!/usr/bin/env bash
# CI: a place for the backup tests' stand-in releases that ops/backup/code-trust.sh can accept (review of #2409). The guard
# refuses code under any directory with an extended ACL, and GitHub's runner's /home (the checkout's home) carries one; the
# guard is not changed for CI and no ACL is touched here. Instead: a directory outside /home, made by root, owned by the
# job's user, mode 0700, under root-owned / and /srv. The tests copy the code into it and run the job with a trusted PATH
# (web/test/helpers/trusted-release-root.mts). If it cannot be made, nothing is exported and those tests fail, never skip.
set -euo pipefail
dir=/srv/dazl-test-releases
if sudo -n install -d -o "$(id -un)" -g "$(id -gn)" -m 700 "$dir"; then
  echo "DAZL_TEST_TRUSTED_ROOT=$dir" >> "$GITHUB_ENV"
  ls -ld / /srv "$dir"
  if command -v getfacl >/dev/null; then getfacl -s -p / /srv "$dir" || true; else echo "getfacl: not installed"; fi   # shown, not judged: the tests judge
else
  echo "::warning::could not create $dir: the tests that need a trusted release root will fail"
fi
