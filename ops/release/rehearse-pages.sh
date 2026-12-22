#!/usr/bin/env bash
# Disposable rehearsal of the release's page-file path with a real Caddy and separate identities (run as root).
# It runs the repository's own publish-static.py as the publisher user, serves its folder with Caddy running as the caddy user,
# asks the deploy's own marker_ok (cut out of deploy-prod.sh) and health-smoke.mjs the questions a deploy asks, checks the bytes and
# modes both generations are served with across a deploy, a refused deploy and a rollback, and runs the packaged staging fixture's
# read-only preflight against a synthetic staging-shaped service.
# It runs only on a GitHub-hosted runner, and only when none of the things it creates exists yet: it refuses any other host, and on
# exit it removes exactly what it created (its two users, its folders, its unit, its caddy process) and nothing else.
set -euo pipefail
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
ROOT=/srv/dazl-rehearsal; STATIC=$ROOT/static; PORT=8088; URL=http://127.0.0.1:$PORT
PUB=dazl-publisher; WEB=caddy; SVC_USER=dazl-staging; UNIT=dazl-staging.service
COMMIT=$(printf 'c%.0s' $(seq 40)); OTHER=$(printf 'd%.0s' $(seq 40)); INSTANCE=0123456789ab
fail() { echo "REHEARSAL FAILED: $*" >&2; exit 1; }
step() { echo "== $*"; }

# --- refuse any host this script did not set up, before touching anything
[ "$(id -u)" = 0 ] || fail "run as root"
[ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || fail "this runs only on a GitHub-hosted runner (a disposable machine); refusing this host"
command -v caddy >/dev/null && fail "this host already has a caddy; refusing to touch it"
for u in "$PUB" "$WEB" "$SVC_USER"; do ! id "$u" >/dev/null 2>&1 || fail "user $u already exists; refusing this host"; done
STAGING_PATHS="/var/lib/dazl-staging-deploy /var/lib/dazl-staging-recovery /var/lib/dazl-staging-prebuilt /var/lib/dazl-staging-backups /var/cache/dazl-staging-prebuilt /var/lib/dazl-rehearsal-prod"
for p in "$ROOT" /srv/dazl-staging /srv/dazl-staging-releases /etc/dazl-staging /var/lib/dazl-staging $STAGING_PATHS "/etc/systemd/system/$UNIT"; do
  [ ! -e "$p" ] && [ ! -L "$p" ] || fail "$p already exists; refusing this host"
done
# a unit of either name anywhere systemd looks (not only the one path written below) means a real staging box
for u in "$UNIT" dazl-staging-worker.service dazl-staging-prebuilt.service; do
  # only an answer of not-found proves the unit absent: a manager that cannot be read is no proof
  state=$(systemctl show -p LoadState --value "$u" 2>/dev/null) || fail "cannot read systemd's state of $u; refusing this host"
  [ "$state" = not-found ] || fail "systemd already has $u (load state: ${state:-unknown}); refusing this host"
done
for port in $PORT 3200 8443; do
  listening=$(ss -Htln "sport = :$port") || fail "cannot read the listening ports; refusing this host"
  [ -z "$listening" ] || fail "port $port is in use; refusing this host"
done

CADDY_PID=; MADE_USERS=; CADDY_PKG_USER=; UNIT_MADE=0; MADE_PATHS=()
made() { MADE_PATHS+=("$@"); }   # a path is removed on exit only when this run recorded creating it
cleanup() {
  set +e
  [ -z "$CADDY_PID" ] || kill "$CADDY_PID" 2>/dev/null
  [ -z "${FORGE_PID:-}" ] || kill "$FORGE_PID" 2>/dev/null
  [ -z "$CADDY_PKG_USER" ] || pkill -u "$WEB" 2>/dev/null   # only processes of the user the package made for this run
  if [ "$UNIT_MADE" = 1 ]; then systemctl stop "$UNIT" 2>/dev/null; rm -f "/etc/systemd/system/$UNIT"; systemctl daemon-reload 2>/dev/null; fi
  [ ${#MADE_PATHS[@]} = 0 ] || rm -rf -- "${MADE_PATHS[@]}"
  for u in $MADE_USERS $CADDY_PKG_USER; do id "$u" >/dev/null 2>&1 && userdel "$u" 2>/dev/null; done
}
trap cleanup EXIT

step "identities: a publisher, the caddy user and a staging service user are three different users"
apt-get update -qq || fail "apt-get update failed; nothing installed"
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq caddy psmisc >/dev/null || fail "the caddy package did not install"
# the package starts its own caddy on port 80; this run installed it a moment ago, so it is ours to stop
systemctl stop caddy 2>/dev/null || true; systemctl disable caddy 2>/dev/null || true
# the package makes the caddy user and its binary; nothing else may stand in for them
id "$WEB" >/dev/null 2>&1 || fail "the caddy package did not create the $WEB user"
CADDY_PKG_USER=$WEB   # made by the package this run installed (the guard above saw no such user)
[ "$(command -v caddy)" = /usr/bin/caddy ] || fail "caddy is not the package's /usr/bin/caddy: $(command -v caddy)"
useradd --system --no-create-home --shell /usr/sbin/nologin "$PUB"; MADE_USERS="$PUB"
useradd --system --no-create-home --shell /usr/sbin/nologin "$SVC_USER"; MADE_USERS="$MADE_USERS $SVC_USER"
[ "$(id -u "$PUB")" != "$(id -u "$WEB")" ] || fail "publisher and web server share an identity"

install -d -m 755 "$ROOT"; made "$ROOT"
# the committed ops/ tree only (never untracked files of the checkout): what the synthetic releases and tools carry
SNAP=$ROOT/ops-snapshot; install -d -m 755 "$SNAP"
git -c safe.directory="$REPO" -C "$REPO" archive HEAD ops | tar -x -C "$SNAP" || fail "could not take the committed ops/ snapshot"
install -d -o "$PUB" -g "$PUB" -m 755 "$STATIC"
mkrel() { # <name> <file=content>...   a release's build folder is the publisher's and closed to the web server
  local n=$1; shift; local d=$ROOT/$n/web/.next/static/chunks
  install -d -o "$PUB" -g "$PUB" -m 750 "$ROOT/$n" "$ROOT/$n/web" "$ROOT/$n/web/.next" "$ROOT/$n/web/.next/static" "$d"
  for kv in "$@"; do printf '%s\n' "${kv#*=}" > "$d/${kv%%=*}"; chown "$PUB:$PUB" "$d/${kv%%=*}"; done
}
# The publisher runs the release's script from a root-owned, world-readable copy, as the installed deploy does.
install -d -m 755 "$ROOT/tools"; install -m 755 "$REPO/ops/publish-static.py" "$ROOT/tools/publish-static.py"
publish() { sudo -u "$PUB" python3 -I "$ROOT/tools/publish-static.py" "$@"; }

# What the site serves for a page file must be the complete file: a finished transfer, HTTP 200, and the same bytes as the release's own copy.
expect_file() { # <generation dir> <name>
  local t code src=$ROOT/$1/web/.next/static/chunks/$2; t=$(mktemp)
  code=$(curl -sS --max-time 10 -o "$t" -w '%{http_code}' "$URL/_next/static/chunks/$2") || fail "$2: the transfer did not complete"
  [ "$code" = 200 ] || fail "$2: HTTP $code, not 200"
  cmp -s -- "$t" "$src" || fail "$2: served bytes differ from the release's own file"
  rm -f "$t"
}
expect_gone() { # the catch-all answers a completed 404 with its own body: a redirect, a 403 or a failed transfer is not a miss
  local t code; t=$(mktemp); code=$(curl -sS --max-time 10 -o "$t" -w '%{http_code}' "$URL/_next/static/chunks/$1") || fail "$1: the transfer did not complete"
  [ "$code" = 404 ] && [ "$(cat "$t")" = dazl-rehearsal-miss ] || fail "$1: expected the fallback's 404 (dazl-rehearsal-miss), got HTTP $code: $(head -c 100 "$t")"; rm -f "$t"; }
# The modes the runbook claims: the publisher owns the folder, nothing is writable by others, the web server can read everything.
expect_modes() {
  local bad
  [ "$(stat -c '%U:%a' "$STATIC")" = "$PUB:755" ] || fail "$STATIC is $(stat -c '%U:%a' "$STATIC"), not $PUB:755"
  bad=$(find "$STATIC" -type d ! -perm 755 -o -type f ! -perm 644 | head -3); [ -z "$bad" ] || fail "page folders must be 755 and files 644: $bad"
  bad=$(find "$STATIC" ! -user "$PUB" | head -3); [ -z "$bad" ] || fail "everything under $STATIC must belong to $PUB: $bad"
  [ "$(stat -c '%a' "$STATIC/_next/static/dazl-static-probe")" = 644 ] || fail "the marker is not 644"
  sudo -u "$WEB" find "$STATIC" -type f -exec cat {} + >/dev/null || fail "$WEB cannot read the published files"
}

step "a real Caddy, running as $WEB, serves the publisher's folder ahead of the app"
cat > "$ROOT/dazl-static.caddy" <<C
route /_next/static/* {
	file_server {
		root $STATIC
		pass_thru
	}
}
C
cat > "$ROOT/Caddyfile" <<C
{
	admin off
	auto_https off
}
http://127.0.0.1:$PORT {
	# one route: its directives run in the order written, so the static files answer before the catch-all
	route {
		import $ROOT/dazl-static.caddy
		handle /api/health {
			respond \`{"ok":true,"commit":"$COMMIT","instance":"$INSTANCE"}\` 200
		}
		handle {
			respond "dazl-rehearsal-miss" 404
		}
	}
}
C
chmod 644 "$ROOT/Caddyfile" "$ROOT/dazl-static.caddy"
caddy validate --config "$ROOT/Caddyfile" --adapter caddyfile >/dev/null 2>&1 || fail "the Caddyfile is not valid"
install -d -o "$WEB" -m 700 "$ROOT/caddy-data"
sudo -u "$WEB" env HOME=/nonexistent XDG_DATA_HOME="$ROOT/caddy-data" XDG_CONFIG_HOME="$ROOT/caddy-data" caddy run --config "$ROOT/Caddyfile" --adapter caddyfile > "$ROOT/caddy.log" 2>&1 &
CADDY_PID=$!
for _ in $(seq 40); do curl -s -o /dev/null --max-time 1 "$URL/api/health" && break; sleep 0.5; done
curl -sS --max-time 3 "$URL/api/health" >/dev/null || { cat "$ROOT/caddy.log" >&2; fail "caddy did not start"; }
[ "$(ps -o user= -C caddy | sort -u | tr -d ' ')" = "$WEB" ] || fail "caddy is not running as $WEB"

MARKER_FN=$(sed -n '/^marker_ok() {/,/^}/p' "$REPO/ops/prod/deploy-prod.sh")
[ -n "$MARKER_FN" ] || fail "marker_ok was not found in deploy-prod.sh"
marker() { PUBLIC_URL=$URL STATIC_DIR=$STATIC bash -c "$MARKER_FN
marker_ok"; }

step "deploy 1: generation A is published, the deploy's marker check passes"
mkrel a "app-a1.js=old chunk A1" "shared.js=shared chunk"
publish --no-prune "$STATIC" "$ROOT/a/web"
marker || fail "marker_ok refused a served marker"
expect_file a app-a1.js; expect_modes

step "deploy 2: generation B goes live next to A; both generations are served before and after the switch"
mkrel b "app-b1.js=new chunk B1" "shared.js=shared chunk"
publish --no-prune "$STATIC" "$ROOT/a/web" "$ROOT/b/web"
marker || fail "marker_ok refused after publishing B"
expect_file a app-a1.js; expect_file b app-b1.js
publish "$STATIC" "$ROOT/a/web" "$ROOT/b/web"    # after the switch: prune to the two live generations
expect_file a app-a1.js; expect_file b app-b1.js; expect_file b shared.js; expect_modes

step "rollback to A: no restart, no copy; A's files and B's files are all still served"
expect_file a app-a1.js; expect_file b app-b1.js

step "refusal: generation C reuses a file name with other bytes; nothing is published and both generations are unchanged"
mkrel c "app-c1.js=chunk C1" "shared.js=DIFFERENT bytes under a published name"
before=$(cd "$STATIC" && find . -type f ! -name dazl-static-probe | sort | xargs sha256sum | sha256sum)
marker_before=$(cat "$STATIC/_next/static/dazl-static-probe")
if publish --no-prune "$STATIC" "$ROOT/b/web" "$ROOT/c/web" 2> "$ROOT/refusal.txt"; then fail "a conflicting name was published"; fi
grep -q "different contents" "$ROOT/refusal.txt" || fail "the refusal did not say why: $(cat "$ROOT/refusal.txt")"
after=$(cd "$STATIC" && find . -type f ! -name dazl-static-probe | sort | xargs sha256sum | sha256sum)
[ "$before" = "$after" ] || fail "the refused deploy changed the served files"
[ "$marker_before" = "$(cat "$STATIC/_next/static/dazl-static-probe")" ] || fail "the refused deploy rewrote the marker"
expect_gone app-c1.js; expect_file a app-a1.js; expect_file b app-b1.js; expect_file b shared.js; expect_modes

step "a good D replaces A as the older generation: A's own file goes after the switch, B's and D's stay"
mkrel d "app-d1.js=chunk D1" "shared.js=shared chunk"
publish --no-prune "$STATIC" "$ROOT/b/web" "$ROOT/d/web"; marker || fail "marker_ok refused D"
publish "$STATIC" "$ROOT/b/web" "$ROOT/d/web"
expect_gone app-a1.js; expect_file b app-b1.js; expect_file d app-d1.js; expect_modes

step "preflight: a healthy answer with the wrong commit or the wrong instance is refused; the right one passes"
node "$REPO/ops/health-smoke.mjs" "$URL" "$COMMIT" 5000 --instance "$INSTANCE" || fail "the healthy answer was refused"
if node "$REPO/ops/health-smoke.mjs" "$URL" "$OTHER" 5000 --instance "$INSTANCE" 2> "$ROOT/c.txt"; then fail "a wrong commit was accepted"; fi
grep -q "expected" "$ROOT/c.txt" || fail "the wrong-commit refusal said nothing: $(cat "$ROOT/c.txt")"
if node "$REPO/ops/health-smoke.mjs" "$URL" "$COMMIT" 5000 --instance ffffffffffff 2> "$ROOT/i.txt"; then fail "a wrong instance was accepted"; fi
grep -q "expected" "$ROOT/i.txt" || fail "the wrong-instance refusal said nothing: $(cat "$ROOT/i.txt")"

step "the packaged staging fixture's read-only preflight, against a synthetic staging-shaped service"
# Everything the preflight reads before it compares identities is made here with synthetic content; the service only answers /api/health
# with what the answer file says.
NODE=$(command -v node)
PKG=$ROOT/fixture-package; install -d -m 755 "$PKG"; cp -R "$REPO/ops/staging/fixture-988/." "$PKG/"; chown -R root:root "$PKG"; chmod -R go-w "$PKG"
install -d -m 755 /srv/dazl-staging-releases /etc/dazl-staging /var/lib/dazl-staging; made /srv/dazl-staging-releases /etc/dazl-staging /var/lib/dazl-staging
install -d -o "$SVC_USER" -g "$SVC_USER" -m 750 /srv/dazl-staging; made /srv/dazl-staging
for rel in "$COMMIT.redeploy" "$OTHER"; do
  install -d -m 755 "/srv/dazl-staging-releases/$rel" "/srv/dazl-staging-releases/$rel/web" "/srv/dazl-staging-releases/$rel/web/node_modules" "/srv/dazl-staging-releases/$rel/web/node_modules/better-sqlite3"
done
printf 'DAZL_ENV=staging\nDB_PATH=/var/lib/dazl-staging/app.db\n' > /etc/dazl-staging/env; chmod 644 /etc/dazl-staging/env
release_env() { printf 'DAZL_COMMIT_SHA=%s\n' "$1" > /srv/dazl-staging/release.env; chmod 644 /srv/dazl-staging/release.env; }
release_env "$COMMIT"
printf 'synthetic' > /etc/dazl-staging/production.env
cat > "$ROOT/standin.mjs" <<'JS'
import http from 'node:http'
import { readFileSync } from 'node:fs'
const port = Number(process.argv[process.argv.indexOf('-p') + 1])
http.createServer((q, s) => {
  if (q.url === '/api/health') { s.writeHead(200, { 'content-type': 'application/json' }); s.end(readFileSync('/srv/dazl-rehearsal/health.json')); return }
  s.writeHead(404); s.end()
}).listen(port, '127.0.0.1')
JS
chmod 644 "$ROOT/standin.mjs"
answer() { printf '{"ok":true,"commit":"%s","instance":"%s"}' "$1" "$2" > "$ROOT/health.json"; chmod 644 "$ROOT/health.json"; }
answer "$COMMIT" "$INSTANCE"
ln -sfn "/srv/dazl-staging-releases/$COMMIT.redeploy" /srv/dazl-staging/current
UNIT_MADE=1
cat > "/etc/systemd/system/$UNIT" <<U
[Service]
User=$SVC_USER
WorkingDirectory=/srv/dazl-staging/current/web
Environment=DAZL_ENV=staging
EnvironmentFile=/etc/dazl-staging/env
EnvironmentFile=/srv/dazl-staging/release.env
ExecStart=$NODE $ROOT/standin.mjs next start -p 3200
U
systemctl daemon-reload; systemctl start "$UNIT"
for _ in $(seq 30); do curl -s --max-time 1 http://127.0.0.1:3200/api/health >/dev/null && break; sleep 0.5; done
curl -sS --max-time 3 http://127.0.0.1:3200/api/health >/dev/null || { journalctl -u "$UNIT" -n 20 --no-pager >&2; fail "the synthetic staging service did not start"; }
preflight() { # <expected commit> <expected instance>; the answer file says what the service reports. Sets PF_OUT (its text) and PF_RC (its own exit status)
  PF_RC=0
  PF_OUT=$(FIXTURE_EXPECT_BUILD=$1 FIXTURE_EXPECT_INSTANCE=$2 PROD_ENV_FILE=/etc/dazl-staging/production.env bash "$PKG/fixture-988.sh" preflight 2>&1) || PF_RC=$?
}
refused() { [ "$PF_RC" = 3 ] && printf '%s' "$PF_OUT" | grep -qF -- "$1"; }   # <words>: exit status 3 and the reason in the text; neither stands in for the other
# the wrong commit: the release the operator named is current and its environment names it, the service reports another commit
ln -sfn "/srv/dazl-staging-releases/$OTHER" /srv/dazl-staging/current; release_env "$OTHER"
answer "$COMMIT" "$INSTANCE"
preflight "$OTHER" "$INSTANCE"; refused "health is not ready on $OTHER (it says: $COMMIT)" || fail "the preflight did not refuse a healthy answer with the wrong commit (exit $PF_RC): $PF_OUT"
# the wrong instance: the right commit is served, from another instance than the operator named
ln -sfn "/srv/dazl-staging-releases/$COMMIT.redeploy" /srv/dazl-staging/current; release_env "$COMMIT"
preflight "$COMMIT" ffffffffffff; refused "health reports instance $INSTANCE, FIXTURE_EXPECT_INSTANCE=ffffffffffff" || fail "the preflight did not refuse a healthy answer with the wrong instance (exit $PF_RC): $PF_OUT"
# the control: the named pair is not refused for its identity, and the run got past the identity comparison to the check after it
# (the synthetic database is deliberately absent, so that later check is the one that stops it)
preflight "$COMMIT" "$INSTANCE"; ! printf '%s' "$PF_OUT" | grep -qE "health is not ready|health reports instance" || fail "the preflight refused the right identity: $PF_OUT"
refused "/var/lib/dazl-staging/app.db is not a plain file at that path" || fail "the control did not reach the check after the identity comparison (exit $PF_RC): $PF_OUT"
echo "preflight control said: $(printf '%s' "$PF_OUT" | tail -1)"

. "$REPO/ops/release/rehearse-staging-path.sh"

step "the web server's identity cannot write the folder it serves, nor open the publisher's release folders"
for gen in a b d; do
  if sudo -u "$WEB" ls "$ROOT/$gen/web" >/dev/null 2>&1; then fail "$WEB can list the release folder $ROOT/$gen/web"; fi
  if sudo -u "$WEB" cat "$ROOT/$gen/web/.next/static/chunks/app-${gen}1.js" >/dev/null 2>&1; then fail "$WEB can read a file inside the release folder $ROOT/$gen"; fi
done
if sudo -u "$WEB" sh -c "echo x > '$STATIC/_next/static/chunks/app-b1.js'" 2>/dev/null; then fail "$WEB can overwrite a served file"; fi
if sudo -u "$WEB" sh -c "echo x > '$STATIC/_next/static/chunks/created-by-web.js'" 2>/dev/null; then fail "$WEB can create a file in the served folder"; fi
[ ! -e "$STATIC/_next/static/chunks/created-by-web.js" ] || fail "a file made by $WEB is in the served folder"
echo "REHEARSAL PASSED"
