#!/usr/bin/env bash
# Rehearses the real production release on a throwaway machine: the two hand-installed files (the installer, ops/release/installer.sh
# as deploy-prod.sh, and run-release.sh) installed byte for byte where the box has them (/usr/local/lib/dazl-prod) with the
# dazl-prod@.service template. The installer unpacks each generation's own ops/ folder from the git origin when the staged entry point stages a release (--staging), and that
# bundle's ops/prod/deploy-prod.sh is run as root, exactly as the installer runs it after a staging pass, which this machine earns on its
# own synthetic staging service first. The steps are
#   1. a release of generation B over the live generation A, through the installed entry point: a synthetic acceptance batch that fails
#      stops it on staging (production unchanged), one that passes lets it go live (staging service, puller and unit are the repository's),
#   2. a rollback to A,
#   3. a refused cutover: generation C's sign-up page names a bundle its build lacks, so the deploy must stop before the switch,
# checking after each step the exact bytes https://dazl.ai serves, what the other generation's port still serves, and that the
# page files of both generations stay served from the publisher's folder (/var/lib/dazl-static, owned by the app user, which
# Caddy serves ahead of the app) through the switch, the refusal and the rollback.
# (The order matters: a candidate that starts takes the spare port, where the rollback target runs, so the refusal comes last.)
#
# Real: the two installed files and the unit (check-installed.sh proves it), the bundles the installer unpacks, systemd, the app user dazl-prod, Caddy running as the
# caddy user from the distribution package with the dazl.ai block in /etc/caddy/Caddyfile, Chromium for the hydration check,
# the prebuilt archives in the layout prod-prebuilt.yml packs (its two tar commands, copied here; a change to that workflow
# runs this one) with its own prebuilt-manifest.mjs.
# Synthetic: the app (app/next-stand-in.js in place of `next start`, app/migrate.js in place of the migrations), its three
# commits in a git origin (each carrying this checkout's ops/ folder, as a release does), the SQLite database and run env, and https://forge.rehearsal.test, which serves that origin and the
# prebuilt assets in place of GitHub. dazl.ai and the forge resolve to this machine and use certificates from Caddy's own local
# authority, which this machine is made to trust (production uses public certificates). The installer and the deploy are given the forge
# as their only settings (DAZL_REPO_URL, PROD_PREBUILT_BASE_URL, PROD_REPO_URL); everything else is its production default.
#
# It rewrites /etc/hosts and /etc/caddy/Caddyfile and creates users, units and production paths, so it refuses to run anywhere
# but a GitHub-hosted runner (GITHUB_ACTIONS=true, RUNNER_ENVIRONMENT=github-hosted) or a container marked
# DAZL_REHEARSAL_CONTAINER=1, and refuses any machine that already has a dazl production path.
# Needs: root, systemd, Caddy (the caddy package), certutil (libnss3-tools), Node 22 at /usr/local/bin, git, curl, python3,
# and REHEARSAL_BROWSERS: a Playwright browsers folder holding the Chromium headless shell, which becomes the app user's
# ~/.cache/ms-playwright, where the box keeps the hydration check's browser. Workflow: .github/workflows/prod-deploy-rehearsal.yml.
set -euo pipefail
umask 022
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
HERE=$REPO/ops/prod-rehearsal
# Everything below, the deploy included, runs from /: commands run as the app user inherit this directory, and git stops when it
# cannot resolve it, as with the runner's checkout inside a home directory the app user cannot enter.
cd /
LIB=/usr/local/lib/dazl-prod
STORE=/usr/local/lib/dazl-release
STATIC=/var/lib/dazl-static
UNIT=/etc/systemd/system/dazl-prod@.service
CADDYFILE=/etc/caddy/Caddyfile
RELEASE_ROOT=/srv/dazl-prod
APP_USER=dazl-prod
APP_HOME=$RELEASE_ROOT/home
DB=$RELEASE_ROOT/dazl-data/dazl-pr16.db
RUN_ENV=$RELEASE_ROOT/dazl-pr16-run.env
STATE=/etc/dazl-ops/prod-state
WORK=/var/lib/dazl-rehearsal
FORGE=$WORK/forge
FORGE_URL=https://forge.rehearsal.test
PUBLIC=https://dazl.ai
PASSED=0

fail() { echo "REHEARSAL FAILED: $*" >&2; exit 1; }
step() { printf '\n== %s\n' "$*"; }
ok() { echo "ok: $*"; }
as_app() { sudo -u "$APP_USER" -- "$@"; }

[ "$(id -u)" = 0 ] || fail "run as root"
throwaway=0
[ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && throwaway=1
[ "${DAZL_REHEARSAL_CONTAINER:-}" = 1 ] && [ -f /.dockerenv ] && throwaway=1
[ "$throwaway" = 1 ] || fail "this rewrites /etc/hosts, /etc/caddy/Caddyfile and the production paths: it runs only on a GitHub-hosted runner or in a container marked DAZL_REHEARSAL_CONTAINER=1; nothing done"
for p in "$LIB" "$STORE" /var/lib/dazl-release "$STATIC" "$UNIT" "$RELEASE_ROOT" /etc/dazl-prod /etc/dazl-ops /var/lib/dazl-prod-backups /var/cache/dazl-prod-prebuilt /var/lib/dazl-ledger "$WORK" /usr/local/lib/dazl-staging /srv/dazl-staging /srv/dazl-staging-releases /etc/dazl-staging /var/lib/dazl-staging /var/lib/dazl-staging-deploy /var/lib/dazl-staging-prebuilt /var/lib/dazl-staging-recovery /var/lib/dazl-staging-backups /var/cache/dazl-staging-prebuilt /etc/systemd/system/dazl-staging.service /etc/systemd/system/dazl-staging-prebuilt.service; do
  [ ! -e "$p" ] || fail "$p already exists: this machine has a dazl production layout or ran a rehearsal before; nothing done"
done
if grep -qs dazl "$CADDYFILE"; then fail "$CADDYFILE already names dazl; nothing done"; fi
for c in caddy certutil git curl ss systemctl sudo python3 flock tar; do command -v "$c" >/dev/null || fail "$c is missing"; done
compgen -G "${REHEARSAL_BROWSERS:-/nonexistent}/chromium_headless_shell-*" >/dev/null || fail "REHEARSAL_BROWSERS must name a Playwright browsers folder with the Chromium headless shell"
# root (through sudo's PATH), the app user and the unit (PATH=/usr/local/bin:...) all take node from here
[ -x /usr/local/bin/node ] && [ -x /usr/local/bin/npm ] || fail "Node 22 and npm must be in /usr/local/bin"
[ "$(/usr/local/bin/node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || fail "/usr/local/bin/node is older than 22 (the hydration check needs its WebSocket)"

on_exit() {
  [ "$PASSED" = 1 ] && return
  echo "---- diagnostics"
  systemctl --no-pager --lines=0 status caddy 'dazl-prod@*' 2>&1 | head -40 || true
  journalctl --no-pager -n 40 -u caddy 2>&1 || true
  journalctl --no-pager -n 60 -u 'dazl-prod@*' 2>&1 || true
  ss -Htlnp '( sport = :80 or sport = :443 or sport = :3104 or sport = :3105 )' 2>&1 | sed 's/^/listening| /' || true
  [ -f "$CADDYFILE" ] && sed 's/^/Caddyfile| /' "$CADDYFILE"
  [ -f "$STATE" ] && sed 's/^/prod-state| /' "$STATE"
}
trap on_exit EXIT

# --- helpers that look at what is served
served() { # <url> <out-file>: prints the HTTP status, or 000 when nothing answers or the transfer did not complete; never follows a redirect
  local code
  if code=$(curl -sS --max-time 15 -o "$2" -w '%{http_code}' "$1" 2>/dev/null); then echo "$code"; else echo 000; fi
}
identity() { # <base-url>: prints "<commit> <instance>" from /api/health, or "- -"
  curl -sS --max-time 10 "$1/api/health" 2>/dev/null | python3 -c 'import json,sys
try: d=json.load(sys.stdin)
except ValueError: d={}
print(d.get("commit") or "-", d.get("instance") or "-")' || echo "- -"
}
declare -A SHA CHUNK
serves() { # <base-url> <generation>: its pages and its bundle answer 200 with exactly the bytes published for that generation
  local base=$1 g=$2 t pth file; t=$(mktemp)
  for pth in / /sign-in /sign-up "/_next/static/chunks/${CHUNK[$g]}"; do
    case $pth in /) file=index.html ;; /_next/*) file=${CHUNK[$g]} ;; *) file=${pth#/}.html ;; esac
    [ "$(served "$base$pth" "$t")" = 200 ] && cmp -s "$t" "$WORK/expect/$g/$file" ||
      fail "$base$pth does not serve generation $g's bytes: $(head -c 300 "$t")"
  done
  rm -f "$t"
  ok "$base serves generation $g's bytes (/, /sign-in, /sign-up and bundle ${CHUNK[$g]})"
}
refused_connection() { # <port>: nothing listens there: curl fails with exit 7 (could not connect), not a half-open or failed transfer, and the unit is down
  local rc=0; curl -sS --max-time 5 -o /dev/null "http://127.0.0.1:$1/api/health" 2>/dev/null || rc=$?
  [ "$rc" = 7 ] && [ "$(systemctl is-active "dazl-prod@$1.service" || true)" != active ]
}
lacks() { # <base-url> <generation>: that generation's bundle is not served there
  local code; code=$(served "$1/_next/static/chunks/${CHUNK[$2]}" /dev/null)
  [ "$code" = 404 ] || fail "$1 answers $code for generation $2's bundle ${CHUNK[$2]}"
  ok "$1 does not serve generation $2's bundle (404)"
}
live_port() { python3 - "$CADDYFILE" <<'PY'
import re, sys
m = re.search(r'(?m)^dazl\.ai, www\.dazl\.ai \{[ \t]*\n(?:[^}\n]*\n)*?[ \t]*reverse_proxy localhost:(\d+)', open(sys.argv[1]).read())
print(m.group(1) if m else '')
PY
}
expect_live() { # <port>
  [ "$(live_port)" = "$1" ] || fail "the dazl.ai block points at :$(live_port), not :$1"
  ok "the dazl.ai block in $CADDYFILE points at :$1"
}
expect_unit() { # <port> <active|inactive> <enabled|disabled>
  local a e; a=$(systemctl is-active "dazl-prod@$1.service" || true); e=$(systemctl is-enabled "dazl-prod@$1.service" || true)
  [ "$a" = "$2" ] && [ "$e" = "$3" ] || fail "dazl-prod@$1 is $a and $e at boot, not $2 and $3"
  ok "dazl-prod@$1 is $a, $e at boot"
}
expect_state() { # <prev-port> <prev-sha> <new-sha> <new-port>
  local want; want=$(printf 'PREV_PORT=%s\nPREV_SHA=%s\nNEW_SHA=%s\nNEW_PORT=%s' "$@")
  [ "$(cat "$STATE")" = "$want" ] || fail "$STATE is: $(tr '\n' ' ' < "$STATE"); expected: $(tr '\n' ' ' <<<"$want")"
  ok "$STATE records live :$4 ($3) and rollback target :$1"
}
installed() { # <log-name> <installer arguments...>: runs the installed installer, which hands over to the current bundle's deploy
  local name=$1 rc=0; shift
  env DAZL_REPO_URL="$FORGE_URL/dazl.git" PROD_PREBUILT_BASE_URL="$FORGE_URL/prod-prebuilt" PROD_REPO_URL="$FORGE_URL/dazl.git" "$LIB/deploy-prod.sh" "$@" > "$WORK/logs/$name.log" 2>&1 || rc=$?
  sed 's/^/    | /' "$WORK/logs/$name.log"
  echo "    deploy-prod.sh $* exited $rc"
  return "$rc"
}
release() { # <log-name> <sha> <batch file>: the whole gate through the installed entry point: staging, the acceptance batch on staging, the pass, then production
  local name=$1 sha=$2 batch=$3 att rc=0 gate=0
  env DAZL_REPO_URL="$FORGE_URL/dazl.git" PROD_PREBUILT_BASE_URL="$FORGE_URL/prod-prebuilt" "$LIB/deploy-prod.sh" --staging "$sha" --checks="$batch" > "$WORK/logs/$name-staging.log" 2>&1 || fail "the installer did not stage $sha: $(tail -3 "$WORK/logs/$name-staging.log")"
  att=$(sed -n 's/^attempt=//p' "$WORK/logs/$name-staging.log"); [ -n "$att" ] || fail "the installer printed no attempt id"
  # staging must be serving this release, deployed by this release's own deploy.sh, before the batch can count for it
  local g letter= c i
  for g in "${!SHA[@]}"; do [ "${SHA[$g]}" != "$sha" ] || letter=$g; done
  read -r c i < <(identity http://127.0.0.1:3200); [ "$c" = "$sha" ] || fail "staging serves $c, not $sha, when its batch is about to run"
  # written only after the healthy switch, so a preflight or a deploy that never went live leaves the previous line
  [ "$(cat /var/lib/dazl-staging-deploy/rehearsal-script 2>/dev/null)" = "$letter $sha" ] || fail "staging did not go live through generation $letter's own deploy.sh"
  ( cd "$STORE/$sha" && node ops/acceptance/run-batch.mjs "$batch" http://127.0.0.1:3200 "$sha" ) > "$WORK/logs/$name-acceptance.log" 2>&1 || gate=1
  sed 's/^/    acceptance| /' "$WORK/logs/$name-acceptance.log"
  if [ "$gate" = 1 ]; then
    env DAZL_REPO_URL="$FORGE_URL/dazl.git" "$LIB/deploy-prod.sh" --unhold "$sha" --checks="$batch" --attempt="$att" > "$WORK/logs/$name-unhold.log" 2>&1 || fail "--unhold failed"
  else
    env DAZL_REPO_URL="$FORGE_URL/dazl.git" "$LIB/deploy-prod.sh" --staged "$sha" --checks="$batch" --attempt="$att" > "$WORK/logs/$name-staged.log" 2>&1 || fail "--staged failed: $(tail -3 "$WORK/logs/$name-staged.log")"
  fi
  installed "$name" "$sha" --checks="$batch" --attempt="$att" || rc=$?
  return "$rc"
}
bundles() { # <base-url> <generation>...: each generation's bundle answers 200 with exactly the bytes its build published
  local base=$1 g t; t=$(mktemp); shift
  for g in "$@"; do
    [ "$(served "$base/_next/static/chunks/${CHUNK[$g]}" "$t")" = 200 ] && cmp -s "$t" "$WORK/expect/$g/${CHUNK[$g]}" ||
      fail "$base does not serve generation $g's bundle ${CHUNK[$g]} with its bytes"
  done
  rm -f "$t"
  ok "$base serves the bundles of generation $* with their exact bytes"
}
logged() { # <log-name> <fixed text>
  grep -qF -- "$2" "$WORK/logs/$1.log" || fail "the $1 log does not say: $2"
}

step "the app user and the production layout, as the #1083 migration left them"
useradd --system --user-group --home-dir "$APP_HOME" --no-create-home --shell /usr/sbin/nologin "$APP_USER"
install -d -o "$APP_USER" -g "$APP_USER" -m 2770 "$RELEASE_ROOT" "$APP_HOME" "$APP_HOME/.cache" "$RELEASE_ROOT/dazl-data"
install -d -o "$APP_USER" -g "$APP_USER" -m 750 /var/lib/dazl-ledger
install -d -m 755 "$WORK" "$WORK/logs" "$WORK/expect" "$FORGE" "$FORGE/prod-prebuilt" "$FORGE/staging-prebuilt"
# The runner image puts the runner user's XDG_CONFIG_HOME and XDG_RUNTIME_DIR in /etc/environment, which every sudo session
# applies: the app user's browser aborts when it cannot write there. A stock Ubuntu box, as production is, has neither line.
sed -i '/^XDG_[A-Z_]*=/d' /etc/environment
[ -z "$(sudo -u "$APP_USER" env | grep '^XDG_' || true)" ] || fail "the app user's sessions still get the runner's XDG_ settings"
cp -a "$REHEARSAL_BROWSERS" "$APP_HOME/.cache/ms-playwright"
chown -R "$APP_USER:$APP_USER" "$APP_HOME/.cache/ms-playwright"
ok "$APP_USER (uid $(id -u "$APP_USER")) owns $RELEASE_ROOT"

step "the installer, run-release.sh and the unit template, byte for byte, where production has them"
install -d -o root -g root -m 755 "$LIB"
install -o root -g root -m 755 "$REPO/ops/release/installer.sh" "$LIB/deploy-prod.sh"
install -o root -g root -m 755 "$REPO/ops/prod/run-release.sh" "$LIB/run-release.sh"
install -o root -g root -m 644 "$REPO/ops/prod/dazl-prod@.service" "$UNIT"
systemctl daemon-reload
bash "$REPO/ops/prod/check-installed.sh" || fail "the installed copies are not the repository's"

step "a synthetic database and run env (the deploy backs the database up and reads the env as data)"
as_app python3 -I -c 'import sqlite3, sys
c = sqlite3.connect(sys.argv[1]); c.execute("create table rehearsal (note text)"); c.execute("insert into rehearsal values (?)", ("synthetic",)); c.commit()' "$DB"
printf 'DB_PATH=%s\nSYSTEM_MAIL_SMTP_URL=smtp://127.0.0.1:2525\nSYSTEM_MAIL_FROM=rehearsal@example.invalid\n' "$DB" > "$WORK/run.env"
install -o "$APP_USER" -g "$APP_USER" -m 600 "$WORK/run.env" "$RUN_ENV"
ok "$DB and $RUN_ENV"
# the folder the deploy publishes both generations' page files to: the app user's, served by Caddy and only read by it
install -d -o "$APP_USER" -g "$APP_USER" -m 755 "$STATIC"

step "dazl.ai and the forge resolve to this machine; a real Caddy, as the caddy user, serves both"
printf '127.0.0.1 dazl.ai www.dazl.ai forge.rehearsal.test\n::1 dazl.ai www.dazl.ai forge.rehearsal.test\n' >> /etc/hosts
for h in dazl.ai www.dazl.ai forge.rehearsal.test; do
  addrs=$(getent ahosts "$h" | awk '{print $1}' | sort -u | tr '\n' ' ')
  [ "$addrs" = "127.0.0.1 " ] || [ "$addrs" = "127.0.0.1 ::1 " ] || [ "$addrs" = "::1 127.0.0.1 " ] || fail "$h resolves to $addrs, not only this machine: refusing to send a deploy's checks there"
done
ok "dazl.ai, www.dazl.ai and forge.rehearsal.test resolve to this machine only"
cat > "$CADDYFILE" <<C
{
	# rehearsal only: certificates from Caddy's own local authority, which this machine trusts
	local_certs
	default_bind 127.0.0.1 [::1]
	skip_install_trust
}

dazl.ai, www.dazl.ai {
	import /etc/caddy/dazl-static.caddy
	reverse_proxy localhost:3104
}

forge.rehearsal.test {
	root * $FORGE
	file_server
}
C
# web/docs/DEPLOY.md, Serve page files ahead of the app: the braces live in the imported file, which the deploy's port reader skips
cat > /etc/caddy/dazl-static.caddy <<C
route /_next/static/* {
	file_server {
		root $STATIC
		pass_thru
	}
}
C
chown root:root "$CADDYFILE" /etc/caddy/dazl-static.caddy; chmod 644 "$CADDYFILE" /etc/caddy/dazl-static.caddy
caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1 || fail "the rehearsal Caddyfile is not valid"
# The hosted runner image's own outbound proxy listens on 127.0.0.2:443, an address the rehearsal's Caddy (bound to 127.0.0.1 and ::1) never uses;
# anything else on these ports is refused.
others=$(ss -Htlnp '( sport = :80 or sport = :443 )' | grep -v '"caddy"' | grep -vE '^LISTEN +[0-9]+ +[0-9]+ +127\.0\.0\.2:443 .*"outbound-proxy"' || true)
[ -z "$others" ] || fail "something other than Caddy listens on :80 or :443: $others"
systemctl restart caddy
CA=$(getent passwd caddy | cut -d: -f6)/.local/share/caddy/pki/authorities/local/root.crt
for _ in $(seq 1 60); do [ -s "$CA" ] && break; sleep 0.5; done
[ -s "$CA" ] || fail "Caddy made no local authority at $CA"
TRUSTED=/usr/local/share/ca-certificates/dazl-rehearsal-caddy-local.crt
install -m 644 "$CA" "$TRUSTED"
update-ca-certificates >/dev/null 2>&1
as_app install -d -m 700 "$APP_HOME/.pki" "$APP_HOME/.pki/nssdb"
as_app certutil -d "sql:$APP_HOME/.pki/nssdb" -N --empty-password
as_app certutil -d "sql:$APP_HOME/.pki/nssdb" -A -t C,, -n dazl-rehearsal-caddy-local -i "$TRUSTED"
[ "$(ps -o user= -p "$(systemctl show -p MainPID --value caddy)" | tr -d ' ')" = caddy ] || fail "Caddy does not run as the caddy user"
ok "Caddy runs as caddy; curl, Python and the app user's browser trust its local authority"

step "the forge: a git origin with three generations, and their prebuilt builds in prod-prebuilt.yml's layout"
SRC=$WORK/src
git init -q --bare -b main "$FORGE/dazl.git"
git init -q -b main "$SRC"
git -C "$SRC" remote add origin "$FORGE/dazl.git"
install -d "$SRC/web"
printf '{\n  "name": "dazl-rehearsal-app",\n  "private": true,\n  "scripts": { "db:migrate": "node rehearsal-migrate.js" }\n}\n' > "$SRC/web/package.json"
cp "$HERE/app/migrate.js" "$SRC/web/rehearsal-migrate.js"
generation() { # <letter> <lockfile version> [names-missing-bundle]
  local g=$1 lock=$2 defect=${3:-} sha b chunk signup_src
  rm -rf "$SRC/ops"; install -d "$SRC/ops"; git -c safe.directory="$REPO" -C "$REPO" archive HEAD ops | tar -x -C "$SRC"   # the committed tree only
  # each generation's own copies of the staging and production deploy scripts say which generation ran them, so a stale installed copy
  # (or a stage that never ran) cannot pass for the release's own scripts
  sed -i "s#^log \"live: \$new\"\$#&\necho \"$g \$new\" > \"\$STATE/rehearsal-script\"#" "$SRC/ops/staging/deploy.sh"
  sed -i "0,/^set -euo pipefail\$/s##set -euo pipefail\necho \"rehearsal-release-script: deploy-prod.sh of generation $g\"#" "$SRC/ops/prod/deploy-prod.sh"
  grep -q "rehearsal-script" "$SRC/ops/staging/deploy.sh" && grep -q "rehearsal-release-script" "$SRC/ops/prod/deploy-prod.sh" || fail "could not mark generation $g's deploy scripts"
  # what the staging path and the synthetic acceptance need in the commit: the migrate and seed steps, a passing and a failing batch
  install -d "$SRC/web/scripts" "$SRC/ops/acceptance/batches" "$SRC/ops/acceptance/checks"
  echo 'console.log("rehearsal seed: nothing to seed")' > "$SRC/web/scripts/staging-seed.mts"
  printf '#!/usr/bin/env bash\necho "synthetic staging check ok"\n' > "$SRC/ops/acceptance/checks/rehearsal-ok.sh"
  printf '#!/usr/bin/env bash\necho "FAIL: synthetic staging check: /sign-up answered 503 on $BASE_URL"\nexit 1\n' > "$SRC/ops/acceptance/checks/rehearsal-bad.sh"
  chmod 755 "$SRC"/ops/acceptance/checks/rehearsal-*.sh
  echo '[ { "issue": 9001, "check": "ops/acceptance/checks/rehearsal-ok.sh" } ]' > "$SRC/ops/acceptance/batches/rehearsal-pass.json"
  echo '[ { "issue": 9002, "check": "ops/acceptance/checks/rehearsal-bad.sh" } ]' > "$SRC/ops/acceptance/batches/rehearsal-fail.json"
  printf 'rehearsal generation %s\n' "$g" > "$SRC/web/GENERATION"
  printf '{\n  "name": "dazl-rehearsal-app",\n  "version": "%s",\n  "lockfileVersion": 3,\n  "requires": true,\n  "packages": { "": { "name": "dazl-rehearsal-app", "version": "%s" } }\n}\n' "$lock" "$lock" > "$SRC/web/package-lock.json"
  git -C "$SRC" add -A
  git -C "$SRC" -c user.name=rehearsal -c user.email=rehearsal@example.invalid commit -q -m "rehearsal generation $g"
  sha=$(git -C "$SRC" rev-parse HEAD); SHA[$g]=$sha
  git -C "$SRC" push -q origin HEAD:main
  git -C "$FORGE/dazl.git" update-server-info   # the forge serves the origin as plain files (git's dumb HTTP)
  b=$WORK/build/$g/web; chunk="app-$g-${sha:0:12}.js"; CHUNK[$g]=$chunk
  install -d "$b/.next/static/chunks" "$b/.next/rehearsal/pages" "$b/node_modules/next/dist/bin" "$b/node_modules/.bin"
  cp "$SRC/web/package-lock.json" "$b/package-lock.json"
  echo "$sha" > "$b/.build-commit"
  echo "rehearsal-$g-${sha:0:12}" > "$b/.next/BUILD_ID"
  # the bundle stands in for React attaching the forms' handlers (the __reactProps$ key with onSubmit the hydration check looks for)
  printf '/* rehearsal generation %s, commit %s */\ndocument.querySelectorAll("form").forEach(function (f) { f["__reactProps$rehearsal"] = { onSubmit: function (e) { e.preventDefault() } } })\n' "$g" "$sha" > "$b/.next/static/chunks/$chunk"
  signup_src=/_next/static/chunks/$chunk
  [ "$defect" != names-missing-bundle ] || signup_src=/_next/static/chunks/app-$g-${sha:0:12}-missing.js
  printf '<!doctype html>\n<html><head><meta charset="utf-8"><title>dazl rehearsal %s</title><script src="/_next/static/chunks/%s" defer></script></head>\n<body><main data-generation="%s" data-commit="%s">Rehearsal generation %s</main></body></html>\n' "$g" "$chunk" "$g" "$sha" "$g" > "$b/.next/rehearsal/pages/index.html"
  printf '<!doctype html>\n<html><head><meta charset="utf-8"><title>Sign in</title><script src="/_next/static/chunks/%s" defer></script></head>\n<body><form action="/api/auth/signin" method="post"><input name="email" type="email"><input name="password" type="password"><button>Sign in</button></form></body></html>\n' "$chunk" > "$b/.next/rehearsal/pages/sign-in.html"
  printf '<!doctype html>\n<html><head><meta charset="utf-8"><title>Sign up</title><script src="%s" defer></script></head>\n<body><form action="/api/auth/signup" method="post"><input name="email" type="email"><input name="password" type="password"><button>Sign up</button></form></body></html>\n' "$signup_src" > "$b/.next/rehearsal/pages/sign-up.html"
  cp "$HERE/app/next-stand-in.js" "$b/node_modules/next/dist/bin/next"; chmod 755 "$b/node_modules/next/dist/bin/next"
  ln -s ../next/dist/bin/next "$b/node_modules/.bin/next"
  printf '{ "name": "next", "version": "0.0.0-rehearsal", "private": true }\n' > "$b/node_modules/next/package.json"
  (cd "$b" && tar -czf "$FORGE/prod-prebuilt/prod-next-$sha.tgz" .next .build-commit && tar -czf "$FORGE/prod-prebuilt/prod-modules-$sha.tgz" node_modules)
  /usr/local/bin/node "$REPO/ops/prod/prebuilt-manifest.mjs" "$FORGE/prod-prebuilt" "$sha" "$b/package-lock.json" >/dev/null
  # the same build as a staging prebuilt, in staging-prebuilt.yml's layout and manifest
  (cd "$b" && tar -czf "$FORGE/staging-prebuilt/staging-next-$sha.tgz" .next .build-commit && tar -czf "$FORGE/staging-prebuilt/staging-modules-$sha.tgz" node_modules)
  python3 - "$FORGE/staging-prebuilt" "$sha" "$b/package-lock.json" "$(/usr/local/bin/node -p process.arch)" "$(/usr/local/bin/node -p process.versions.modules)" "$(/usr/local/bin/node -p process.version)" <<'PY'
import hashlib, json, os, sys
d, sha, lock, arch, abi, ver = sys.argv[1:]
h = lambda f: hashlib.sha256(open(f, 'rb').read()).hexdigest()
e = lambda n: {'file': n, 'sha256': h(os.path.join(d, n)), 'bytes': os.path.getsize(os.path.join(d, n))}
m = {'commit': sha, 'arch': arch, 'node_abi': abi, 'node': ver, 'lock_sha256': h(lock),
     'next': e('staging-next-%s.tgz' % sha), 'modules': e('staging-modules-%s.tgz' % sha), 'run': 'rehearsal'}
open(os.path.join(d, 'staging-prebuilt-%s.json' % sha), 'w').write(json.dumps(m, indent=2) + '\n')
PY
  # what the site must serve for this generation: the bytes in its published archive
  install -d "$WORK/expect/$g"
  for f in index sign-in sign-up; do
    tar -xzOf "$FORGE/prod-prebuilt/prod-next-$sha.tgz" ".next/rehearsal/pages/$f.html" > "$WORK/expect/$g/$f.html"
  done
  tar -xzOf "$FORGE/prod-prebuilt/prod-next-$sha.tgz" ".next/static/chunks/$chunk" > "$WORK/expect/$g/$chunk"
  ok "generation $g: commit $sha${defect:+ ($defect)}"
}
# B's lockfile differs from A's, so deploying it unpacks node_modules from its archive; C's matches A's, so its deploy hard-links them
generation A 1.0.0
generation B 1.1.0
generation C 1.0.0 names-missing-bundle
chmod -R a+rX "$FORGE"
code=$(served "$FORGE_URL/prod-prebuilt/prod-prebuilt-${SHA[A]}.json" /dev/null)
[ "$code" = 200 ] || fail "the forge answers $code over https"
ok "the forge serves the origin and the prebuilt assets over https"

step "a staging service beside production: the repository's own staging puller and unit, a synthetic staging build and database"
SVC=dazl-staging; SROOT=/srv/dazl-staging
useradd --system --user-group --home-dir "$SROOT" --no-create-home --shell /usr/sbin/nologin "$SVC"
install -d -o "$SVC" -g "$SVC" -m 750 "$SROOT" /var/lib/dazl-staging
install -d -m 755 /etc/dazl-staging /srv/dazl-staging-releases
printf 'DAZL_ENV=staging\nPUBLIC_BASE_URL=https://staging.rehearsal.test\nDB_PATH=/var/lib/dazl-staging/app.db\n' > /etc/dazl-staging/env; chmod 600 /etc/dazl-staging/env
sudo -u "$SVC" python3 -I -c 'import sqlite3, sys
c = sqlite3.connect(sys.argv[1]); c.execute("create table rehearsal (note text)"); c.execute("insert into rehearsal values (?)", ("synthetic",)); c.commit()' /var/lib/dazl-staging/app.db
# the installed pair (root-owned, as docs/STAGING.md installs them); a release brings its own copies, which the installer runs from its bundle
install -d -m 755 /usr/local/lib/dazl-staging
install -m 755 "$REPO/ops/staging/pull-prebuilt.sh" /usr/local/lib/dazl-staging/pull-prebuilt.sh
install -m 755 "$REPO/ops/staging/deploy.sh" /usr/local/lib/dazl-staging/deploy.sh
# the repository's unit with only its site-specific settings filled in; the service runs the stand-in for `next start`
sed -e "s#^Environment=PROD_ENV_FILE=.*#Environment=PROD_DB_PATH=$DB#" \
    -e "/^Environment=MIN_FREE_BYTES/a Environment=STAGING_PREBUILT_BASE_URL=$FORGE_URL/staging-prebuilt\nEnvironment=STAGING_REPO_URL=$FORGE_URL/dazl.git\nEnvironment=STAGING_HEALTH_TRIES=12" \
    "$REPO/ops/staging/dazl-staging-prebuilt.service" > /etc/systemd/system/dazl-staging-prebuilt.service
sed "s#^ExecStart=.*#ExecStart=/usr/local/bin/node $SROOT/current/web/node_modules/next/dist/bin/next start -p 3200 -H 127.0.0.1#" "$REPO/ops/staging/dazl-staging.service" > /etc/systemd/system/dazl-staging.service
grep -q '^ExecStart=/usr/local/bin/node ' /etc/systemd/system/dazl-staging.service || fail "the staging unit has no ExecStart to replace"
systemctl daemon-reload
ok "staging: $SVC owns $SROOT, its database and env are synthetic, and the puller and unit are the repository's"

step "generation A is live as production runs it: dazl-prod@3104, enabled at boot, behind the dazl.ai block"
# the app user cannot enter the runner's checkout, so the setup runs a root-owned copy of the release's own script
PULL=$WORK/pull-release.sh; install -m 755 "$REPO/ops/prod/pull-release.sh" "$PULL"
install -m 755 "$REPO/ops/prod/check-hydration.mjs" "$WORK/check-hydration.mjs"
A=${SHA[A]}; DIR_A=$RELEASE_ROOT/dazl-${A:0:8}-prod
env PROD_PREBUILT_BASE_URL="$FORGE_URL/prod-prebuilt" bash "$PULL" fetch "$A"
as_app git clone -q "$FORGE_URL/dazl.git" "$DIR_A"
as_app git -C "$DIR_A" checkout -q "$A"
as_app bash "$PULL" extract "$A" "$DIR_A/web"
as_app sh -c 'umask 077; cat > "$1"' _ "$DIR_A/.release.env" < "$WORK/run.env"
install -d -m 755 /etc/dazl-prod /etc/dazl-prod/ports
printf 'DAZL_RELEASE=%s\n' "$DIR_A" > /etc/dazl-prod/ports/3104.conf
systemctl enable --quiet --now dazl-prod@3104.service
for _ in $(seq 1 60); do read -r c A_INST < <(identity "$PUBLIC"); [ "$c" = "$A" ] && break; sleep 0.5; done
[ "$c" = "$A" ] || fail "$PUBLIC does not answer with generation A ($c)"
[ "$(ps -o user= -p "$(systemctl show -p MainPID --value dazl-prod@3104.service)" | tr -d ' ')" = "$APP_USER" ] || fail "dazl-prod@3104 does not run as $APP_USER"
serves "$PUBLIC" A
# the deploy's own browser check, as the app user, through Caddy: proves a browser is found and trusts the local authority
as_app timeout -k 5 120 /usr/local/bin/node "$WORK/check-hydration.mjs" "$PUBLIC" || fail "the hydration check does not pass on generation A"
expect_unit 3104 active enabled
ok "$PUBLIC answers generation A, instance $A_INST, from dazl-prod@3104 running as $APP_USER"

step "1. deploy through the installed entry point: a failing acceptance batch stops on staging, a passing one goes live"
B=${SHA[B]}
caddy_before=$(sha256sum < "$CADDYFILE")
if release bad-b "$B" ops/acceptance/batches/rehearsal-fail.json; then fail "a release whose acceptance batch failed went live"; fi
grep -qF "FAIL: synthetic staging check: /sign-up answered 503" "$WORK/logs/bad-b-acceptance.log" || fail "the failed batch printed no reason"
logged bad-b "has no current pass on staging"
read -r c i < <(identity "$PUBLIC"); [ "$c $i" = "$A $A_INST" ] || fail "the refused release changed what $PUBLIC serves ($c $i)"
[ "$(sha256sum < "$CADDYFILE")" = "$caddy_before" ] || fail "the refused release changed $CADDYFILE"
expect_live 3104; refused_connection 3105 || fail "the refused release started a server on :3105"
serves "$PUBLIC" A
ok "the failed acceptance batch stopped $B on staging: its reason was printed, and production still serves generation A, instance $A_INST"
release deploy-b "$B" ops/acceptance/batches/rehearsal-pass.json || fail "the installed entry point did not release generation B after a passing batch"
logged deploy-b "rehearsal-release-script: deploy-prod.sh of generation B"
logged deploy-b "10/10 DONE: dazl.ai now $B on :3105"
! grep -qF "hard-linked" "$WORK/logs/deploy-b.log" || fail "the deploy of B hard-linked node_modules from A although B's lockfile differs"
ok "B's node_modules were unpacked from its own archive (its lockfile differs from A's)"
logged deploy-b "NOT CHECKED: this box has no home-page bridge"
expect_live 3105
read -r c B_INST < <(identity "$PUBLIC"); [ "$c" = "$B" ] || fail "$PUBLIC reports $c, not generation B"
serves "$PUBLIC" B
bundles "$PUBLIC" A B
read -r c i < <(identity http://127.0.0.1:3104); [ "$c $i" = "$A $A_INST" ] || fail ":3104 is not the same generation A process ($c $i)"
serves http://127.0.0.1:3104 A
expect_unit 3105 active enabled
expect_unit 3104 active disabled
expect_state 3104 "$A" "$B" 3105

step "2. rollback: deploy-prod.sh --rollback puts generation A back, still running, without a restart"
installed rollback --rollback || fail "deploy-prod.sh --rollback did not roll back"
logged rollback "ROLLED BACK: dazl.ai now $A on :3104"
logged rollback "NOT CHECKED: this box has no home-page bridge"
expect_live 3104
read -r c i < <(identity "$PUBLIC"); [ "$c $i" = "$A $A_INST" ] || fail "$PUBLIC is not the same generation A process ($c $i)"
serves "$PUBLIC" A
bundles "$PUBLIC" A B
read -r c i < <(identity http://127.0.0.1:3105); [ "$c $i" = "$B $B_INST" ] || fail ":3105 is not the same generation B process ($c $i)"
serves http://127.0.0.1:3105 B
expect_unit 3104 active enabled
expect_unit 3105 active disabled
expect_state 3105 "$B" "$A" 3104

step "3. refused cutover: generation C's sign-up page names a bundle its build lacks; the deploy stops before the switch"
C=${SHA[C]}
caddy_before=$(sha256sum < "$CADDYFILE")
backups_before=$(find /etc/caddy -maxdepth 1 -name 'Caddyfile.bak-ops-*' | wc -l)
if release refuse-c "$C" ops/acceptance/batches/rehearsal-pass.json; then fail "deploy-prod.sh put a build whose sign-up page names a missing bundle live"; fi
logged refuse-c "the sign-up pages check failed on :3105; NOT switching (dazl.ai still on :3104)"
[ "$(sha256sum < "$CADDYFILE")" = "$caddy_before" ] || fail "the refused deploy changed $CADDYFILE"
# every switch, even one switched straight back, first saves a Caddyfile.bak-ops-* copy
[ "$(find /etc/caddy -maxdepth 1 -name 'Caddyfile.bak-ops-*' | wc -l)" = "$backups_before" ] || fail "the refused deploy switched Caddy (a new Caddyfile backup appeared)"
ok "$CADDYFILE is unchanged and was never switched"
logged refuse-c "node_modules hard-linked from the live release (same lockfile)"
read -r c i < <(identity "$PUBLIC"); [ "$c $i" = "$A $A_INST" ] || fail "$PUBLIC is not the same generation A process ($c $i)"
serves "$PUBLIC" A
lacks "$PUBLIC" C
bundles "$PUBLIC" A B
refused_connection 3105 || fail "the refused candidate on :3105 is not stopped"
ok "nothing answers on :3105: the refused candidate was stopped"
expect_unit 3104 active enabled
expect_unit 3105 inactive disabled
# C needed :3105, where the rollback target B ran, so the deploy stopped B and cleared the rollback target
expect_state none "" "$A" 3104

step "the deploy's own status read agrees"
"$LIB/deploy-prod.sh" --status > "$WORK/logs/status.log" 2>&1 || fail "deploy-prod.sh --status failed: $(cat "$WORK/logs/status.log")"
sed 's/^/    | /' "$WORK/logs/status.log"
logged status "live port (Caddy dazl.ai, www.dazl.ai): 3104"

PASSED=1
printf '\nREHEARSAL PASSED: deploy, rollback and refused cutover of the real deploy-prod.sh; dazl.ai served the expected generation'"'"'s exact bytes after each\n'
