# Isolated candidate staging

Use this rehearsal to interrupt a candidate's scan worker and inspect what that attempt left in the database. It does not deploy to `staging.dazl.ai` or use the shared service, its database, or its systemd units. It is not a real-provider benchmark.

Run from a dazl checkout on a disposable Linux host with Git, Bash, OpenSSL, and the local Docker Engine and Compose v2 plugin. Allow about 5 GiB of RAM and enough disk for a Next build and dependencies. The dependency container downloads the locked packages from npm without running their install scripts. It uses the host's default Docker bridge, so use a host where the bridge cannot reach sensitive services or cloud instance metadata. Native SQLite compilation, the app build, the app, the worker, and the reader have no network except their own loopback. Do not mount credentials or copy any shared database into the run. `DAZL_CANDIDATE_EXTRA_BOX_MARKER` can add a deployed-host marker for a nonstandard installation; it cannot replace the default markers.

```sh
run=$(openssl rand -hex 8)
sha=$(git rev-parse HEAD)  # or the full SHA of another commit already fetched
candidate=ops/staging/candidate.sh
bash "$candidate" up "$run" "$sha" 90000
```

`up` builds committed files from that SHA, initializes fresh SQLite state, and checks the staging variant and exact serving commit before starting the worker. The optional `90000` holds **only the worker** for 90 seconds after it claims a scan, before its first provider request. Omit it for the ordinary worker path. The app and worker share only this run's checkout and state. No port is published. Run a candidate's test driver with `bash "$candidate" exec "$run" node …`; it can enqueue a search using the candidate's normal store helpers or reach the signed app routes at `http://127.0.0.1:3200`. Supply only disposable test data. An HTTP enqueue that kicks the app can be claimed by the app instead; use the candidate's store enqueue for a worker-specific interruption, and check `queue.claimed_by` before killing anything.

```sh
bash "$candidate" inspect "$run"            # find the scan id in recent searches
bash "$candidate" inspect "$run" "$scan"    # take a before reading
bash "$candidate" kill "$run"                # SIGKILL to the worker only
bash "$candidate" status "$run"              # app stays healthy; worker stopped
bash "$candidate" start "$run"               # same candidate and SQLite file
bash "$candidate" inspect "$run" "$scan"    # read again after recovery
bash "$candidate" down "$run"                # removes the run, including its volumes
```

After a hard kill, a claim can still be active until its actual lease expires; use `lease_expires_at` and do not shorten the lease for a recovery check. Inspect the search status, attempt count, saved lead count, claim history, spend rows and native-search allowances together. A `reserved` row with no actual amount is an unresolved reservation, not evidence that the provider billed. This report is read-only and omits search text, lead content and credentials.

For deterministic model outcomes, pass an optional `test/…/*.mts` or `.mjs` path from the candidate's `web/` tree after the hold argument (use `0` to disable the hold). The entry must be self-contained: it can call `scanWorkerMain` with test dependencies, but it does not inherit the operator's environment. The same worker controls apply and the container stays offline. A test entry is not a production or shared-staging setting. The ordinary offline worker cannot make or measure a live provider request.

Run `down` even if `up` failed. It deletes this run's checkout, database and containers, not the shared Node image. For repeated reads or tests, keep one run until all measurements are taken, then discard it. Use a fresh run ID for a different candidate.
