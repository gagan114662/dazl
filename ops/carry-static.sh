#!/usr/bin/env bash
# Keeps the previous release's page files served after a switch: a tab opened before it still asks for them by name.
# Usage: carry-static.sh <live web dir> <new web dir>    (before the new server starts: next lists static files at start)
# Only the files the previous release BUILT are carried, from the list each release records of its own, so old
# releases' files do not pile up one generation after another. Names are content hashes: a name both have is the same file.
set -euo pipefail
old=${1:?usage: carry-static.sh <live web dir> <new web dir>}/.next
new=${2:?usage: carry-static.sh <live web dir> <new web dir>}/.next
list=dazl-own-static
[ -d "$new/static" ] || { echo "carry-static: $new/static is missing" >&2; exit 1; }
own() { (cd "$1/static" && find . -type f | sort); }
[ -f "$new/$list" ] || own "$new" > "$new/$list"
[ -d "$old/static" ] || exit 0
n=0
while IFS= read -r f; do
  case "$f" in ./*) ;; *) continue ;; esac
  case "$f/" in */../*) continue ;; esac
  [ -f "$old/static/$f" ] && [ ! -L "$old/static/$f" ] && [ ! -e "$new/static/$f" ] || continue
  mkdir -p -- "$(dirname -- "$new/static/$f")"
  ln -- "$old/static/$f" "$new/static/$f" 2>/dev/null || cp -- "$old/static/$f" "$new/static/$f"
  n=$((n + 1))
done < <(if [ -f "$old/$list" ]; then cat -- "$old/$list"; else own "$old"; fi)
echo "carry-static: $n page files of the previous release kept"
