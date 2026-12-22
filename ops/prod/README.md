# ops/prod: the production deploy scripts

These are the scripts a release runs on the dazl.ai box. Only two files are installed by hand, in `/usr/local/lib/dazl-prod/`:
`deploy-prod.sh` (a copy of `ops/release/installer.sh`) and `run-release.sh`. The installer takes the commit it is given,
refuses one that is not on `main`, unpacks that commit's `ops/` folder under `/usr/local/lib/dazl-release/<sha>/` and runs
that release's own `ops/prod/deploy-prod.sh` from there (NEVER-AGAIN #1, #2; #1140). Every other file in this folder
travels with the release it deploys.

| file | what it is |
| --- | --- |
| `deploy-prod.sh` | the **v2** deploy (blue/green on :3104/:3105, systemd units `dazl-prod@<port>`, rollback, `--stop-port`, `--status`). Run as root by the ops door. Never builds on the box. |
| `run-release.sh` | `ExecStart` of `dazl-prod@<port>.service`: loads the release env and runs `next start` directly. |
| `pull-release.sh` | downloads and verifies the prebuilt build that GitHub made (size, sha256, `.build-commit`) and unpacks it. |
| `dazl-prod@.service` | the systemd unit template behind `dazl-prod@<port>`: the app user `dazl-prod` (no shell, no sudo), `Restart=always`, enabled at boot by the deploy. See "Supervised process (#1083)" below. |
| `check-pages.py`, `check-hydration.mjs` | run by `deploy-prod.sh` on the new release before and after the switch: the sign-up pages and their bundles load, and the forms hydrate (#1116). |
| `check-bridge.py` | run by `deploy-prod.sh` after the switch and after a rollback: asks the home page's bridge which release its searches reach. See "The home page's bridge" below. |
| `check-installed.sh` | read-only: compares the installed copies (and, on the box, the installed unit template) with these, by sha256. Exit 1 and the file's name when one differs or is missing. |
| `prebuilt-manifest.mjs` | builds the manifest the prebuilt workflow publishes. |
| `legacy-v1/deploy-prod.sh` | the old v1 script from #1061. **Not what runs on the box. Never install it**: it refuses to run unless a test sets a variable. Kept only so `test_prod_prebuilt.py` can exercise `pull-release.sh` end to end. |

**Inventory check (#1191).** Run `check-installed.sh` from the reviewed checkout. Only the two hand-installed files
belong in the deploy directory. Even a hidden file, stale backup, link, cache or test harness fails the check. Keep
the checker, test tools and saved copies outside it. If an unexpected entry appears, review its ownership and callers
before moving it to protected storage outside the runtime path. The checker lists the discrepancy without changing
the host. The shared systemd directory is checked only for the template named here.

**Changing a deploy script:** edit it here and merge it to `main`. The next release runs it, first on staging
(`--staging <sha>`: syntax check of the prod scripts, then the release's staging scripts and the acceptance checks) and
then on dazl.ai. Only a change to `ops/release/installer.sh` or `run-release.sh` needs a hand install (below), and
`PINNED` in `test_prod_v2.py` names their sha256.

**Installing and rolling back the installer (the one root step):** one pinned procedure, in
[`web/docs/DEPLOY.md`](../../web/docs/DEPLOY.md#install-the-release-installer-the-one-step-that-needs-root). It installs the installer
(as `deploy-prod.sh`), `run-release.sh`, the unit and the staging scripts, and says how to put every replaced file back.
`ops/prod/check-installed.sh` verifies the two files in `/usr/local/lib/dazl-prod`. Each release then runs as `deploy-prod.sh --staging <sha> --checks=<batch file>`, the checks, `deploy-prod.sh --staged <sha> --checks=<batch file> --attempt=<id the staging step printed>` and `deploy-prod.sh <sha> --checks=<batch file> --attempt=<id>`; the workflow does this. The run environment is managed separately;
do not overwrite it when installing scripts or pulling a release.

## The home page's bridge (GetFoolish/dazl-qa#49)

The home page (repo `GetFoolish/dazl-next`, unit `dazl-next-compat` on `127.0.0.1:3110`) carries a visitor's search into
this app on loopback, not through Caddy. It used to have one app port fixed in its unit file, so after every deploy it
kept sending searches to the previous release, which the deploy leaves running as the rollback target.

- **Old releases are pruned to the live and rollback slots.** Step 10 keeps the new release and the one it replaced, and a
  release named in `/etc/dazl-prod/ports/<port>.conf` only while that port's unit is still running. Everything else under
  the release root that the app user owns and no listener runs from is removed (`PROD_PRUNE=0` turns it off).
- **`/home/ubuntu/dazl-current`** points at the release dazl.ai serves, after every deploy and every `--rollback`. A link
  left pointing at a deleted folder is removed rather than kept.
- **One source of truth for "which port is live":** the `reverse_proxy localhost:<port>` line of the `dazl.ai, www.dazl.ai`
  block in `/etc/caddy/Caddyfile`. `deploy-prod.sh` reads and rewrites it (`live_port`, `switch_caddy`, by moving a new
  file over the old one); the bridge reads the same line with the same pattern for every request. Nothing else records
  the live port, and the deploy does not restart or reconfigure the bridge.
- **Verified after every switch:** `check-bridge.py` asks the bridge (`GET /live-app` on loopback) which port and commit a
  search would reach, right after the switch and again after the stability window. Anything but the new release is the
  auto-rollback, like a failed public smoke. `--rollback` asks the same after it has switched and recorded the rollback;
  it is never undone for the bridge, but it ends non-zero and says so. `--status` prints what the bridge reaches.
- **A search already running when a deploy happens** stays with the old release, which keeps running as the rollback
  target: its status, outcome and leads are rows in the one database both releases share, so the new release (and the
  bridge, which now asks the new release) serves them. If the old release is stopped under a running search
  (`--stop-port`, or the next deploy freeing that port), on SIGTERM the old process either hands the job back
  (`pending`, to run again from the beginning) or ends it `failed`: `accounting_uncertain` when a paid call was in
  flight (its hold is kept), `timeout` on its third attempt (`requeueInFlightForShutdown`, `web/lib/scan/runner.ts`).
  After a kill the row stays `running` until its lease is about 195 s old and is then reaped with the same outcomes
  (`reapStaleRunningJobs`, `web/lib/scan/store.ts`). Neither a handed-back job nor the reap happens by itself: there
  is no timer. They wait for the next thing that kicks the runner on a running release: another search starting, or
  an ordinary status poll from the app's own pages. The home page polls with `readonly=1`, which does neither, so a
  home-page search stopped this way can sit unfinished until then. So: do not stop the old port while `scan_jobs`
  has a `pending` or `running` row unless that is accepted.
- **A box with no bridge is not asked (Dec 2026).** dazl.ai/ is now this app's own landing page, served through Caddy and
  checked by the public smoke, so a box may have no `dazl-next-compat` at all. When systemd has never heard of the unit
  (`LoadState=not-found`; `PROD_BRIDGE_UNIT` names another) **and** nothing listens on the bridge's port, the check logs
  `NOT CHECKED: this box has no home-page bridge ...` and passes, and `--status` says `none on this box`. An installed unit
  that is stopped, failed or masked, or anything listening on the port, is still asked and still fatal: this is not `warn`.
  If `ss` itself fails, the port cannot be called free, so the bridge is asked (fail closed).
  **Retiring the bridge on a box:** note where it lives (`systemctl show -p FragmentPath,DropInPaths,ActiveState,UnitFileState
  dazl-next-compat.service`: paths and states only; never print or paste the unit's contents, docs/NEVER-AGAIN.md), move
  its unit file and every drop-in listed in `DropInPaths` out of systemd's search path (for example to
  `/root/retired-units/`), `systemctl daemon-reload`, then `systemctl show -p LoadState --value dazl-next-compat.service`
  says `not-found` and `--status` says `none on this box`. `systemctl mask` is not enough: a masked unit is still asked.
  To undo it, move the unit file and each drop-in back to the paths noted above, then `systemctl daemon-reload`.
- **The escape hatch, for when the bridge is down for a reason that has nothing to do with the app** and the app must still
  be deployed: `--bridge-check=warn` on the deploy's command line (anywhere on it; `sudo` does not carry the environment, so
  a flag, not a variable). The deploy then goes through and logs the failed bridge check instead of rolling back. The deploy
  workflow has it as the input `bridge_check` (`enforce` by default, or `warn`). The ops door (`/opt/dazl-ops/opsd.py`) is
  not a file in this repository and passes no such flag yet: until it does, a deploy through the door always enforces, and
  `warn` is reached through the workflow or by hand. The deploy key's forced command on the box passes everything after the
  script's path as one argument (`"--bridge-check=warn <sha>"`); the script splits exactly that shape (every word a 40-hex sha
  or `--bridge-check=fatal|warn|off`) and leaves any other single argument as it came. `PROD_BRIDGE_CHECK=warn|off` in the script's own environment does the
  same (`off` does not ask at all: a box with no home page). `PROD_BRIDGE_URL` is the bridge's address,
  `http://127.0.0.1:<port>` only (default port 3110).
- **Exit status of `--rollback`**
  - 0 means the rollback succeeded.
  - 1 means the rollback was refused or failed. If Caddy could not restore or reload its configuration, either release
    may still be serving. Leave both running. Compare `deploy-prod.sh --status` with the public `/api/health` response
    before retrying.
  - 3 means **the rollback succeeded and stands**, but home-page searches do not reach the rolled-back release.
    Its log says `ROLLED BACK: ...` first. Do not roll back again for a 3. Check `dazl-next-compat`.
- **The live line is read one way.** `caddy_port_of` here and the bridge's `live_port.py` use the same pattern: the site
  name starts its line, and the port is on the first line of the block that itself starts with `reverse_proxy localhost:`,
  so a commented-out copy placed first is passed over. `caddy-live-port-vectors.json` is the same file, byte for byte, as
  `tests/fixtures/caddy-live-port-vectors.json` in GetFoolish/dazl-next; each side's tests pin its sha256.
- **Order when installing this: the home page first.** Install the new `deploy-prod.sh` and `check-bridge.py` on the box
  only AFTER the home page release that answers `/live-app` (GetFoolish/dazl-next#99) is serving. A bridge from before it
  has no `/live-app`: with these scripts installed first, every app deploy would switch, fail the bridge check, and roll
  itself back, saying `the bridge on :3110 has no /live-app ... Release the home page ... first`.

## Supervised process (#1083)

Production runs as `dazl-prod@<port>.service` (ports 3104 and 3105, blue/green): the app user `dazl-prod`, `Restart=always`,
logs in the journal, a read-only filesystem except `/srv/dazl-prod` and the tombstone ledger, listening on 127.0.0.1 only. Nobody starts it by hand: `deploy-prod.sh` writes `/etc/dazl-prod/ports/<port>.conf`, starts the
spare port's instance and verifies it will start at boot before switching Caddy. The old instance keeps running.
After the public checks, the deploy disables the old instance at boot and verifies the new one is still enabled.
Rollback follows the same order. A confirmed return to the original route restores the prior boot settings.
If routing is uncertain, the deploy leaves both processes running and tries to enable both at boot. Inspect
`deploy-prod.sh --status`, the active Caddy route and both units before a reboot or another deployment.

**A live slot outside the pair.** When Caddy points dazl.ai at another 31xx port (a release started by hand, such as
`dazl-prod@3181`), the deploy adopts it instead of refusing: it checks that the port's listener is `dazl-prod@<port>` or
runs from a `dazl-<sha8>-prod/web` release, rewrites `prod-state` from what is live (no rollback target yet, the live
commit and port), and deploys to a pair port nothing listens on (3104 first). It never takes a pair port that is in use;
when both are, it stops with nothing done and `--stop-port` frees one. The adopted slot keeps running as the rollback
target: `--rollback` switches back to it, `--status` lists it, `--stop-port <port>` stops it once it is the recorded
rollback port, and it stays running but disabled at boot after the new release passes its public checks. A live port that is not 31xx,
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
# release that same commit through the prod-deploy workflow (staging first, then the switch); the installer refuses a direct run without a staging pass
/usr/local/lib/dazl-prod/deploy-prod.sh --status                   # live port: unit=active enabled=enabled
ps -o user= -p "$(systemctl show -p MainPID --value 'dazl-prod@<new port>.service')"   # the app user, not root
/usr/local/lib/dazl-prod/deploy-prod.sh --stop-port <old port>     # later: stops the hand-started process (refused while Caddy points at it)
```

Until the last command the old process keeps running, so `deploy-prod.sh --rollback` still works. Proof that it is
supervised: `systemctl kill -s KILL 'dazl-prod@<live port>.service'`, then `https://dazl.ai/api/health` answers again
within seconds and `systemctl show -p NRestarts 'dazl-prod@<live port>.service'` has gone up by one. A reboot test
belongs in a maintenance window.

**Move from the ubuntu-owned layout (#1083, once, in a maintenance window):** `ops/owner/migrate-prod-app-user-1083.sh` is a
dry run by default; `--apply` moves the data, releases and run env to `/srv/dazl-prod` and leaves links at the old data and
run env paths. If a step fails after the stop and before the site answers on the new layout, `--apply` puts the old layout back and starts the site by itself; a check after that (boot enable, journal cap, backups, public HTTPS) only reports, exits 1 and leaves the new layout serving, so read the log and fix it or run `--rollback`; `--rollback`
does the same by hand, from any half-done state. Every other `dazl-prod@` instance stays stopped, so `deploy-prod.sh --rollback` has
no target until the next deploy. Rehearse any change to it with `ops/owner/rehearse-prod-app-user-1083.sh` (Docker, no network).
It ran on production on 2026-12-20.

**Where the switch is tested:** v2's blue/green switch needs a real host: systemd, `ss`, `/proc` cgroups, Caddy, and a guard
that reads the real `/etc/caddy/Caddyfile`. `test_prod_v2.py` runs the refusals v2 makes before it changes anything. The
`prod-deploy-rehearsal` workflow runs a deploy, a `--rollback` and a refused cutover on a throwaway GitHub-hosted runner, on
every pull request that changes `ops/prod/` or `ops/release/` (`ops/prod-rehearsal/rehearse.sh`). Two jobs, each with its own scope:

- **`prod-deploy-rehearsal` (the production job)** installs the installer, `run-release.sh` and the unit template byte for byte at the paths above, with a real Caddy for `dazl.ai` pinned to the runner. It runs each release through the installed staged entry point (`--staging`, the batch, `--staged` or `--unhold`, then the production call with `--checks` and `--attempt`): a synthetic staging service (the repository's own puller, deploy script and unit, on a synthetic build) stages it, a synthetic batch runs against it, and only a pass lets production switch routing. It checks the exact bytes `https://dazl.ai` serves after each step, and that both generations' page files stay served from the app user's static folder through the switch, the refusal and the rollback. It has no home-page bridge.
- **`release-rehearsal` (the component job)** checks the fixed-route page publisher, the packaged fixture's identity refusals, and a staging switch and rollback of its own on synthetic builds. It installs no installer and never switches production routing.

Staging and the synthetic batch's output are labelled as staging evidence, never as the production issue-pass line. The app, its git origin, its prebuilt builds and the database are synthetic,
and the certificates come from Caddy's local authority. The bridge is not installed, so its check is the "no bridge" branch.
The switch back after a failed public smoke, `--stop-port` and the boot-state recovery still run only against fakes
(`test_prod_prebuilt.py`, `test_prod_v2.py`), and a release that fails during the stability window is not rehearsed. The real
box's own first run of a changed script is still the proof for the box.

**Staging-pass evidence for [PR #2429](https://github.com/gagan114662/dazl/pull/2429).** These runs cover different
parts of the release and stay with the commits that produced them, not the later delivery head or the squash commit.

| Observation | Original workflow job | Source commit |
| --- | --- | --- |
| The installed entry point kept the old production instance after a failed batch and switched it after a passing batch. | [Installed production rehearsal](https://github.com/gagan114662/dazl/actions/runs/51022052343/job/157524272934) | PR head [`ad9053418`](https://github.com/gagan114662/dazl/commit/ad9053418ca74eb009049bc5a24c94598bb89a21); GitHub tested merge commit [`10bc7e2a0`](https://github.com/gagan114662/dazl/commit/10bc7e2a0c42023c88c284cacebb058a26889ca1). |
| The staging component rolled back an unhealthy build, and the fixture refused the wrong identity. | [Component rehearsal](https://github.com/gagan114662/dazl/actions/runs/51012628223/job/157492487190) | Checkout [`d1aad6b0`](https://github.com/gagan114662/dazl/commit/d1aad6b0d5bb762c0171c2f513fbddcdf4a2cc81). |
| Staging served a page file from the earlier real Next build after switching builds. | [Real Next rehearsal](https://github.com/gagan114662/dazl/actions/runs/51022160342/job/157524651571) | Checkout [`ad9053418`](https://github.com/gagan114662/dazl/commit/ad9053418ca74eb009049bc5a24c94598bb89a21). |
| The original SQLite and Postgres checks passed. | [Web CI](https://github.com/gagan114662/dazl/actions/runs/51022052392) | PR head [`ad9053418`](https://github.com/gagan114662/dazl/commit/ad9053418ca74eb009049bc5a24c94598bb89a21). |

The [trigger-only full preflight](https://github.com/gagan114662/dazl/actions/runs/51044231216/job/157599840906)
checked out [`990ca533`](https://github.com/gagan114662/dazl/commit/990ca533583bb1cdbb8c6204e3074023d8fbb66d).
The [delivery preflight](https://github.com/gagan114662/dazl/actions/runs/51096914482) and
[delivery web CI](https://github.com/gagan114662/dazl/actions/runs/51096914438) are separate runs on PR head
[`3d4a0e4c`](https://github.com/gagan114662/dazl/commit/3d4a0e4c048b80f0f82babd0a8e18e3e585ce4b4).

The [installer regression](../release/test_installer.py) checks the pass binding with two commits that share the same
release scripts and check list. The installer refuses the unchecked commit before running the production driver, even
with the checked commit's current attempt. It then accepts that same pass for the checked commit.
