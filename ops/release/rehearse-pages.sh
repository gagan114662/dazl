#!/usr/bin/env bash
# Disposable rehearsal of the release's page-file path with a real Caddy and two identities (run as root on a throwaway machine).
# It runs the repository's own publish-static.py as the publisher user, serves its folder with Caddy running as the caddy user,
# asks the deploy's own marker_ok (cut out of deploy-prod.sh) and health-smoke.mjs the questions a deploy asks, and checks
# the bytes both generations are served with across a deploy, a refused deploy and a rollback.
# Needs: root, apt access for caddy. Touches only /srv/dazl-rehearsal, one caddy process on 127.0.0.1:8088 and two users.
set -euo pipefail
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
ROOT=/srv/dazl-rehearsal; STATIC=$ROOT/static; PORT=8088; URL=http://127.0.0.1:$PORT
PUB=dazl-publisher; WEB=caddy
COMMIT=$(printf 'c%.0s' $(seq 40)); INSTANCE=0123456789ab
fail() { echo "REHEARSAL FAILED: $*" >&2; exit 1; }
step() { echo "== $*"; }

step "identities: a publisher user and the caddy user are different"
# This script only ever runs on a machine that is thrown away. A host that already runs a Caddy of its own is refused, and the
# Caddy service is stopped only when this run installed the package or the host is a GitHub-hosted runner.
OWNED=0
[ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && OWNED=1
if ! command -v caddy >/dev/null; then
  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq caddy >/dev/null; OWNED=1
fi
if [ "$OWNED" != 1 ] && { systemctl is-active --quiet caddy 2>/dev/null || systemctl is-enabled --quiet caddy 2>/dev/null; }; then
  fail "this host already runs its own Caddy; refusing to touch it (run the rehearsal on a disposable machine)"
fi
if [ "$OWNED" = 1 ]; then systemctl stop caddy 2>/dev/null || true; systemctl disable caddy 2>/dev/null || true; fi
id "$PUB" >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin "$PUB"
id "$WEB" >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin "$WEB"
[ "$(id -u "$PUB")" != "$(id -u "$WEB")" ] || fail "publisher and web server share an identity"

rm -rf "$ROOT"; install -d -m 755 "$ROOT"
install -d -o "$PUB" -g "$PUB" -m 755 "$STATIC"
# a release's build folder is the publisher's and closed to the web server, as an app user's tree is
mkrel() { # <name> <file=content>...
  local n=$1; shift; local d=$ROOT/$n/web/.next/static/chunks
  install -d -o "$PUB" -g "$PUB" -m 750 "$ROOT/$n" "$ROOT/$n/web" "$ROOT/$n/web/.next" "$ROOT/$n/web/.next/static" "$d"
  for kv in "$@"; do printf '%s\n' "${kv#*=}" > "$d/${kv%%=*}"; chown "$PUB:$PUB" "$d/${kv%%=*}"; done
}
# The publisher runs the release's script from a root-owned, world-readable copy, as the installed deploy does: the checkout's own
# folders are closed to other users.
install -d -m 755 "$ROOT/tools"; install -m 755 "$REPO/ops/publish-static.py" "$ROOT/tools/publish-static.py"
publish() { sudo -u "$PUB" python3 -I "$ROOT/tools/publish-static.py" "$@"; }
served() { curl -sS --max-time 10 -o "$2" -w '%{http_code}' "$URL/_next/static/chunks/$1"; }
expect_bytes() { # <name> <content> : the site answers 200 with exactly this
  local t; t=$(mktemp); [ "$(served "$1" "$t")" = 200 ] || fail "$1 is not served with 200"
  [ "$(cat "$t")" = "$2" ] || fail "$1 is served with other bytes"; rm -f "$t"
}
expect_gone() { local t; t=$(mktemp); [ "$(served "$1" "$t")" != 200 ] || fail "$1 is still served"; rm -f "$t"; }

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
			respond 404
		}
	}
}
C
chmod 644 "$ROOT/Caddyfile" "$ROOT/dazl-static.caddy"
caddy validate --config "$ROOT/Caddyfile" --adapter caddyfile >/dev/null 2>&1 || fail "the Caddyfile is not valid"
install -d -o "$WEB" -m 700 "$ROOT/caddy-data"
sudo -u "$WEB" env HOME=/nonexistent XDG_DATA_HOME="$ROOT/caddy-data" XDG_CONFIG_HOME="$ROOT/caddy-data" nohup caddy run --config "$ROOT/Caddyfile" --adapter caddyfile > "$ROOT/caddy.log" 2>&1 &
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
expect_bytes app-a1.js "old chunk A1"

step "deploy 2: generation B goes live next to A; both generations are served before and after the switch"
mkrel b "app-b1.js=new chunk B1" "shared.js=shared chunk"
publish --no-prune "$STATIC" "$ROOT/a/web" "$ROOT/b/web"
marker || fail "marker_ok refused after publishing B"
expect_bytes app-a1.js "old chunk A1"; expect_bytes app-b1.js "new chunk B1"
publish "$STATIC" "$ROOT/a/web" "$ROOT/b/web"    # after the switch: prune to the two live generations
expect_bytes app-a1.js "old chunk A1"; expect_bytes app-b1.js "new chunk B1"

step "rollback to A: no restart, no copy; A's files and B's files are all still served"
expect_bytes app-a1.js "old chunk A1"; expect_bytes app-b1.js "new chunk B1"

step "refusal: generation C reuses a file name with other bytes; nothing is published and both generations are unchanged"
mkrel c "app-c1.js=chunk C1" "shared.js=DIFFERENT bytes under a published name"
before=$(cd "$STATIC" && find . -type f ! -name dazl-static-probe | sort | xargs sha256sum | sha256sum)
marker_before=$(cat "$STATIC/_next/static/dazl-static-probe")
if publish --no-prune "$STATIC" "$ROOT/b/web" "$ROOT/c/web" 2> "$ROOT/refusal.txt"; then fail "a conflicting name was published"; fi
grep -q "different contents" "$ROOT/refusal.txt" || fail "the refusal did not say why: $(cat "$ROOT/refusal.txt")"
after=$(cd "$STATIC" && find . -type f ! -name dazl-static-probe | sort | xargs sha256sum | sha256sum)
[ "$before" = "$after" ] || fail "the refused deploy changed the served files"
[ "$marker_before" = "$(cat "$STATIC/_next/static/dazl-static-probe")" ] || fail "the refused deploy rewrote the marker"
expect_gone app-c1.js; expect_bytes app-a1.js "old chunk A1"; expect_bytes app-b1.js "new chunk B1"
expect_bytes shared.js "shared chunk"

step "a good C replaces A as the older generation: A's own file goes after the switch, B's and C's stay"
mkrel d "app-d1.js=chunk D1" "shared.js=shared chunk"
publish --no-prune "$STATIC" "$ROOT/b/web" "$ROOT/d/web"; marker || fail "marker_ok refused D"
publish "$STATIC" "$ROOT/b/web" "$ROOT/d/web"
expect_gone app-a1.js; expect_bytes app-b1.js "new chunk B1"; expect_bytes app-d1.js "chunk D1"

step "preflight: a healthy answer with the wrong commit or the wrong instance is refused; the right one passes"
node "$REPO/ops/health-smoke.mjs" "$URL" "$COMMIT" 5000 --instance "$INSTANCE" || fail "the healthy answer was refused"
if node "$REPO/ops/health-smoke.mjs" "$URL" "$(printf 'd%.0s' $(seq 40))" 5000 --instance "$INSTANCE" 2> "$ROOT/c.txt"; then fail "a wrong commit was accepted"; fi
grep -q "expected" "$ROOT/c.txt" || fail "the wrong-commit refusal said nothing: $(cat "$ROOT/c.txt")"
if node "$REPO/ops/health-smoke.mjs" "$URL" "$COMMIT" 5000 --instance ffffffffffff 2> "$ROOT/i.txt"; then fail "a wrong instance was accepted"; fi
grep -q "expected" "$ROOT/i.txt" || fail "the wrong-instance refusal said nothing: $(cat "$ROOT/i.txt")"

step "the packaged staging fixture's preflight comparison, run from the shipped package against the same answers"
PKG=$ROOT/fixture-package; install -d "$PKG"; cp -a "$REPO/ops/staging/fixture-988/." "$PKG/"
fixture_says() { # <expected commit> <expected instance> -> what the packaged comparison says about what the site reports
  HERE_PKG=$PKG FIXTURE_988_SOURCE_ONLY=1 bash -c 'source "$1/fixture-988.sh"; read -r hc inst <<<"$(ready 5 "$2/api/health")"; identity_refusal "$3" "$4" "$hc" "$inst"' _ "$PKG" "$URL" "$1" "$2"
}
[ -z "$(fixture_says "$COMMIT" "$INSTANCE")" ] || fail "the packaged preflight refused the right commit and instance: $(fixture_says "$COMMIT" "$INSTANCE")"
fixture_says "$(printf 'd%.0s' $(seq 40))" "$INSTANCE" | grep -q "health is not ready" || fail "the packaged preflight accepted a wrong commit"
fixture_says "$COMMIT" ffffffffffff | grep -q "reports instance" || fail "the packaged preflight accepted a wrong instance"

step "the web server's identity cannot write the folder it serves"
if sudo -u "$WEB" sh -c "echo x > '$STATIC/_next/static/chunks/app-b1.js'" 2>/dev/null; then fail "$WEB can write the served folder"; fi
pkill -u "$WEB" -x caddy || true
echo "REHEARSAL PASSED"
