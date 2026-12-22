import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const workflow = readFileSync(new URL('../workflows/offhost-uptime.yml', import.meta.url), 'utf8')
const ping = workflow.split('  ping:\n')[1].split('\n  deep:')[0].split('        run: |\n')[1].replace(/^ {10}/gm, '')
const sha = 'a'.repeat(40)
const green = JSON.stringify({ ok: true, commit: sha })
const red = JSON.stringify({ ok: false, commit: sha })

test('#2253 off-host alert logs success only when Telegram acknowledges the request', () => {
  const senders = [...workflow.matchAll(/^ {10}send\(\) \{\n[\s\S]+?^ {10}\}/gm)]
  assert.equal(senders.length, 2)
  const dir = mkdtempSync(join(tmpdir(), 'offhost-alert-'))
  try {
    writeFileSync(join(dir, 'curl'), [
      '#!/bin/sh',
      'touch curl-called',
      'case " $* " in *" -o /dev/null "*) ;; *) printf "%s\\n" "$FIXTURE_BODY" ;; esac',
      'printf "%s" "$FIXTURE_STATUS"',
      'exit "$FIXTURE_EXIT"',
    ].join('\n') + '\n', { mode: 0o755 })
    for (const [index, [sender]] of senders.entries()) {
      const sendUrl = 'https://api.telegram.org/botfixture-token/sendMessage'
      const run = (body, status = 200, exit = 0, url = sendUrl + '?chat_id=123') => spawnSync('bash', ['-cu', sender.replace(/^ {10}/gm, '') + '\nsend "Fixture alert"'], {
        cwd: dir, encoding: 'utf8', timeout: 3000,
        env: { PATH: dir + delimiter + process.env.PATH, FIXTURE_BODY: body, FIXTURE_STATUS: String(status), FIXTURE_EXIT: String(exit),
          OPS_ALERT_WEBHOOK_URL: url },
      })
      const ok = run('{"ok":true,"result":{"message_id":1}}')
      assert.equal(ok.status, 0, `sender ${index}: ${ok.stdout}${ok.stderr}`)
      const channel = run('{"ok":true}', 200, 0, sendUrl + '?message_thread_id=2&chat_id=%40fixture_channel')
      assert.equal(channel.status, 0, channel.stdout + channel.stderr)
      for (const [body, status, exit] of [
        ['{"ok":false,"description":"fixture-private-response"}', 200, 0],
        ['<html>fixture-private-response</html>', 200, 0],
        ['{"ok":true}\n{"ok":true}', 200, 0],
        ['{"ok":true}', 429, 0],
        ['{"ok":true}', 200, 28],
      ]) {
        const failed = run(body, status, exit)
        assert.equal(failed.status, 1, `sender ${index}: ${failed.stdout}${failed.stderr}`)
        assert.match(failed.stdout, /alert not confirmed/)
        assert.doesNotMatch(failed.stdout + failed.stderr, /fixture-private-response|fixture-token|alert accepted/)
      }
      assert.match(ok.stdout, /alert accepted by Telegram/)
      for (const url of [
        sendUrl.replace('/sendMessage', '/getMe') + '?chat_id=123',
        sendUrl,
        sendUrl + '?chat_id=not-a-chat',
        sendUrl + '?chat_id=123&chat_id=456',
      ]) {
        const marker = join(dir, 'curl-called')
        rmSync(marker, { force: true })
        const failed = run('{"ok":true}', 200, 0, url)
        assert.equal(failed.status, 1, `sender ${index}: ${failed.stdout}${failed.stderr}`)
        assert.equal(existsSync(marker), false)
        assert.doesNotMatch(failed.stdout + failed.stderr, /fixture-token|alert accepted/)
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#2253 off-host ping requires one healthy JSON response from a successful request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'offhost-ping-'))
  try {
    writeFileSync(join(dir, 'curl'), '#!/bin/sh\nprintf "%s" "$FIXTURE_BODY" > health.json\nprintf "%s" "${FIXTURE_CODE:-200}"\nexit "$FIXTURE_EXIT"\n', { mode: 0o755 })
    writeFileSync(join(dir, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const run = (body, code = 0, httpCode = 200) => spawnSync('bash', ['-c', ping], {
      cwd: dir, encoding: 'utf8', timeout: 3000,
      env: { PATH: dir + delimiter + process.env.PATH, FIXTURE_BODY: body, FIXTURE_EXIT: String(code), FIXTURE_CODE: String(httpCode),
        HEALTH_URL: 'https://fixture.invalid', GITHUB_REPOSITORY: 'example/repo', GITHUB_WORKSPACE: fileURLToPath(new URL('../..', import.meta.url)) },
    })
    const good = run(green)
    assert.equal(good.status, 0, good.stdout + good.stderr)
    assert.match(good.stdout, /production is up/)
    // Intent (review, one health verdict): this job's call of the shared judge gives the shared readiness vectors' answers
    for (const v of JSON.parse(readFileSync(new URL('../../ops/health-judge-vectors.json', import.meta.url), 'utf8')).vectors) {
      const r = run(typeof v.body === 'string' ? v.body : JSON.stringify(v.body), 0, v.status)
      assert.equal(r.status === 0, v.ready, `${v.name}: ${r.stdout}`)
    }
    // Intent (review, off-host verdict): a judge that is missing prints nothing, and nothing must never read as "up".
    const noJudge = spawnSync('bash', ['-c', ping], { cwd: dir, encoding: 'utf8', timeout: 3000,
      env: { PATH: dir + delimiter + process.env.PATH, FIXTURE_BODY: green, FIXTURE_EXIT: '0', FIXTURE_CODE: '200', HEALTH_URL: 'https://fixture.invalid', GITHUB_REPOSITORY: 'example/repo', GITHUB_WORKSPACE: dir } })
    assert.equal(noJudge.status, 1, noJudge.stdout + noJudge.stderr)
    assert.doesNotMatch(noJudge.stdout, /production is up/)
    for (const [body, code] of [[red, 0], [`<html>${green}</html>`, 0], [`${red}\n${green}`, 0],
      [`${green}\n${green}`, 0], [`${green}\n${red}`, 0], [JSON.stringify({ ok: true, commit: 'g'.repeat(40) }), 0],
      [JSON.stringify({ ok: 'true', commit: sha }), 0], [JSON.stringify({ ok: true, commit: sha + '\n' }), 0], [green, 28]]) {
      const bad = run(body, code)
      assert.equal(bad.status, 1, bad.stdout + bad.stderr)
      assert.doesNotMatch(bad.stdout, /production is up/)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
