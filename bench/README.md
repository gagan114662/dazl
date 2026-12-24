# Benchmark

The one measure of progress: how many good leads a real request returns.

- `prompts.json`: 16 core prompts followed by 6 supplemental prompts. The launch bar uses the original 16. 12 open web (8 countries, 7 non-tech industries; hiring, funding, new leadership, expansion) and 4 LinkedIn.
- `results/`: one table per run. Tables hold counts only. The repo is public, so lead and contact data are never committed here.

## Run

```
cd web && npm run bench                 # plan all 22, at most US$1 each
cd web && npm run bench -- --cases toronto-dental-expanding,london-fintech-funding
cd web && npm run bench -- --dry        # Codex: checks the plan and local login status
cd web && npm run bench -- --claude --dry # Claude: checks login with one model reply; no benchmark cases
```

It runs every prompt through the real scan path (`createQueryJob -> runJob`) on a throwaway in-memory store, with real search and model calls. The default uses the local Codex CLI signed into ChatGPT, Python 3 for the existing response schemas, and Codex web search. No provider keys, remote gateway, paid enrichment or API fallback. Use a trusted checkout on your own machine. A Codex dry run checks local login status and schemas only. A failed turn stops the run. The JSON report names this mode `codex-cli`. Compare only runs made in the same mode. Subscription limits apply.

On a machine that keeps the ChatGPT login under a separate user, as the buyer gateway does (`ops/BUYER_GATEWAY.md`), `codex login status` reads `Not logged in` for you and the bench refuses to start. Give the bench the gateway's command instead of signing in again: `DAZL_CODEX_COMMAND='sudo -n -H -u dazl-codex codex' npm run bench -- --dry`. The bench then starts Codex that way for the login check and every turn. The command is split on spaces and never run through a shell. Each turn's folder holds only the response schema, which that user is allowed to read; the prompt goes on standard input.

The optional `--luna` flag selects `gpt-6-luna` for a signed-in local CLI that supports it. Each case may use at most 100 CLI turns across model and search requests, and the next case starts again at zero. A case may take ten minutes in `--codex` and `--claude` (five otherwise, or `--timeout` seconds), since one company's research on a subscription can outlast five. A single search turn may contain several queries. A subscription answer costs a search nothing, so its spending limit cannot end it: on a subscription the search takes on a company only while that company's research fits its question allowance (`DAZL_SEARCH_FLAT_PLAN_QUESTIONS`; the benchmark sets 36 when it is unset, and the app applies no allowance without it), finishes every company it started and ends as it ends at its company limit. The run stops at the first case that does not finish. Keep the generated JSON private and check the case status, CLI reason, turn counts and spend receipts together. A settled US$0 ledger still consumes subscription capacity.

`npm run bench -- --claude` runs the same plan through Claude Code (`claude -p`) on a claude.ai subscription. It refuses to start on any other login, passes no API key or endpoint to the CLI, gives a model turn no tools and a search turn web search only, and stops at the plan's limit or after the first turn that reports paid extra usage. The report names the mode (`claude-cli`), the fixed model, its effort and the CLI version. Claude Code's search uses a smaller helper model, listed in the JSON report. `list_price_equivalent_usd` is what the tokens would cost on the API; nothing is charged and it is not in the spend ledger. Set `DAZL_BENCH_CLAUDE_CLI` when `claude` is not on PATH.

Claude dry mode uses one short prompt with no tools or search because cached login status can outlive a subscription sign-in. It checks the reply before printing the plan. If Claude Code reports that the login expired, run `claude auth login`, then retry the dry check. Other failures stop the check without labelling the login expired. The reply consumes subscription allowance; turn off paid extra usage before running it.

For matched runs, pin both app revisions, the same QA transport and schemas, the CLI version, model, timeouts and discovery limits. Use separate workspaces and output directories. If a case stops, retain it as incomplete. Resolve billing uncertainty and inspect refusals before any further dispatch. Never combine a partial row with a later attempt.

## Matched staging runs

Dispatch **staging-benchmark** in GitHub Actions on a reviewed tooling ref, with `benchmark_base` and `benchmark_candidate` set to the full SHAs from the matched run plan:

- **Before merge:** Use `benchmark_mode=open-pr` (the default) and set `benchmark_pull` to the open pull request number. The workflow refuses to build if either pin no longer matches current `main` or the pull request head.
- **After merge:** Use `benchmark_mode=main-history` without `benchmark_pull`. Use the landed commit on `main` as the candidate, not the pre-merge pull request head. To measure that one change, use the landed commit's first parent as the baseline. Both pins must be on the first-parent history of `main`, with the baseline older than the candidate. A later update to `main` does not replace either pin.

The automatic pull request rehearsal runs both builds without searches when the pull request changes `.github/workflows/staging-benchmark.yml`, `ops/staging-benchmark*` or `web/scripts/staging-benchmark.mts`. A newer rehearsal for the same pull request cancels the previous one. The workflow boots both real staging variants under the network fence, verifies the commit and staging markers, and uploads separate artifacts. Next runtime links are recorded and restored against the installed dependencies rather than carrying the workflow runner's native files to the benchmark machine. These results are not release evidence. The workflow does not publish to shared staging or deploy anything.

On an authorized Linux server or Mac, fetch both Git commits and download the two artifacts from the same successful run into separate directories. Never use the dazl production and staging box (the command refuses where its paths exist) or CI. Use only a reviewed workflow and reviewed commits: the machine runs code from both. From the tooling checkout, with `npm ci` already run in `web/` and Claude Code signed in to the owner’s Claude subscription (`claude auth status` shows the claude.ai sign-in, not an API key) with paid extra usage off, run the case IDs from the matched run plan. Codex and a provider API key are not needed:

```sh
node --experimental-strip-types --no-warnings web/scripts/staging-benchmark.mts \
  "$BASE_SHA" "$CANDIDATE_SHA" "$BASE_ARTIFACT" "$CANDIDATE_ARTIFACT" toronto-dental-expanding
```

The command takes a comma-separated case list; one case on both sides is a proof run, not the launch table. It checks each artifact’s checksum and revision, installs that commit’s runtime dependencies without rebuilding it, and submits each scan to the booted staging app. Each case uses a new local database and a private subscription link to the same Claude Code adapter as the local benchmark, except that a failed turn is never retried. It checks the sign-in before reading either artifact and refuses an API-key sign-in. It uses no provider API key and does not change shared staging. The output is JSON lines with the exact revisions, settings, counts and spend evidence. `INCOMPLETE`, a missing terminal receipt or any nonzero exit is not a successful pair; do not retry an uncertain call without reconciliation. The local `npm run bench` mode is not staging evidence.

## Personal ChatGPT QA

Use `npm run bench -- --chatgpt --dry` with the private Codex gateway and search service configured through `HERMES_GATEWAY_URL`, `DAZL_HERMES_GATEWAY_TOKEN` and `HERMES_SEARCH_URL`. Remove `--dry` only for an authorized run. No Anthropic or TinyFish key is required in this mode. The gateway must advertise Codex support. The runner refuses paid contact passes and uses one isolated test workspace at a time. Never point customer traffic at the operator's subscription.

Use `--json` to keep per-case ledger counts. An unsettled run writes JSON automatically and stops. A null cost requires reconciliation even when the settled subtotal is zero.

## Columns

`cand` candidates found, `leads` listed, `ready` companies the product shows as ready, `domain%`, `named%`, `dated%` (a proven event day with a source URL), `secs`, `usd`.

## Rule

Every PR posts the table before and after its change. A PR that does not move the numbers or protect them does not merge. The only exceptions are launch-safety work (backups, alerts, isolation).

## Launch bar

- At least 5 ready on at least 13 of 16 prompts.
- At least 70% named and 100% dated among shown leads.
- Under US$1 per prompt.
