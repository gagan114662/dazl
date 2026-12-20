// Review of #2409 (CodeRabbit, the #1083 backup finding, the rest of it): the live release's code runs only as the release's
// owner. After the migration the app user owns the releases, so no installer runs their code as ubuntu (NOPASSWD sudo),
// and the owner's scripts install from the checkout, never from the release. Real bash against a temporary release.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir, userInfo } from "node:os"
import path from "node:path"

const ops = new URL("../../ops/", import.meta.url).pathname
const me = userInfo().username
function live() {
  const t = mkdtempSync(path.join(tmpdir(), "rel-user-")), rel = path.join(t, "dazl-0123abcd-prod")
  mkdirSync(path.join(rel, "web/scripts/backup"), { recursive: true }); mkdirSync(path.join(rel, "ops/backup"), { recursive: true })
  writeFileSync(path.join(rel, "web/scripts/backup/create-backup.ts"), ""); writeFileSync(path.join(rel, "ops/backup/run-backup.sh"), "")
  mkdirSync(path.join(t, "ports")); writeFileSync(path.join(t, "ports/3105.conf"), `DAZL_RELEASE=${rel}\n`)
  writeFileSync(path.join(t, "Caddyfile"), "dazl.ai, www.dazl.ai {\n\treverse_proxy localhost:3105\n}\n")
  return { LIVE_CADDYFILE: path.join(t, "Caddyfile"), LIVE_PORTCONF_DIR: path.join(t, "ports") }
}
const releaseUser = (env: Record<string, string>, given: string) =>
  spawnSync("bash", ["-c", `source "${ops}backup/release-user.sh"; release_user "$1"`, "_", given], { env: { ...process.env, ...env }, encoding: "utf8" })

test("the live release's code runs as its owner: no user given or the owner is fine, any other user is refused", () => {
  const env = live()
  for (const given of ["", me]) { const r = releaseUser(env, given); assert.deepEqual([r.status, r.stdout.trim()], [0, me], `given "${given}"`) }
  const other = releaseUser(env, me === "root" ? "nobody" : "root")
  assert.equal(other.status, 1); assert.equal(other.stdout, ""); assert.match(other.stderr, /never run as/)
  const none = releaseUser({ LIVE_CADDYFILE: "/nonexistent/Caddyfile", LIVE_PORTCONF_DIR: "/nonexistent" }, "")
  assert.equal(none.status, 2, "no live release: told apart, so a first install is not blocked")
})

test("both installers take the user from the release and refuse another one before changing anything", () => {
  for (const f of ["backup/install-prod.sh", "backup/install-prod-offhost.sh"]) {
    const s = readFileSync(ops + f, "utf8")
    assert.match(s, /source "\$HERE\/release-user\.sh"/, f)
    assert.match(s, /if owner=\$\(release_user "\$USER_GIVEN"\); then APP_USER=\$owner/, f)
    const firstChange = s.search(/^\s*(?:install -d|chown |own )/m) // the first step that changes the box
    assert.ok(firstChange > 0 && s.indexOf("release_user \"") < firstChange, `${f}: decided before anything is changed`)
  }
})

test("the owner's scripts install from the checkout, never by running the release's copy as root", () => {
  for (const [f, dir] of [["owner/install-offhost-backup.sh", "backup"], ["owner/install-downtime-alert.sh", "uptime"]]) {
    const s = readFileSync(ops + f, "utf8")
    assert.doesNotMatch(s, /bash "\$REL\//, f)
    assert.match(s, new RegExp(`tar -C "\\$REPO/ops" -czf - ${dir} \\| ssh`), f)
    assert.match(s, new RegExp(`bash "\\$D/${dir}/`), f)
  }
})
