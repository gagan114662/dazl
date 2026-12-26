# dazl: notes for Claude Code

**Repository rules: read [`AGENTS.md`](AGENTS.md) before starting.**

**Read `docs/NEVER-AGAIN.md` first, every session:** the mistakes we never repeat, their rules and the gates that enforce them.

Read `docs/PROCESS.md`, `docs/STATUS.md` and `docs/DECISIONS.md` first: roles, the current queue and the product
decisions. Agents that did not write a change review it; the lead agent merges
and deploys (`AGENTS.md`, "Shipping without waiting"). Instinct is no longer part of dazl.

Before reporting a PR as ready, run full-stop (one reviewer + babysit CI). The lead agent then starts the
review that counts on the final head: the council (opus/sonnet/haiku reviewers), or one reviewer where `AGENTS.md` allows it.

- **Default flow: `full-stop`** (`.claude/skills/full-stop`): prove, review with `sol-loop`, file, babysit CI, then
  stop with the PR open and unmerged for the lead agent. `full-send` never merges in this repo; it runs the same flow.
- Skills are in `.claude/skills` (vendored from t3dotgg/tstack, MIT; changes listed in its `README.md`). The
  reviewer agents are in `.claude/agents`.
- Report every PR with its exact head SHA, the test commands and their output, and what is not verified.
- Never use a closing keyword (`Closes`/`Fixes`/`Resolves #N`): write `Refs #N`. The lead agent or the owner closes
  issues after deploy + live proof (`docs/PROCESS.md` § "Closing issues").
