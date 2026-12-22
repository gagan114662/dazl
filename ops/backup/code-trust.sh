# shellcheck shell=bash
# code_trust USER ROOT...: may every file under ROOT (and wherever links in it lead) be run as USER? (review of #2409)
# Sourced by prod-run.sh. Prints why not and returns 1; returns 0 when every one passes.
#
# INVARIANT: nothing USER executes or loads can be changed by an account other than USER, root, or one that already has
# root (members of sudo, admin, wheel) or that the root-owned unit env names in BACKUP_TRUSTED_WRITERS. Checked for every
# entry of each ROOT, every link target outside it (followed again, as a root of its own) and every directory above any
# of them, up to /:
#   - its owner is trusted. An owner with no name (a uid no account has) is not.
#   - it is not writable by others. Sticky or not: a sticky world-writable directory still lets anyone create a name the
#     code would load (a missing module, a missing program), so none is accepted anywhere, /tmp included.
#   - when writable by its group: the group resolves and every member (listed, or by primary group) is trusted. A group
#     with no name (an unresolved gid) is not.
#   - it carries no extended ACL (getfacl -s). Without getfacl the ACLs are unknown and nothing runs.
# Anything this cannot inspect (find or getfacl fails, a link leads nowhere) fails closed.
# Trust boundary, NOT checked here: the kernel, mounts and the dynamic loader's own config and libraries (/etc/ld.so.*,
# /usr/lib, dpkg-installed and root-owned); the unit and its env file (/etc/systemd, /etc/dazl-backup, root-owned);
# the live-release record (Caddyfile, /etc/dazl-prod/ports, root-owned); data the job reads (the database, backups).
# Primary-group members are those getent passwd enumerates (local accounts).
_ct_trusted=
_ct_names=()
_ct_why=
_ct_done=
_ct_init() {
  local u g m
  _ct_trusted=" root $1 "; _ct_names=()
  _ct_done=$'\n'  # what _ct_dir passed; a pass holds only for this call's user and trusted accounts
  for u in root "$1" ${BACKUP_TRUSTED_WRITERS:-}; do id -u "$u" >/dev/null 2>&1 && _ct_trusted+="$u "; done
  for g in sudo admin wheel; do m=$(getent group "$g" | cut -d: -f4) || continue; _ct_trusted+="${m//,/ } "; done
  for u in $_ct_trusted; do id -u "$u" >/dev/null 2>&1 && _ct_names+=(! -user "$u"); done
}
_ct_user() { [[ $_ct_trusted == *" $1 "* ]]; }
_ct_group() {  # every member of group $1, listed or by primary group, is trusted
  local line gid members m prim
  line=$(getent group "$1") || return 1
  gid=$(cut -d: -f3 <<< "$line"); members=$(cut -d: -f4 <<< "$line")
  prim=$(getent passwd | awk -F: -v g="$gid" '$4 == g { print $1 }') || return 1
  for m in ${members//,/ } $prim; do _ct_user "$m" || return 1; done
}
# _ct_scan PATH [find options]: why some entry fails, or nothing (a link must lead somewhere; code_trust follows it).
_ct_scan() {
  local p=$1 out kind a b rec; shift
  out=$(mktemp) || { echo "cannot inspect $p"; return; }
  if ! find "$p" "$@" \( "${_ct_names[@]}" -printf 'U\t%u\t%p\0' \) , \
       \( ! -type l -perm -002 -printf 'W\t-\t%p\0' \) , \
       \( ! -type l -perm -020 -printf 'G\t%g\t-\0' \) , \
       \( -type l -printf 'L\t-\t%p\0' \) > "$out" 2>/dev/null || ! sort -zu -o "$out" "$out"; then
    rm -f "$out"; echo "cannot inspect $p (find failed: unreadable or vanished)"; return
  fi
  while IFS=$'\t' read -r -d '' kind a b; do
    case $kind in
      U) rm -f "$out"; echo "$a owns $b"; return ;;
      W) rm -f "$out"; echo "anyone can write $b"; return ;;
      G) _ct_group "$a" || { rm -f "$out"; echo "group $a can write in $p"; return; } ;;
      L) rec=$(readlink -f -- "$b") && [ -e "$rec" ] || { rm -f "$out"; echo "the link $b leads nowhere"; return; }
         ;;
    esac
  done < "$out"
  rm -f "$out"
}
_ct_acl() {  # $@: getfacl options and paths. Unknown ACLs fail closed.
  local o
  command -v getfacl >/dev/null || { echo "getfacl is missing, so extended ACLs are unknown (apt install acl)"; return; }
  o=$(getfacl -s -p "$@" 2>/dev/null) || { echo "getfacl failed on $*"; return; }
  [ -z "$o" ] || echo "extended ACLs on $(sed -n 's/^# file: //p' <<< "$o" | head -1)"
}
# _ct_dir PATH: sets _ct_why when PATH itself (not what is in it) fails. Many roots share the same folders above them, so
# a pass is remembered for the rest of the call; a refusal is never remembered. Call it in this shell: inside $(...) the
# memory is lost. A name with a newline could pose as another remembered path, so it is checked every time.
_ct_dir() {
  _ct_why=
  [[ $_ct_done != *$'\n'"$1"$'\n'* ]] || return 0
  _ct_why=$(_ct_scan "$1" -maxdepth 0); [ -z "$_ct_why" ] || return 0
  # A symlink's access bits and ACL do not control traversal. Its owner and parent are checked here; its target is
  # checked after canonicalisation, and any raw target path discovered below is queued through _ct_lexical too.
  if [ ! -L "$1" ]; then _ct_why=$(_ct_acl -- "$1"); [ -z "$_ct_why" ] || return 0; fi
  [[ $1 == *$'\n'* ]] || _ct_done+="$1"$'\n'
}
# Check the path exactly as supplied before readlink -f erases symlink components. Otherwise an untrusted directory can
# replace an intermediate link and redirect a trusted-looking package between validation and execution. Sets _ct_why.
_ct_lexical() {
  local d
  _ct_why=
  d=$(realpath -s -m -- "$1") || { _ct_why="cannot inspect the path $1"; return; }
  while :; do
    [ -e "$d" ] || [ -L "$d" ] || { _ct_why="the path component $d does not exist"; return; }
    _ct_dir "$d"; [ -z "$_ct_why" ] || return 0
    [ "$d" = / ] && break
    d=${d%/*}; d=${d:-/}   # no fork: d is normalised, so this is dirname
  done
}
code_trust() {
  local why='' raw r d target seen q i
  _ct_init "$1"; shift
  q=("$@"); seen=" "; i=0
  while [ "$i" -lt "${#q[@]}" ]; do
    raw=${q[$i]}; i=$((i + 1))
    _ct_lexical "$raw"; [ -z "$_ct_why" ] || { echo "$_ct_why"; return 1; }
    r=$(readlink -f -- "$raw") && [ -e "$r" ] || { echo "cannot resolve $raw"; return 1; }
    # already inside a root that was checked whole: its ancestors and entries are covered
    for d in $seen; do [[ $r == "$d" || $r == "$d"/* ]] && continue 2; done
    if [ -d "$r" ]; then
      seen+="$r "
      why=$(_ct_scan "$r"); [ -z "$why" ] || { echo "$why"; return 1; }
      why=$(_ct_acl -R -- "$r"); [ -z "$why" ] || { echo "$why"; return 1; }
    else
      # a file has no entries below it: its whole check is the one of a folder's own entry, made once per path
      _ct_dir "$r"; [ -z "$_ct_why" ] || { echo "$_ct_why"; return 1; }
    fi
    d=$r
    while [ "$d" != / ]; do
      d=${d%/*}; d=${d:-/}
      _ct_dir "$d"; [ -z "$_ct_why" ] || { echo "$_ct_why"; return 1; }
    done
    # links are followed as roots of their own, so their targets and the directories above them are checked too
    _ct_found=()
    [ ! -d "$r" ] || mapfile -t -d '' _ct_found < <(find "$r" -type l -print0 2>/dev/null)
    for d in "${_ct_found[@]}"; do
      target=$(readlink -- "$d") || { echo "cannot read the link $d"; return 1; }
      [[ $target = /* ]] || target=$(dirname -- "$d")/$target
      q+=("$target")
    done
  done
  return 0
}
