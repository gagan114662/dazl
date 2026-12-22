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
| `run-key-drill.sh` | the script below, copied from `web/scripts/backup/run-key-drill.sh` at the pinned commit | 755 |

Node 22 and age are needed (`brew install node@22 age`). `DAZL_NODE` names a Node 22 binary when the default `node` is
another version.

## The command

```bash
cd ~/dazl-keydrill && ./run-key-drill.sh
```

Before it runs the drill, the script checks: Node 22; age; the checkout is at `pinned-commit` with no edits to `web/`;
`better-sqlite3` loads; the keys folder is mode 700 and each key file mode 600; `offhost/` holds a backup and a config
bundle. Any failed check refuses with the reason and exits 2, and no drill runs.

Then it runs the drill with `--mode keys`. It prints one line per step (`ok` or `FAIL`), then `PASS` or
`FAILED at <step>`, and exits 0 only on `PASS`. The verdict reads the report of this run only (`key-drill-report.json`);
a report left from an earlier run never prints PASS. The drill's own output goes to `key-drill-<time>.log`, mode 600, in
the same folder. The script prints no key.

At the end it asks whether to delete the three key files. `y` deletes them and says so only once they are gone; `n`
keeps them. A key file that cannot be deleted is reported as still present, and the run does not pass.

The decrypted working copy is in a `work-<time>` folder and is removed when the run ends, including when it is
interrupted.

## Checking the script without the real keys

`npm run test:smoke:key-drill` (in `web/`, with age installed) runs the script on a synthetic backup with throwaway keys:
the refusals, a PASS, a wrong key naming its step, a non-zero drill that is never a PASS, a stale report, an interrupted
run, the delete offer and the no-key check. The full release-gate tier (`FULL_CI`) runs it on every pull request that
reaches that tier.
