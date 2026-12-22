One script per issue check. Each gets BASE_URL and SHA; exit 0 only if the FEATURE works (not just that a page loads).
List the batch in a manifest (see example-batch.json) and pass it to prod-deploy as the `manifest` input.
A manifest entry may add `criteria` (`[{"id":"c1","revision":"..."}]`, from `node ops/acceptance/receipts.mjs`) so a passing check also writes per-criterion receipts with `run-batch.mjs --receipts-out`. See docs/PROCESS.md, Closing issues.
