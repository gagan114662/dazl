#!/usr/bin/env bash
# Install Ubuntu packages on a GitHub-hosted runner: apt-install.sh [apt-get install options] PACKAGE...
#
# The runner image ships third-party apt sources from packages.microsoft.com. When one of them is down or unsigned
# (403, "no longer signed"), `apt-get update` exits 100 and nothing can be installed, though every package the
# workflows need comes from the Ubuntu archive. Those sources are removed first. Nothing else is relaxed: a failing
# Ubuntu archive still fails `apt-get update`, and a package that cannot be installed still fails the step.
set -euo pipefail
[ "$#" -gt 0 ] || { echo 'usage: apt-install.sh [apt-get install options] PACKAGE...' >&2; exit 2; }
shopt -s nullglob
for source in /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
  if grep -qi 'packages\.microsoft\.com' "$source"; then
    echo "apt-install: removing third-party apt source $source"
    sudo rm -f "$source"
  fi
done
sudo apt-get update -q
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y "$@"
