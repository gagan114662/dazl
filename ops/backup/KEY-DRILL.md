# Key-recovery drill on the Mac (issue #696)

The quarterly test that the three offline keys still open the off-host copies, run by a person other than the one who
stored the keys. The procedure is in `docs/RECOVERY.md` ("Key recovery", and the key-recovery drill under "Replacement-host
restore drill"). This page is the Mac setup and the one command.

## The folder

`~/dazl-keydrill` holds:

| Path | What it is | Mode |
|---|---|---|
| `web/` | a checkout of the pinned commit (the commit dazl.ai serves), with `npm ci` run in `web/` | |
| `pinned-commit` | the one commit `web/` must be at, written by the person who sets the folder up | 600 |
| `offhost/` | a local copy of the newest encrypted backup (`dazl-backup-*.db.age` and its `.age.json`) and config bundle (`dazl-config-*.tar.age` and its `.age.json`) | 700 |
| `keys/` | the three offline keys: `data-identity.txt`, `config-identity.txt`, `master.key` | folder 700, files 600 |
| `run-key-drill.sh` | the launcher, outside `web/` so the checkout stays at the pinned commit; copied from `web/scripts/backup/run-key-drill.sh` of the revision that adds it (the served commit does not have it yet) | 755 |

Node 22 and age are needed (`brew install node@22 age`). `DAZL_NODE` names a Node 22 binary when the default `node` is
another version.

## Before the keys are placed

```bash
cd ~/dazl-keydrill && ./run-key-drill.sh --check
```

This checks the same setup as the drill, without the keys: Node 22, age, the checkout at `pinned-commit` with no edits or
untracked files in `web/`, `better-sqlite3` loading, and the backup and config copies in `offhost/`. It prints `READY` and
exits 0, runs no drill, and leaves no folder behind. Any failed check prints the reason and exits 2.

## The command

```bash
cd ~/dazl-keydrill && ./run-key-drill.sh
```

It runs the same checks, then the keys check: the keys folder is mode 700 and each key file mode 600. Any failed check
refuses with the reason and exits 2, and no drill runs.

Only one run at a time: while a run is going, a second one refuses and names the running process.

Then it runs the drill with `--mode keys`. It prints one line per step (`ok` or `FAIL`), then asks whether to delete the
three key files. The last line is the verdict, `PASS` or `FAILED at <step>`, and the script exits 0 only on `PASS`.

The verdict reads only this run's report. Each run keeps its own folder, `runs/<time>/`, with `drill.log` (the drill's
own output, mode 600), `report.json` and `verdict.txt`. The latest report is also copied to `key-drill-report.json`. The
script prints no key.

At the delete question, `y` deletes the three key files and says so only once they are gone; `n` keeps them. A key file
that cannot be deleted is reported as still there, and the run ends `FAILED`, even when the drill itself passed.

The decrypted working copy is in a `work-<time>` folder and is removed when the run ends, including when it is
interrupted. An interrupt stops only the drill this run started.

## Checking the script without the real keys

`npm run test:smoke:key-drill` (in `web/`, with age and Node 22) runs the script on a synthetic backup with throwaway
keys: the refusals, the no-keys setup check, a running drill refused, a PASS, a wrong key naming its step, a non-zero
drill that is never a PASS, a stale report, an interrupted run, the delete offer and the no-key check. The full
release-gate tier (`FULL_CI`) runs this smoke; the ordinary pull request checks do not.
