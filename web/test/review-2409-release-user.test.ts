// Review of #2409 (CodeRabbit, the #1083 backup finding, the rest of it): the live release's code runs only as the release's
// owner. After the migration the app user owns the releases, so no installer runs their code as ubuntu (NOPASSWD sudo),
// and the owner's scripts install from the checkout, never from the release. Real bash against a temporary release.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir, userInfo } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ops = fileURLToPath(new URL("../../ops/", import.meta.url))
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
  // no live record: the releases on disk decide, never a default
  const empty = mkdtempSync(path.join(tmpdir(), "rel-none-"))
  const noRecord = { LIVE_CADDYFILE: "/nonexistent/Caddyfile", LIVE_PORTCONF_DIR: "/nonexistent", RELEASE_ROOTS: empty }
  assert.equal(releaseUser(noRecord, "").status, 3, "no release anywhere: a genuine first install, the caller keeps its default")
  mkdirSync(path.join(empty, "dazl-89abcdef-prod"))
  const found = releaseUser(noRecord, "")
  assert.deepEqual([found.status, found.stdout.trim()], [0, me], "no live record, one owner on disk: that owner")
  assert.equal(releaseUser(noRecord, me === "root" ? "nobody" : "root").status, 1, "and no other user")
})

test("both installers take the user from the release and refuse another one before changing anything", () => {
  for (const f of ["backup/install-prod.sh", "backup/install-prod-offhost.sh"]) {
    const s = readFileSync(ops + f, "utf8")
    assert.match(s, /source "\$HERE\/release-user\.sh"/, f)
    assert.match(s, /if owner=\$\(release_user "\$USER_GIVEN"\); then APP_USER=\$owner/, f)
    assert.match(s, /3\) echo "note: no release exists yet/, `${f}: only exit 3 keeps the default`)
    assert.match(s, /\*\) die "cannot tell who owns the releases/, `${f}: anything else stops`)
    const firstChange = s.search(/^\s*(?:install -d|chown |own )/m) // the first step that changes the box
    assert.ok(firstChange > 0 && s.indexOf("release_user \"") < firstChange, `${f}: decided before anything is changed`)
  }
})

for (const [dir, ownerScript, installer, archiveRoots] of [
  ["backup", "install-offhost-backup.sh", "install-prod-offhost.sh", ["backup"]],
  ["uptime", "install-downtime-alert.sh", "install.sh", ["health-smoke.mjs", "uptime"]],
] as const) {
  test(`#2409: the ${dir} owner script sends the checkout installer with exactly its required archive roots`, (t) => {
    const scratch = mkdtempSync(path.join(tmpdir(), "owner-archive-"))
    t.after(() => rmSync(scratch, { recursive: true, force: true }))
    const manifest = path.join(scratch, "members"), key = path.join(scratch, "unused.s3.env")
    writeFileSync(key, "")
    writeFileSync(path.join(scratch, "scp"), "#!/bin/sh\nexit 0\n", { mode: 0o700 })
    // Stop at the archive upload: neither wrapper may reach the remote install or send an alert.
    const archiveCaptured = 42
    writeFileSync(path.join(scratch, "ssh"), `#!/bin/sh\ntar -tzf - > "$ARCHIVE_MEMBERS" || exit\nexit ${archiveCaptured}\n`, { mode: 0o700 })

    const f = path.join(ops, "owner", ownerScript)
    const sent = spawnSync("bash", [f, key], {
      env: { NODE_ENV: "test", PATH: `${scratch}:${process.env.PATH}`, HOME: scratch, DAZL_SSH_HOST: "installer.invalid", ARCHIVE_MEMBERS: manifest },
      encoding: "utf8",
    })
    assert.equal(sent.status, archiveCaptured, `${ownerScript}: ${sent.error ?? sent.stderr}`)
    const members = readFileSync(manifest, "utf8").split("\n").filter(Boolean)
    assert.deepEqual([...new Set(members.map(member => member.split("/")[0]))].sort(), archiveRoots)
    assert.ok(members.includes(`${dir}/${installer}`), "the checkout installer is in the archive")

    const script = readFileSync(f, "utf8")
    assert.doesNotMatch(script, /bash "\$REL\//, ownerScript)
    assert.match(script, new RegExp(`bash "\\$D/${dir}/`), ownerScript)
  })
}
