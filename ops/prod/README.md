# ops/prod: the production deploy scripts

These are the files the dazl.ai box runs. They are copies of what is installed in `/usr/local/lib/dazl-prod/`, taken byte
for byte, so what runs is a reviewed file in this repository (NEVER-AGAIN #1, #2; #1140).

| file | what it is |
| --- | --- |
| `deploy-prod.sh` | the **v2** deploy (blue/green on :3104/:3105, systemd units `dazl-prod@<port>`, rollback, `--stop-port`, `--status`). Run as root by the ops door. Never builds on the box. |
| `run-release.sh` | `ExecStart` of `dazl-prod@<port>.service`: loads the release env and runs `next start` directly. |
| `pull-release.sh` | downloads and verifies the prebuilt build that GitHub made (size, sha256, `.build-commit`) and unpacks it. |
| `dazl-prod@.service` | the systemd unit template behind `dazl-prod@<port>`: the app user (never root), `Restart=on-failure`, enabled at boot by the deploy. See "Supervised process (#1083)" below. |
| `check-pages.py`, `check-hydration.mjs` | run by `deploy-prod.sh` on the new release before and after the switch: the sign-up pages and their bundles load, and the forms hydrate (#1116). |
| `check-installed.sh` | read-only: compares the installed copies (and, on the box, the installed unit template) with these, by sha256. Exit 1 and the file's name when one differs or is missing. |
| `prebuilt-manifest.mjs` | builds the manifest the prebuilt workflow publishes. |
| `legacy-v1/deploy-prod.sh` | the old v1 script from #1061. **Not what runs on the box. Never install it**: it refuses to run unless a test sets a variable. Kept only so `test_prod_prebuilt.py` can exercise `pull-release.sh` end to end. |

**Changing a deploy script:** edit it here, review the diff, install it on the box, copy the installed file back, and update
`PINNED` in `test_prod_v2.py`. `check-installed.sh` on the box then prints `installed = repo` for all five.

**New-host provisioning:** before using the workflow fallback `sudo /usr/local/lib/dazl-prod/deploy-prod.sh`, provision the reviewed deploy script and its four siblings (`pull-release.sh`, `run-release.sh`, `check-pages.py`, `check-hydration.mjs`) in `/usr/local/lib/dazl-prod`, owned by root and not writable by the deploy account. Run `ops/prod/check-installed.sh` from the reviewed checkout to verify all five. The run environment is managed separately; do not overwrite it when installing scripts or pulling a release.

## The live port, old releases and `dazl-current`

- **The old home page's bridge is gone (Dec 2026).** The home page is this app's own page (`web/app/page.tsx`), so
  `dazl-next-compat` on :3110 carries nothing, and `deploy-prod.sh` no longer asks it after a switch or a rollback.
  `check-bridge.py` was removed; delete it from `/usr/local/lib/dazl-prod` when installing this. `--bridge-check=...`
  is still accepted (the deploy workflow and the deploy key's forced command pass it) and ignored, after a check that its
  value is `fatal`, `warn` or `off`. The forced command passes everything after the script's path as one argument
  (`"--bridge-check=warn <sha>"`); the script splits exactly that shape and leaves any other single argument as it came.
- **One source of truth for "which port is live":** the `reverse_proxy localhost:<port>` line of the `dazl.ai, www.dazl.ai`
  block in `/etc/caddy/Caddyfile`. `deploy-prod.sh` reads and rewrites it (`live_port`, `switch_caddy`, by moving a new
  file over the old one). `caddy_port_of` takes the first line of the block that itself starts with
  `reverse_proxy localhost:`, so a commented-out copy placed first is passed over; `caddy-live-port-vectors.json` holds
  the cases and `test_prod_v2.py` pins its sha256.
- **Old releases are pruned to the live and rollback slots.** Step 10 keeps the new release and the one it replaced, and a
  release named in `/etc/dazl-prod/ports/<port>.conf` only while that port's unit is still running. Everything else under
  the release root that the app user owns and no listener runs from is removed (`PROD_PRUNE=0` turns it off).
- **`/home/ubuntu/dazl-current`** points at the release dazl.ai serves, after every deploy and every `--rollback`. A link
  left pointing at a deleted folder is removed rather than kept.
- **A search already running when a deploy happens** stays with the old release, which keeps running as the rollback
  target: its status, outcome and leads are rows in the one database both releases share, so the new release serves them.
  If the old release is stopped under a running search (`--stop-port`, or the next deploy freeing that port), on SIGTERM
  the old process either hands the job back (`pending`, to run again from the beginning) or ends it `failed`:
  `accounting_uncertain` when a paid call was in flight (its hold is kept), `timeout` on its third attempt
  (`requeueInFlightForShutdown`, `web/lib/scan/runner.ts`). After a kill the row stays `running` until its lease is about
  195 s old and is then reaped with the same outcomes (`reapStaleRunningJobs`, `web/lib/scan/store.ts`). So: do not stop
  the old port while `scan_jobs` has a `pending` or `running` row unless that is accepted.
- **Exit status of `--rollback`:** 0 done; 1 refused or failed (dazl.ai is where it was).

## Supervised process (#1083)

Production runs as `dazl-prod@<port>.service` (ports 3104 and 3105, blue/green): the app user, `Restart=on-failure`,
logs in the journal. Nobody starts it by hand: `deploy-prod.sh` writes `/etc/dazl-prod/ports/<port>.conf`, starts the
spare port's instance, switches Caddy, then enables the live instance at boot and disables the other.

**A live slot outside the pair.** When Caddy points dazl.ai at another 31xx port (a release started by hand, such as
`dazl-prod@3181`), the deploy adopts it instead of refusing: it checks that the port's listener is `dazl-prod@<port>` or
runs from a `dazl-<sha8>-prod/web` release, rewrites `prod-state` from what is live (no rollback target yet, the live
commit and port), and deploys to a pair port nothing listens on (3104 first). It never takes a pair port that is in use;
when both are, it stops with nothing done and `--stop-port` frees one. The adopted slot keeps running as the rollback
target: `--rollback` switches back to it, `--status` lists it, `--stop-port <port>` stops it once it is the recorded
rollback port, and it is disabled at boot (not stopped) when the new release is enabled. A live port that is not 31xx,
or not a dazl release, is still refused.

**Install once (on the box, as root, from a reviewed checkout of this repository):**

```bash
systemctl cat 'dazl-prod@.service'   # a unit already there? diff it with ops/prod/dazl-prod@.service and settle the difference in review first
install -o root -g root -m 644 'ops/prod/dazl-prod@.service' /etc/systemd/system/
systemctl daemon-reload
ops/prod/check-installed.sh          # every script and the unit template: "installed = repo"
```

**Move from a hand-started process, with no downtime:** the deploy never stops the port Caddy points at, so deploying
the commit that is already live starts the same release under systemd on the spare port and switches to it only after
it answers.

```bash
/usr/local/lib/dazl-prod/deploy-prod.sh --status                   # the live port, and unit=inactive for a hand-started process
curl -s https://dazl.ai/api/health                                 # "commit": the 40-hex sha that is live now
/usr/local/lib/dazl-prod/deploy-prod.sh <that sha>                 # same release on the spare port, as dazl-prod@<spare>; Caddy switches after the smoke checks
/usr/local/lib/dazl-prod/deploy-prod.sh --status                   # live port: unit=active enabled=enabled
ps -o user= -p "$(systemctl show -p MainPID --value 'dazl-prod@<new port>.service')"   # the app user, not root
/usr/local/lib/dazl-prod/deploy-prod.sh --stop-port <old port>     # later: stops the hand-started process (refused while Caddy points at it)
```

Until the last command the old process keeps running, so `deploy-prod.sh --rollback` still works. Proof that it is
supervised: `systemctl kill -s KILL 'dazl-prod@<live port>.service'`, then `https://dazl.ai/api/health` answers again
within seconds and `systemctl show -p NRestarts 'dazl-prod@<live port>.service'` has gone up by one. A reboot test
belongs in a maintenance window.

Not covered by this unit (still open on #1083): binding to loopback only (`run-release.sh` starts `next start` without
`-H`) and filesystem sandboxing (`ProtectSystem`).

**What the tests cannot run:** v2's happy path (the blue/green switch) needs the real host: systemd, `ss`, `/proc` cgroups, Caddy,
and a guard that reads the real `/etc/caddy/Caddyfile`. `test_prod_v2.py` runs the refusals v2 makes before it changes anything.
