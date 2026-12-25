---
name: full-send
description: Trigger this if the user says 'full send'. In dazl it runs the full-stop flow, which merges once the review passes.
---

> Vendored from [t3dotgg/tstack](https://github.com/t3dotgg/tstack) (MIT, see `../LICENSE-tstack`) and adapted for
> dazl. See `../README.md` for every change from upstream.

# Full Send (dazl: same as full-stop)

Upstream, "full send" takes a change all the way to a merged PR. In dazl it does the same: the crew reviews and merges
(`docs/PROCESS.md`), and the first mate is the final authority.

So treat "full send" exactly as "full stop": read the [full-stop](../full-stop/SKILL.md) skill and follow it (prove,
council review, file, babysit CI, then merge at the "Ready to merge" gate). Its proof permissions and dazl safety rules
apply unchanged. Tell the user in your report whether the PR merged.
