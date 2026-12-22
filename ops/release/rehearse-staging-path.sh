# Sourced by rehearse-pages.sh (same guards, same cleanup, same runner) after its synthetic staging fixture: the staging path itself.
# The repository's own ops/staging/pull-prebuilt.sh stages three synthetic commits through the repository's own ops/staging/deploy.sh,
# from a git origin and prebuilt archives in the layout staging-prebuilt.yml packs, served over https from this machine:
#   A is staged (a first deployment), B is staged over it, and C, whose build never answers healthy, is staged and rolled back.
# After B the page file only A built is still served by staging (carry-static.sh), and after C's rollback B is live again with
# A's file still served and C's file gone. No secret, server or customer data is involved: every input is made here.
step "the staging path: pull-prebuilt.sh and deploy.sh stage a release, keep the old release's Next bytes, and roll a bad one back"
# The fixture above is torn down first: this section lays out the real staging paths.
systemctl stop "$UNIT"; rm -f "/etc/systemd/system/$UNIT"; systemctl daemon-reload
rm -rf /srv/dazl-staging /srv/dazl-staging-releases /etc/dazl-staging /var/lib/dazl-staging
# the scripts under test would create these anyway; making each one here, with the mode they give it, acquires it exclusively:
# mkdir fails on a path that exists, and a path is recorded for removal only once this run's mkdir created it
for p in $STAGING_PATHS; do
  mode=700; [ "$p" != /var/cache/dazl-staging-prebuilt ] || mode=755
  mkdir -m "$mode" -- "$p" || fail "$p could not be created exclusively"; made "$p"
done

SROOT=/srv/dazl-staging; SRELS=/srv/dazl-staging-releases; SPORT=3200; FORGE_DIR=$ROOT/forge; ORIGIN=$ROOT/origin.git
TOOLS=$ROOT/tools-staging; SRC=$ROOT/staging-src
install -d -m 755 "$TOOLS" "$FORGE_DIR" "$FORGE_DIR/staging"
# root-owned copy of the repository's ops/ folder: pull-prebuilt.sh refuses a deploy script the service account could replace
cp -a "$SNAP/ops" "$TOOLS/ops"; chown -R root:root "$TOOLS"; chmod -R go-w "$TOOLS"
chmod 644 "$TOOLS"/ops/health-smoke.mjs
install -d -m 755 /etc/dazl-staging /var/lib/dazl-staging /var/lib/dazl-rehearsal-prod; made /etc/dazl-staging /var/lib/dazl-staging /var/lib/dazl-rehearsal-prod
install -d -o "$SVC_USER" -g "$SVC_USER" -m 750 "$SROOT" /var/lib/dazl-staging; made "$SROOT"
printf 'DAZL_ENV=staging\nPUBLIC_BASE_URL=https://staging.rehearsal.test\nDB_PATH=/var/lib/dazl-staging/app.db\n' > /etc/dazl-staging/env; chmod 600 /etc/dazl-staging/env
sudo -u "$SVC_USER" python3 -I -c 'import sqlite3, sys
c = sqlite3.connect(sys.argv[1]); c.execute("create table rehearsal (note text)"); c.execute("insert into rehearsal values (?)", ("before",)); c.commit()' /var/lib/dazl-staging/app.db

# the unit is the repository's own, with only the program that stands in for `next start` replaced
sed "s#^ExecStart=.*#ExecStart=$NODE /srv/dazl-staging/current/web/node_modules/next/dist/bin/next start -p $SPORT -H 127.0.0.1#" "$REPO/ops/staging/dazl-staging.service" > "/etc/systemd/system/$UNIT"
grep -q "^ExecStart=$NODE " "/etc/systemd/system/$UNIT" || fail "the staging unit has no ExecStart line to replace"
systemctl daemon-reload

# a git origin with three commits, and each commit's prebuilt archives and manifest
git init -q --bare -b main "$ORIGIN"; git init -q -b main "$SRC"; git -C "$SRC" remote add origin "$ORIGIN"
declare -A SSHA SCHUNK
stage_commit() { # <letter> <lockfile version> [unhealthy]
  local g=$1 lock=$2 bad=${3:-} sha b abi
  rm -rf "$SRC/ops" "$SRC/web"; cp -a "$SNAP/ops" "$SRC/ops"
  install -d "$SRC/web/scripts"
  printf '{\n  "name": "dazl-rehearsal-app",\n  "private": true,\n  "scripts": { "db:migrate": "python3 -I rehearsal-migrate.py" }\n}\n' > "$SRC/web/package.json"
  printf 'import os, sqlite3\nc = sqlite3.connect(os.environ["DB_PATH"]); c.execute("update rehearsal set note = ?", ("migrated-%s",)); c.commit()\nopen(os.path.join(os.path.dirname(os.environ["DB_PATH"]), "migrations.log"), "a").write("migrated-%s\\n")\n' "$g" "$g" > "$SRC/web/rehearsal-migrate.py"
  echo 'console.log("rehearsal seed: nothing to seed")' > "$SRC/web/scripts/staging-seed.mts"
  printf '{\n  "name": "dazl-rehearsal-app",\n  "version": "%s",\n  "lockfileVersion": 3,\n  "requires": true,\n  "packages": { "": { "name": "dazl-rehearsal-app", "version": "%s" } }\n}\n' "$lock" "$lock" > "$SRC/web/package-lock.json"
  printf 'staging generation %s\n' "$g" > "$SRC/web/GENERATION"
  git -C "$SRC" add -A; git -C "$SRC" -c user.name=rehearsal -c user.email=rehearsal@example.invalid commit -q -m "staging generation $g"
  sha=$(git -C "$SRC" rev-parse HEAD); SSHA[$g]=$sha; git -C "$SRC" push -q origin HEAD:main
  b=$ROOT/staging-build/$g/web; SCHUNK[$g]="app-$g-${sha:0:12}.js"
  install -d "$b/.next/static/chunks" "$b/node_modules/next/dist/bin" "$b/node_modules/.bin"
  cp "$SRC/web/package-lock.json" "$b/package-lock.json"; echo "$sha" > "$b/.build-commit"; echo "rehearsal-$g" > "$b/.next/BUILD_ID"
  printf '/* staging generation %s, commit %s */\n' "$g" "$sha" > "$b/.next/static/chunks/${SCHUNK[$g]}"
  printf '/* chunk both generations ship */\n' > "$b/.next/static/chunks/shared.js"
  [ -z "$bad" ] || echo "$g" > "$b/.next/rehearsal-unhealthy"
  cp "$REPO/ops/prod-rehearsal/app/next-stand-in.js" "$b/node_modules/next/dist/bin/next"; chmod 755 "$b/node_modules/next/dist/bin/next"
  printf '{ "name": "next", "version": "0.0.0-rehearsal", "private": true }\n' > "$b/node_modules/next/package.json"
  (cd "$b" && tar -czf "$FORGE_DIR/staging/staging-next-$sha.tgz" .next .build-commit && tar -czf "$FORGE_DIR/staging/staging-modules-$sha.tgz" node_modules)
  python3 - "$FORGE_DIR/staging" "$sha" "$b/package-lock.json" "$(node -p process.arch)" "$(node -p process.versions.modules)" "$(node -p process.version)" <<'PY'
import hashlib, json, os, sys
d, sha, lock, arch, abi, ver = sys.argv[1:]
h = lambda f: hashlib.sha256(open(f, 'rb').read()).hexdigest()
e = lambda n: {'file': n, 'sha256': h(os.path.join(d, n)), 'bytes': os.path.getsize(os.path.join(d, n))}
m = {'commit': sha, 'arch': arch, 'node_abi': abi, 'node': ver, 'lock_sha256': h(lock),
     'next': e('staging-next-%s.tgz' % sha), 'modules': e('staging-modules-%s.tgz' % sha), 'run': 'rehearsal'}
open(os.path.join(d, 'staging-prebuilt-%s.json' % sha), 'w').write(json.dumps(m, indent=2) + '\n')
PY
}
# A and B share a lockfile, so B's node_modules are hard-linked from A's release; C's lockfile differs, so its build brings its own
stage_commit A 1.0.0; stage_commit B 1.0.0; stage_commit C 1.1.0 unhealthy
chown -R "$SVC_USER:$SVC_USER" "$ORIGIN"; chmod -R a+rX "$FORGE_DIR"

# the forge over https on loopback (pull-prebuilt.sh downloads only over https); curl is told to trust this one certificate
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout "$ROOT/forge.key" -out "$ROOT/forge.pem" >/dev/null 2>&1 || fail "could not make the forge certificate"
cat > "$ROOT/forge.py" <<'PY'
import functools, http.server, ssl, sys
root, cert, key = sys.argv[1:4]
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=root)
srv = http.server.ThreadingHTTPServer(('127.0.0.1', 8443), handler)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain(cert, key)
srv.socket = ctx.wrap_socket(srv.socket, server_side=True); srv.serve_forever()
PY
python3 "$ROOT/forge.py" "$FORGE_DIR" "$ROOT/forge.pem" "$ROOT/forge.key" > "$ROOT/forge.log" 2>&1 &
FORGE_PID=$!
for _ in $(seq 30); do curl -s --cacert "$ROOT/forge.pem" -o /dev/null --max-time 1 "https://localhost:8443/staging/staging-prebuilt-${SSHA[A]}.json" && break; sleep 0.3; done
[ "$(curl -s --cacert "$ROOT/forge.pem" -o /dev/null -w '%{http_code}' --max-time 3 "https://localhost:8443/staging/staging-prebuilt-${SSHA[A]}.json")" = 200 ] || { cat "$ROOT/forge.log" >&2; fail "the synthetic forge does not answer"; }

SLOCAL=http://127.0.0.1:$SPORT
SDB=/var/lib/dazl-staging/app.db
db_note() { sudo -u "$SVC_USER" python3 -I -c 'import sqlite3,sys; print(sqlite3.connect(sys.argv[1]).execute("select note from rehearsal").fetchone()[0])' "$SDB"; }
note_is() { [ "$(db_note)" = "$1" ]; }   # <value>: the synthetic row holds exactly that
stage() { # <generation>: the installed pull-prebuilt.sh asked for that commit, as a release check asks; prints its log; returns its status
  local g=$1 rc=0
  cd / # the service account runs git and node from here, and cannot enter the runner's checkout
  env STAGING_SHA="${SSHA[$g]}" STAGING_DEPLOY_SH="$TOOLS/ops/staging/deploy.sh" STAGING_PREBUILT_BASE_URL=https://localhost:8443/staging \
    STAGING_REPO_URL="file://$ORIGIN" CURL_CA_BUNDLE="$ROOT/forge.pem" PROD_DB_PATH=/var/lib/dazl-rehearsal-prod/app.db \
    STAGING_HEALTH_TRIES=12 STAGING_HOLD_S=60 STAGING_RETRY_AFTER_S=1 \
    bash "$TOOLS/ops/staging/pull-prebuilt.sh" > "$ROOT/stage-$g.log" 2>&1 || rc=$?
  sed 's/^/    | /' "$ROOT/stage-$g.log"; echo "    pull-prebuilt.sh for $g exited $rc"
  return "$rc"
}
chunk_ok() { # <generation> <expected: 200|404>: staging's own server answers for that generation's page file, with exactly its bytes
  local g=$1 want=$2 t code; t=$(mktemp)
  code=$(curl -sS --max-time 10 -o "$t" -w '%{http_code}' "$SLOCAL/_next/static/chunks/${SCHUNK[$g]}") || fail "staging: the transfer of ${SCHUNK[$g]} did not complete"
  [ "$code" = "$want" ] || fail "staging answers HTTP $code for generation $g's ${SCHUNK[$g]}, expected $want"
  [ "$want" != 200 ] || cmp -s -- "$t" "$ROOT/staging-build/$g/web/.next/static/chunks/${SCHUNK[$g]}" || fail "staging serves other bytes than generation $g built for ${SCHUNK[$g]}"
  rm -f "$t"
}
live_is() { # <generation>: the service reports that commit, healthy, and current points at its release
  local g=$1 sha=${SSHA[$1]}
  node "$REPO/ops/health-smoke.mjs" "$SLOCAL" "$sha" 5000 || fail "staging does not report generation $g ($sha) healthy"
  [ "$(readlink "$SROOT/current")" = "$SRELS/$sha" ] || fail "current is $(readlink "$SROOT/current"), not $SRELS/$sha"
  [ "$(cat /var/lib/dazl-staging-deploy/current-sha)" = "$sha" ] || fail "the deploy recorded $(cat /var/lib/dazl-staging-deploy/current-sha) as live, not $sha"
}

stage A || fail "pull-prebuilt.sh did not stage generation A"
live_is A; chunk_ok A 200
note_is migrated-A || fail "A's migration did not change the database: $(db_note)"
echo "staged A: its build is live, healthy and serving its page file"
stage B || fail "pull-prebuilt.sh did not stage generation B"
live_is B; chunk_ok B 200; chunk_ok A 200
note_is migrated-B || fail "B's migration did not change the database: $(db_note)"
echo "staged B: B is live, and the page file only A built is still served with A's bytes"
# C starts but never answers healthy: deploy.sh must put B back, with the database restored
if stage C; then fail "a release that never answered healthy was left live"; fi
# C really started and answered unhealthy (not a failed restart): its process logged its start, and deploy.sh named the health gate
journalctl -u "$UNIT" --no-pager -o cat 2>/dev/null | grep -qF "rehearsal stand-in: commit ${SSHA[C]}" || fail "the service never started release C"
grep -qF "/api/health never answered ok with commit ${SSHA[C]}" "$ROOT/stage-C.log" || fail "the rollback was not caused by C answering unhealthy"
journalctl -u "$UNIT" --no-pager -o cat 2>/dev/null | grep -qF "rehearsal stand-in: commit ${SSHA[C]} answered /api/health with 503" || fail "C never returned its intended 503 unhealthy response"
# C really changed the row before the cutover (its migration log is outside the database, so the restore cannot erase it), and the restore undid it
[ "$(tail -n 1 /var/lib/dazl-staging/migrations.log)" = migrated-C ] || fail "C's migration did not run before the cutover"
! grep -qF "the restart command failed" "$ROOT/stage-C.log" || fail "C failed to restart rather than answering unhealthy"
grep -q "rolled back: ${SSHA[B]} is live again" "$ROOT/stage-C.log" || fail "the deploy did not say it rolled back to B"
live_is B; chunk_ok B 200; chunk_ok A 200; chunk_ok C 404
[ ! -e "$SRELS/${SSHA[C]}" ] || fail "the failed release C was left on disk"
note_is migrated-B || fail "the database is not the one from before C's migration (it says $(db_note)); C migrated it to migrated-C"
echo "rolled back C: B is live again with A's page file still served, and C's file is gone"
