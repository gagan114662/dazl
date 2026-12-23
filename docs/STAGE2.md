# Stage 2: filling a search's gaps with a Claude Code worker

Stage 1 lists the companies that fit a search. Stage 2 sends the best ones (8 of the first 50 that have their own website,
never more than 10) to a Claude Code run on the search host, which looks for a dated reason, a named person and that
person's email. The app shows a field only after reading the cited page itself and finding it there. It saves no lead and
sends nothing. It is **off** unless configured, and no screen calls it yet.

## Turn it on (internal test accounts only)

The worker runs on the operator's Claude subscription. Do not add a customer's account: customers need API keys, and that
path is not built.

On the search host, signed in with `claude auth login`, with passwordless `sudo` for `systemd-run` and `systemctl stop`:

    DAZL_STAGE2_TOKEN=<at least 24 random characters> python3 ops/agent_worker.py    # 127.0.0.1:48905

Keep `ops/agent_reader_mcp.py` beside it. No installer or unit is shipped. In the app, with a tunnel to that port:

    DAZL_STAGE2=1
    DAZL_STAGE2_URL=http://127.0.0.1:<tunnelled port>
    DAZL_STAGE2_TOKEN=<the same token>
    DAZL_STAGE2_TEST_USERS=<account id>,<account id>

`POST /api/scan/companies/enrich {"job_id": …}` starts it for a finished search; `GET …?job_id=…` reads it.

## Limits

| Per search | Default | Hard ceiling | Worker setting |
| --- | --- | --- | --- |
| Spend (Claude Code's own estimate) | US$1.50 | US$5 | `DAZL_STAGE2_MAX_USD` |
| Turns | 40 | 60 | `DAZL_STAGE2_MAX_TURNS` |
| Time | 600 s | 600 s | `DAZL_STAGE2_MAX_SECONDS` |

A search is run once, even if the run fails. One run at a time; a second search is told the worker is busy. The agent's tools
are web search and `read_page`, in a sandbox with no home directory and no private network.

With `DAZL_AGENT_SANDBOX=1` in the worker's environment the agent also has `terminal` and `run_python`, for sources that fail
or will not read. They need Docker and the image on the search host, and their commands are logged beside the trace as
`<search key>.sandbox.jsonl` ([ops/AGENT_SANDBOX.md](../ops/AGENT_SANDBOX.md)).

## Where the agent failed: run traces

One JSONL file for each search, on the search host:

    ~/.local/state/dazl-stage2/traces/<sha256 of the account id>/<sha256 of account id, newline, search id>.jsonl

(`DAZL_STAGE2_STATE` moves `~/.local/state/dazl-stage2`.) Lines:

| `type` | Holds |
| --- | --- |
| `run_start` | caps, ids of the companies sent |
| `turn` | tokens of one model turn (input, output, cache read, cache write) |
| `tool` | `tool`, `args`, `error` (null when it worked), `ms` |
| `run_end` | `state`, `reason`, `detail`, turns, estimated cost, total tokens, `ms` |

Every line has `at` (Unix seconds). Tokens belong to a model turn, which may make several calls, so they are not split per
tool. `ms` is the time between the call and its result as the worker saw them. A run cut by a restart has no `run_end`.
`read_page` and search results are not copied. The worker's own token, the Claude token, bearer values, URL passwords and
key-like URL parameters are blanked.

All failed calls, all accounts:

    cd ~/.local/state/dazl-stage2/traces && grep -r '"type": "tool"' . | grep -v '"error": null'

Each account has its own folder (0700, files 0600), so one account's traces can be read, handed over or removed alone. All
are owned by the worker's user: that user and root can read every folder. No app route serves them. Nothing deletes them,
including account deletion.

A claim the app could not prove is not in the trace. What the run claimed is in `~/.local/state/dazl-stage2/<search key>.json`;
the app logs `stage2_done` with how many companies were asked and proven.
