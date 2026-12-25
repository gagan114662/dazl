# dazl: notes for Claude Code

**Repository rules: read [`AGENTS.md`](AGENTS.md) before starting.**

**Read `docs/NEVER-AGAIN.md` first, every session:** the mistakes we never repeat, their rules and the gates that enforce them.

Read `docs/PROCESS.md`, `docs/STATUS.md` and `docs/DECISIONS.md` first: roles, the current queue and the product
decisions. The crew reviews every change and merges it; the first mate is the final authority to merge and deploy.

Before reporting a PR as ready, run full-stop (council review with the opus/sonnet/haiku reviewers + babysit CI).

- **Default flow: `full-stop`** (`.claude/skills/full-stop`): prove, review with the `council`, file, babysit CI, then
  merge once the crew's review passes and CI is green. Billing, database changes, mail to real people, deleting data
  and spending go to the owner first. `full-send` runs the same flow.
- Skills are in `.claude/skills` (vendored from t3dotgg/tstack, MIT; changes listed in its `README.md`). The
  reviewer agents are in `.claude/agents`.
- Report every PR with its exact head SHA, the test commands and their output, and what is not verified.
- Never use a closing keyword (`Closes`/`Fixes`/`Resolves #N`): write `Refs #N`. The owner closes
  issues after deploy + live proof (`docs/PROCESS.md` § "Closing issues").
