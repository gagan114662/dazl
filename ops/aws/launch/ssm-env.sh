#!/usr/bin/env bash
# The production env in SSM Parameter Store (#2198; ops/aws/launch/README.md "Fill the SSM parameters").
# Today the app's settings and secrets live only in the release env on the instance's disk; when that box could not be
# started (2026-12-13) nothing else held them. This keeps a copy under /dazl/prod/env/<KEY>, one SecureString each,
# encrypted with the AWS-managed key aws/ssm (the default; no --key-id).
#
#   ssm-env.sh push --from FILE|- [--dry-run]   put every KEY=value of an env file (shell-quoted, as deploy-prod.sh
#                                               writes .release.env) into SSM. Needs a login that may write /dazl/prod/*
#                                               (Quest's; the instance may only read). --dry-run calls nothing.
#   ssm-env.sh list                             names and dates only, never a value
#   ssm-env.sh pull --to NEWFILE                write every /dazl/prod/env/* back into a NEW env file (mode 600; an
#                                               existing file is refused). For a new or rebuilt host, with the
#                                               instance role of the launch stack.
# Never pushed: the paid data/search vendor keys (owner rule: free sources only) and the per-process keys deploy-prod.sh
# drops itself (PORT, DAZL_RELEASE, HOME, PATH, ...). Values never appear on a command line, in the terminal or in a
# log: each one goes to the AWS CLI in a mode-600 JSON file under a mode-700 temporary directory, removed on exit.
# Options: --region (us-east-2) --prefix (/dazl/prod/env). Exit: 0 done | 1 an AWS call failed or refused | 2 usage.
set -euo pipefail
REGION=us-east-2; PREFIX=/dazl/prod/env; CMD=${1:-}; FROM=; TO=; DRY=0
die() { echo "ssm-env: $1" >&2; exit "${2:-1}"; }
say() { echo "ssm-env: $1"; }
[ $# -gt 0 ] && shift
while [ $# -gt 0 ]; do
  case "$1" in
    --from|--to|--region|--prefix) [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value" 2
      case "$1" in --from) FROM=$2 ;; --to) TO=$2 ;; --region) REGION=$2 ;; --prefix) PREFIX=$2 ;; esac; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument $1 (see --help)" 2 ;;
  esac
done
[ "$REGION" = us-east-2 ] || die "--region must be us-east-2 (the account is locked to it)" 2
[[ $PREFIX =~ ^/dazl/prod(/[A-Za-z0-9_.-]+)*$ ]] || die "--prefix must be under /dazl/prod (the only path the instance may read)" 2
tmp=$(mktemp -d); chmod 700 "$tmp"; trap 'rm -rf -- "$tmp"' EXIT

case "$CMD" in
  push)
    [ -n "$FROM" ] || die "push needs --from FILE (or - for stdin)" 2
    if [ "$FROM" = - ]; then ( umask 077; cat > "$tmp/env" ); else [ -r "$FROM" ] || die "cannot read $FROM" 2; ( umask 077; cat -- "$FROM" > "$tmp/env" ); fi
    # One JSON file per parameter in $tmp/put/, and one line per key (name only) on stdout: "push KEY" or "skip KEY why".
    mkdir -m 700 "$tmp/put"
    plan=$(python3 -I - "$tmp/env" "$tmp/put" "$PREFIX" <<'PY'
import json, os, re, shlex, sys
src, out, prefix = sys.argv[1:]
# owner rule (docs/PROGRESS.md "Hard rules"): no paid search or data APIs, so their keys are never provisioned
PAID = re.compile(r'^(APOLLO|TINYFISH|ZEROBOUNCE)_|^DAZL_PAID_VENDORS$')
# what deploy-prod.sh drops from a release env itself: per-process, not settings
DROP = {'PORT', '_', 'PWD', 'OLDPWD', 'SHLVL', 'HOME', 'USER', 'LOGNAME', 'MAIL', 'PATH', 'XDG_RUNTIME_DIR', 'INVOCATION_ID',
        'JOURNAL_STREAM', 'SYSTEMD_EXEC_PID', 'DAZL_RELEASE', 'MANAGERPID', 'NOTIFY_SOCKET'}
seen = set()
for n, line in enumerate(open(src, encoding='utf-8', errors='strict').read().splitlines(), 1):
    if not line.strip() or line.lstrip().startswith('#'): continue
    m = re.match(r'^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$', line)
    if not m: print(f'error line {n} is not KEY=value'); sys.exit(1)
    key, raw = m.groups()
    try: parts = shlex.split(raw) if raw.strip() else ['']
    except ValueError: print(f'error line {n} ({key}) is not shell-quoted data'); sys.exit(1)
    if len(parts) != 1: print(f'error line {n} ({key}) is more than one word'); sys.exit(1)
    value = parts[0]
    if key in seen: print(f'error {key} appears twice'); sys.exit(1)
    seen.add(key)
    if PAID.search(key): print(f'skip {key} paid vendor (owner rule: free sources only)'); continue
    if key in DROP or key.startswith('SUDO_'): print(f'skip {key} per-process, not a setting'); continue
    if value == '': print(f'skip {key} empty'); continue
    if len(value.encode()) > 4096: print(f'error {key} is over 4 KB (the standard tier limit)'); sys.exit(1)
    fd = os.open(os.path.join(out, key + '.json'), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump({'Name': f'{prefix}/{key}', 'Value': value, 'Type': 'SecureString', 'Tier': 'Standard', 'Overwrite': True}, f)
    print(f'push {key}')
PY
) || { printf '%s\n' "$plan" | sed -n 's/^error /ssm-env: refused: /p' >&2; die "nothing was pushed"; }
    printf '%s\n' "$plan" | sed -n "s|^push \(.*\)|ssm-env: push $PREFIX/\1|p; s|^skip \([^ ]*\) \(.*\)|ssm-env: skip \1 (\2)|p"
    n=$(printf '%s\n' "$plan" | grep -c '^push ' || true)
    if [ "$DRY" = 1 ]; then say "DRY RUN: $n parameters would be written; no AWS call was made"; exit 0; fi
    command -v aws >/dev/null || die "the AWS CLI is not installed" 2
    for f in "$tmp"/put/*.json; do
      [ -e "$f" ] || continue
      aws ssm put-parameter --region "$REGION" --cli-input-json "file://$f" >/dev/null \
        || die "put-parameter failed for $PREFIX/$(basename "$f" .json) (see above); the ones before it were written"
    done
    say "$n parameters written under $PREFIX (SecureString, aws/ssm)"
    ;;
  list)
    command -v aws >/dev/null || die "the AWS CLI is not installed" 2
    aws ssm describe-parameters --region "$REGION" --parameter-filters "Key=Path,Option=Recursive,Values=$PREFIX" \
      --query 'Parameters[].[Name,Type,LastModifiedDate]' --output text
    ;;
  pull)
    [ -n "$TO" ] || die "pull needs --to NEWFILE" 2
    [ ! -e "$TO" ] || die "$TO exists: pull writes a new file only" 2
    command -v aws >/dev/null || die "the AWS CLI is not installed" 2
    # the decrypted values go from the CLI straight into a mode-600 file in $tmp, then into place; never to the terminal
    ( umask 077; aws ssm get-parameters-by-path --region "$REGION" --path "$PREFIX" --recursive --with-decryption \
        --query 'Parameters[].[Name,Value]' --output json > "$tmp/got.json" ) || die "get-parameters-by-path failed (see above); nothing written"
    n=$(python3 -I - "$tmp/got.json" "$PREFIX" "$tmp/out.env" <<'PY'
import json, os, re, shlex, sys
got, prefix, out = sys.argv[1:]
rows = json.load(open(got)) or []
lines = []
for name, value in rows:
    key = name[len(prefix) + 1:]
    if not name.startswith(prefix + '/') or not re.match(r'^[A-Za-z_][A-Za-z0-9_]*$', key): sys.exit(f'unexpected parameter name {name}')
    lines.append(f'{key}={shlex.quote(value)}\n')
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, 'w') as f: f.writelines(sorted(lines))
print(len(lines))
PY
) || die "the parameters could not be written as an env file; nothing written"
    mv -n -- "$tmp/out.env" "$TO"; [ -e "$tmp/out.env" ] && die "$TO appeared meanwhile; nothing written"
    say "wrote $n settings to $TO (mode 600)"
    ;;
  *) die "usage: ssm-env.sh push --from FILE|- [--dry-run] | list | pull --to NEWFILE" 2 ;;
esac
