#!/usr/bin/env bash
# #1393: the switched-off second lead engine is deleted from the release that is live.
set -euo pipefail
node ops/health-smoke.mjs "$BASE_URL" "$SHA" 30000 || { echo "FAIL: $BASE_URL is not healthy on $SHA"; exit 1; }
if [ -d web/lib/research ] || [ -n "$(git ls-tree -r --name-only "$SHA" -- web/lib/research 2>/dev/null | head -1)" ]; then echo "web/lib/research is still in $SHA"; exit 1; fi
echo "live commit $SHA carries no web/lib/research"
