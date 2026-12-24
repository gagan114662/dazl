# The agent's disposable sandbox (#2591 row 8)

Terminal and Python for the stage-2 agent, for when a source fails or a page will not read. **Off unless
`DAZL_AGENT_SANDBOX=1`.** Nothing in the app or in any deploy script turns it on or calls it yet.

## Parts

| File | Runs | Does |
|---|---|---|
| `agent_sandbox.py` | in the worker, outside the agent | starts, drives, logs and destroys the containers |
| `agent_sandbox_mcp.py` | inside the agent's unit | the `terminal` and `run_python` tools; only forwards text over one Unix socket |
| `agent-sandbox.Dockerfile` | build once | the image (`docker build -t dazl-agent-sandbox -f ops/agent-sandbox.Dockerfile ops/`) |

The agent's process holds a model token. So its own shell stays off, and it never gets the Docker socket (which is root on
the host).

## Limits

- Per run: 512 MB, no swap, 1 CPU, 128 processes, 256 MB of `/scratch` (counted in the memory), 10 minutes, 60 commands.
- Per command: 60 seconds, 14,000 bytes each of stdout and stderr, 60,000 characters of code.
- uid 65534, no capability, no-new-privileges, read-only root, Docker's default seccomp and AppArmor, no mount, no
  environment of ours.
- Out: DNS to 1.1.1.1 and 9.9.9.9, and TCP 80/443 to public addresses. Refused: private, loopback, link-local, metadata,
  this host's addresses, production's (`DAZL_AGENT_SANDBOX_DENY`, default `dazl.ai`), every other port, IPv6.

## Log

One JSONL file per run, mode 0600: `start`, `command`, `result`, `end`. Commands and results are kept whole up to the limits
above. Tokens, keys, URL passwords and the worker's own secret values are replaced with `[redacted]`. The patterns cannot
know every secret a public page might print.

## Wiring into the stage-2 worker (not done here)

The worker is not on `main` yet. When it is:

1. Wrap the run: `with agent_sandbox.tools(job['key'], trace.path.with_suffix('.sandbox.jsonl')) as wired:`
2. When `wired` is not `None`, add to the unit `BindReadOnlyPaths={wired['server']}:/run/agent/sandbox_mcp.py` and
   `BindPaths={wired['socket']}:/run/agent/sandbox.sock`.
3. Add to `--mcp-config`:
   `"sandbox": {"command": "/usr/bin/python3", "args": ["/run/agent/sandbox_mcp.py"], "env": {"DAZL_SANDBOX_SOCKET": "/run/agent/sandbox.sock"}}`
4. Add `wired['allowed_tools']` to `--allowedTools`. Keep `Bash` out of `--tools`.

The worker's prompt says the agent has no shell; update it in the same change.

## Tests

```
python3 ops/test_agent_sandbox.py                                              # no Docker: what CI runs
DAZL_SANDBOX_TESTS=1 python3 ops/test_agent_sandbox.py                         # escape and lifetime tests, Docker host
DAZL_SANDBOX_TESTS=1 DAZL_SANDBOX_NAIVE=1 python3 ops/test_agent_sandbox.py Escapes   # plain docker run: must fail
```

## What this does not cover

- A container is not a VM: a kernel flaw could cross it. gVisor or a microVM would narrow that.
- Code can send what the agent knows (the request and the company list) to a public web server or through DNS. It has
  nothing else to send.
- The site sees this host's address. The tool description tells the agent to treat a refusal as final; the network cannot
  tell a polite request from an impolite one.
- The container's writable space is memory only; there is no separate disk quota because there is no writable disk.

## Why not the Hermes Docker terminal backend

The stage-2 agent is Claude Code, not Hermes. Hermes' backend also bind-mounts its skills, cache and declared credential
files into the container, adds capabilities back, and leaves the root filesystem writable by default, which this sandbox
must not do.
