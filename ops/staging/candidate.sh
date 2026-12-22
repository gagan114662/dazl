#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage (on a disposable Linux Docker host):
  candidate.sh up      RUN FULL_COMMIT [PRE_CALL_HOLD_MS] [WORKER_TEST_ENTRY]
  candidate.sh status  RUN
  candidate.sh kill    RUN
  candidate.sh start   RUN
  candidate.sh inspect RUN [SCAN_ID]
  candidate.sh exec    RUN COMMAND [ARG...]
  candidate.sh down    RUN
RUN is a fresh 16-character lowercase hex string (openssl rand -hex 8).
HELP
}
fail() { printf 'candidate staging: %s\n' "$*" >&2; exit 1; }
[[ $# -gt 0 && $1 != --help ]] || { usage; exit 0; }
action=$1 run=${2:-}
[[ $run =~ ^[0-9a-f]{16}$ ]] || fail 'RUN must be 16 lowercase hex characters'
case "$action:$#" in
  up:3|up:4|up:5|inspect:2|inspect:3|status:2|kill:2|start:2|down:2) ;;
  exec:*) [[ $# -ge 3 ]] || fail 'exec needs a command' ;;
  *) usage >&2; exit 2 ;;
esac
markers=(/usr/local/lib/dazl-prod /usr/local/lib/dazl-staging /etc/dazl-ops /etc/dazl-staging /var/lib/dazl-staging-deploy)
if [[ -n ${DAZL_CANDIDATE_EXTRA_BOX_MARKER:-} ]]; then markers+=("$DAZL_CANDIDATE_EXTRA_BOX_MARKER"); fi
for marker in "${markers[@]}"; do
  [[ ! -e $marker && ! -L $marker ]] || fail "refusing to run on a deployed host ($marker exists)"
done

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
project=dazl-candidate-$run
hold=0 worker=scripts/scan-worker.mts
# A remote Docker context, the project's .env, and host provider credentials must not become inputs to a rehearsal.
engine=(env -i "PATH=$PATH" DOCKER_CONFIG=/nonexistent)
docker_local() { "${engine[@]}" docker --host unix:///var/run/docker.sock "$@"; }
compose() {
  "${engine[@]}" "CANDIDATE_HOLD_MS=$hold" "CANDIDATE_WORKER=$worker" docker --host unix:///var/run/docker.sock compose \
    --env-file /dev/null -f "$here/candidate.compose.yml" -p "$project" "$@"
}

case $action in
  up)
    sha=$3 hold=${4:-0}
    [[ $sha =~ ^[0-9a-f]{40}$ ]] || fail 'use a full lowercase commit SHA'
    [[ $hold =~ ^(0|[1-9][0-9]{0,5})$ ]] && (( hold <= 120000 )) || fail 'hold must be 0 to 120000 milliseconds'
    [[ $(git -C "$here" cat-file -t "$sha" 2>/dev/null) == commit ]] || fail 'candidate commit is not in this checkout'
    if [[ $# == 5 ]]; then
      worker=$5
      [[ $worker =~ ^test/([a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(mts|mjs)$ ]] || fail 'worker test entry must be an .mts or .mjs under web/test/'
      [[ $(git -C "$here" cat-file -t "$sha:web/$worker" 2>/dev/null) == blob ]] || fail 'worker test entry is not in the candidate commit'
    fi
    volumes=$(docker_local volume ls --quiet --filter "label=com.docker.compose.project=$project")
    [[ -z $volumes ]] || fail 'run already exists; choose a fresh RUN'
    printf 'Candidate %s, isolated run %s. Clean up with: candidate.sh down %s\n' "$sha" "$run" "$run"
    repo=$(git -C "$here" rev-parse --show-toplevel)
    # The static name serializes checkout creation if two operators accidentally use the same RUN.
    git -C "$repo" archive "$sha" | compose run --rm --no-deps -T --interactive=true --name "$project-dependencies" dependencies sh -euc '
      test ! -e web
      tar -xf -
      cd web
      if ! command -v python3 >/dev/null || ! command -v g++ >/dev/null || ! command -v make >/dev/null; then
        apt-get update -qq
        apt-get install -y -qq --no-install-recommends python3 g++ make
      fi
      npm_config_nodedir=/usr/local npm ci --no-audit --no-fund
    '
    compose run --rm --no-deps -T build sh -euc '
      printf "%s\n" "$1" > .build-commit
      node node_modules/next/dist/bin/next build
      node scripts/check-fixture-route-artifact.mjs staging
    ' build "$sha"
    compose run --rm --no-deps -T app node --experimental-strip-types --input-type=module -e '
      import { getAuthDb } from "./lib/db/sqlite-store.ts"
      import { migrateAllSqlite } from "./lib/db/sqlite-migrations.ts"
      migrateAllSqlite(getAuthDb())
    '
    compose up -d --wait --wait-timeout 75 app
    compose exec -T -- app node ../ops/staging-variant-check.mjs http://127.0.0.1:3200 http://127.0.0.1:3200 "$sha"
    compose up -d --wait --wait-timeout 10 worker
    ;;
  status) compose ps --all ;;
  kill) compose kill --signal SIGKILL worker ;;
  start) compose start worker ;;
  inspect) compose run --rm --no-deps -T --interactive=true inspect node --disable-warning=ExperimentalWarning --input-type=module - "${3:-}" < "$here/candidate-inspect.mjs" ;;
  exec) compose exec -T -- app "${@:3}" ;;
  down) compose down --volumes --remove-orphans ;;
esac
