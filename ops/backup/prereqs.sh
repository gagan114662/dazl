# shellcheck shell=bash
# Sourced by install-prod.sh and install-prod-offhost.sh. check_job_prerequisites APP_USER BACKUP_DIR: what the backup job
# needs, checked as the job's user and before the caller writes anything. Prints why and returns 1 on the first miss.
check_job_prerequisites() {
  local user=$1 dir=$2
  # prod-run.sh refuses every run when it cannot read extended ACLs: installing without getfacl would stop every backup
  sudo -u "$user" env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin sh -c 'command -v getfacl >/dev/null' \
    || { echo "install-prod: getfacl is not installed for $user (apt-get install -y acl): prod-run.sh refuses to run without it, so installing now would stop every backup. Nothing was changed." >&2; return 1; }
  # set and read back by the ledger step, which runs after the first writes
  { command -v chattr >/dev/null && command -v lsattr >/dev/null; } \
    || { echo "install-prod: chattr or lsattr is missing (apt-get install -y e2fsprogs): the deletion ledger could not be made append-only. Nothing was changed." >&2; return 1; }
  # an existing backup directory is the operator's and is never re-owned: the job must already be able to use it
  if [ -e "$dir" ] || [ -L "$dir" ]; then
    { [ -d "$dir" ] && [ ! -L "$dir" ]; } || { echo "install-prod: $dir exists and is not a directory (or is a link). Nothing was changed." >&2; return 1; }
    sudo -u "$user" test -w "$dir" -a -x "$dir" \
      || { echo "install-prod: $dir exists but $user cannot write to it: fix its owner, or give another --backup-dir. Nothing was changed." >&2; return 1; }
  fi
}
