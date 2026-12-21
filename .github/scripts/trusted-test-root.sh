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
  echo "::error::could not create $dir"
  exit 1
fi

# The hosted tool cache can be world-writable. Do not copy its executable
# into a trusted fixture. Fetch the matching official build into the private
# root, verify the archive before extraction and check the actual binary.
version=$(node --version)
[[ "$version" =~ ^v22\.[0-9]+\.[0-9]+$ ]] || { echo "::error::unexpected Node version"; exit 1; }
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) echo "::error::unsupported runner architecture"; exit 1 ;;
esac
runtime=$(mktemp -d "$dir/runtime.XXXXXXXX")
dist="node-$version-linux-$arch"
archive="$dist.tar.xz"
(
  cd "$runtime"
  for file in SHASUMS256.txt "$archive"; do
    curl --proto '=https' -fsS --retry 3 --max-time 90 -o "$file" "https://nodejs.org/dist/$version/$file"
  done
  awk -v f="$archive" '$2 == f {print $1 "  " f; n++} END {exit n != 1}' SHASUMS256.txt > expected
  sha256sum --check --strict expected
  tar -xJf "$archive" "$dist/bin/node"
  chmod 755 "$dist/bin/node"
  rm -f "$archive"
)
bin="$runtime/$dist/bin"
(
  export PATH=/usr/sbin:/usr/bin:/sbin:/bin
  . ops/backup/code-trust.sh
  code_trust "$(id -un)" "$bin/node"
)
[[ "$("$bin/node" --version)" == "$version" ]]
echo "$bin" >> "$GITHUB_PATH"
