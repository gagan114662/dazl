# Benchmark

The one measure of progress: how many good leads a real request returns.

- `prompts.json`: 16 core prompts followed by 6 supplemental prompts. The launch bar uses the original 16. 12 open web (8 countries, 7 non-tech industries; hiring, funding, new leadership, expansion) and 4 LinkedIn.
- `results/`: one table per run. Tables hold counts only. The repo is public, so lead and contact data are never committed here.

## Run

```
cd web && npm run bench                 # plan all 22, at most US$1 each
cd web && npm run bench -- --cases toronto-dental-expanding,london-fintech-funding
cd web && npm run bench -- --dry        # no network, checks the plan and login
```

It runs every prompt through the real scan path (`createQueryJob -> runJob`) on a throwaway in-memory store, with real search and model calls. The default uses the local Codex CLI signed into ChatGPT, Python 3 for the existing response schemas, and Codex web search. No provider keys, remote gateway, paid enrichment or API fallback. Use a trusted checkout on your own machine. A dry run checks login and schemas only. A failed turn stops the run. The JSON report names this mode `codex-cli`. Compare only runs made in the same mode. Subscription limits apply.

The optional `--luna` flag selects `gpt-6-luna` for a signed-in local CLI that supports it. Each prompt has its own ceiling of 600 CLI turns across model and search requests (`--turns` changes it) and 20 minutes (`--timeout`). A plan turn is booked at US$0, so the app's spending cap cannot end a search; a CLI run therefore searches narrower than the product: 6 planned and 15 total queries, 12 companies accepted and 8 confirmed. Each can be changed with its `DAZL_SEARCH_*` setting, and the JSON report records them. A single search turn may contain several queries. Keep the generated JSON private and check the case status, CLI reason, turn counts and spend receipts together. A settled US$0 ledger still consumes subscription capacity.

`npm run bench -- --claude` runs the same plan through Claude Code (`claude -p`) on a claude.ai subscription. It refuses to start on any other login, passes no API key or endpoint to the CLI, gives a model turn no tools and a search turn web search only, and stops at the plan's limit or after the first turn that reports paid extra usage. The report names the mode (`claude-cli`), the fixed model, its effort and the CLI version. Claude Code's search uses a smaller helper model, listed in the JSON report. `list_price_equivalent_usd` is what the tokens would cost on the API; nothing is charged and it is not in the spend ledger. Set `DAZL_BENCH_CLAUDE_CLI` when `claude` is not on PATH.

For matched runs, pin both app revisions, the same QA transport and schemas, the CLI version, model, timeouts and discovery limits. Use separate workspaces and output directories. If a case stops, retain it as incomplete. Resolve billing uncertainty and inspect refusals before any further dispatch. Never combine a partial row with a later attempt.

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
