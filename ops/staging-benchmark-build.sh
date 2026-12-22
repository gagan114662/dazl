#!/usr/bin/env bash
set -euo pipefail

checkout=$(cd "${1:?checkout required}" && pwd -P)
commit=${2:?commit required}
output=${3:?new output directory required}
output=$(cd "$(dirname "$output")" && pwd -P)/$(basename "$output")
ops=$(cd "$(dirname "$0")" && pwd -P)
[[ "$commit" =~ ^[0-9a-f]{40}$ && $(git -C "$checkout" rev-parse HEAD) == "$commit" && ! -e "$output" ]] || {
  echo 'staging benchmark: checkout or output does not match the plan' >&2
  exit 2
}
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]] || {
  echo 'staging benchmark: build only on a GitHub-hosted runner' >&2
  exit 2
}

scratch=$(mktemp -d)
server=
trap 'if [[ -n "$server" ]]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi; rm -rf "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cd "$checkout/web"
public=https://staging.dazl.ai
env_file=$(find . -maxdepth 1 -name '.env*' -print -quit)
if [[ -n "$env_file" ]]; then
  echo 'staging benchmark: refusing checkout with a web/.env file' >&2
  exit 2
fi
env -i PATH="$PATH" HOME="$scratch" npm ci --no-audit --no-fund
env -i PATH="$PATH" HOME="$scratch" DAZL_ENV=staging PUBLIC_BASE_URL="$public" NEXT_TELEMETRY_DISABLED=1 npm run build
if [[ ! -f .build-commit || $(<.build-commit) != "$commit" ]]; then
  echo 'staging benchmark: missing or mismatched build commit stamp' >&2
  exit 1
fi
if [[ ! -s .next/BUILD_ID ]]; then
  echo 'staging benchmark: missing or empty Next build ID' >&2
  exit 1
fi
node scripts/check-fixture-route-artifact.mjs staging
rm -rf .next/cache
node "$ops/staging-benchmark-links.mjs" pack .
tar --hard-dereference --exclude='*.node' --exclude='*.so' --exclude='*.so.*' -czf "$scratch/staging-app.tgz" .next .build-commit
rm -rf .next .build-commit
tar -xzf "$scratch/staging-app.tgz"
node "$ops/staging-benchmark-links.mjs" restore .
echo 'staging benchmark: packaged staging build and restored runtime links'

port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
base=http://127.0.0.1:$port
master=$(node -p 'require("node:crypto").randomBytes(32).toString("base64")')
env -i PATH="$PATH" HOME="$scratch" NODE_ENV=production DAZL_ENV=staging PUBLIC_BASE_URL=$public \
  DB_PATH="$scratch/app.db" SITECRAWL_ENABLED=0 NEWS_SEARCH_ENABLED=0 NEXT_TELEMETRY_DISABLED=1 \
  SMOKE_MASTER_B64="$master" SMOKE_STRIPE_SK=sk_test_stagingbenchmark \
  SMOKE_STRIPE_WHSEC=whsec_stagingbenchmark STRIPE_PRICE_PRO=price_stagingbenchmark \
  NODE_OPTIONS="--experimental-strip-types --import $PWD/test/helpers/net-fence.ts --import $PWD/test/smoke/stripe-test-env.mjs" \
  node node_modules/next/dist/bin/next start -H 127.0.0.1 -p "$port" > "$scratch/server.log" 2>&1 &
server=$!
boot_failed() {
  printf 'staging benchmark: %s\n' "$1" >&2
  if [[ -f "$scratch/server.log" ]]; then tail -n 40 "$scratch/server.log" >&2; fi
  exit 1
}
for ((i=0;i<60;i++)); do
  if curl --silent --fail --max-time 2 "$base/api/ready" >/dev/null; then break; fi
  if ! kill -0 "$server" 2>/dev/null; then
    boot_failed 'fenced server exited before readiness'
  fi
  sleep 1
done
if ! curl --silent --fail --max-time 2 "$base/api/ready" >/dev/null; then
  boot_failed 'fenced server did not become ready'
fi
node "$ops/health-smoke.mjs" "$base" "$commit" || boot_failed 'fenced server failed the health and commit check'
node "$ops/staging-variant-check.mjs" "$base" "$public" "$commit" || boot_failed 'fenced server failed the staging variant check'

mkdir "$output"
mv "$scratch/staging-app.tgz" "$output/"
(cd "$output" && sha256sum staging-app.tgz > staging-app.tgz.sha256)
