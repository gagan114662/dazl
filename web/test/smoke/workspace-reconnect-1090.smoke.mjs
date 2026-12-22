// #1090: exercise a revoked-grant response through the app's refresh, stall alert and reconnect paths.
// The OAuth provider, SMTP inbox and operator receiver are isolated stand-ins; no external mail is sent.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { randomBytes } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { mkdirSync } from 'node:fs'
import { sqliteDb } from '../../lib/db/client.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { completeOAuth, getAccessToken, startOAuth } from '../../lib/gmail/oauth.ts'
import { sendWorkspaceStallAlerts, workspaceStallReasons } from '../../lib/ops/workspace-stalls.ts'
import { loadPlaywright, newContext, root, startServer } from './harness.mjs'

const require = createRequire(`${root}/package.json`)
const Database = require('better-sqlite3')
const { chromium } = loadPlaywright()
const owner = 'smoke-user'
const address = 'smoke@example.test'
const master = randomBytes(32)
const oauthEnv = { GOOGLE_CLIENT_ID: 'local-client', GOOGLE_CLIENT_SECRET: 'local-secret', PUBLIC_BASE_URL: 'https://dazl.test' }
const tokenReply = () => new Response(JSON.stringify({ refresh_token: 'local-refresh', scope: 'openid email https://www.googleapis.com/auth/gmail.send', id_token: `x.${Buffer.from(JSON.stringify({ email: address, email_verified: true })).toString('base64url')}.y` }))
const connect = async raw => {
  const state = new URL(startOAuth(raw, owner, { env: oauthEnv })).searchParams.get('state')
  assert.ok(state)
  await completeOAuth(raw, owner, 'local-code', state, { env: oauthEnv, master, fetchImpl: async () => tokenReply() })
}
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
const close = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
const receivedMail = []
const recipients = []
const receivedAlerts = []
const smtp = createTcpServer(socket => {
  let input = '', data = null
  socket.setEncoding('utf8')
  socket.write('220 localhost ESMTP\r\n')
  socket.on('data', chunk => {
    input += chunk
    for (;;) {
      const end = input.indexOf('\r\n')
      if (end < 0) break
      const line = input.slice(0, end); input = input.slice(end + 2)
      if (data !== null) {
        if (line === '.') { receivedMail.push(data); data = null; socket.write('250 accepted\r\n') }
        else data += `${line}\n`
      } else if (/^(EHLO|HELO)\b/i.test(line)) socket.write('250-localhost\r\n250 SIZE 1048576\r\n')
      else if (/^DATA$/i.test(line)) { data = ''; socket.write('354 send data\r\n') }
      else if (/^QUIT$/i.test(line)) socket.end('221 bye\r\n')
      else if (/^RCPT TO:/i.test(line)) { recipients.push(line.match(/<([^>]+)>/)?.[1]); socket.write('250 ok\r\n') }
      else if (/^(MAIL FROM|RSET|NOOP)\b/i.test(line)) socket.write('250 ok\r\n')
      else socket.write('500 unsupported\r\n')
    }
  })
})
const operator = createHttpServer((request, response) => {
  let body = ''
  request.setEncoding('utf8')
  request.on('data', chunk => { body += chunk })
  request.on('end', () => { receivedAlerts.push(JSON.parse(body)); response.writeHead(204).end() })
})
let app, browser, raw
try {
  const smtpPort = await listen(smtp)
  const operatorPort = await listen(operator)
  app = await startServer({ prepare: async path => {
    const db = new Database(path)
    try { migrateAllSqlite(db); await connect(db) } finally { db.close() }
  } })
  raw = new Database(app.dbPath)
  const db = sqliteDb(raw)
  const env = { SYSTEM_MAIL_SMTP_URL: `smtp://127.0.0.1:${smtpPort}`, SYSTEM_MAIL_FROM: 'dazl@example.test', OPS_ALERT_WEBHOOK_URL: 'https://alerts.example.test/hook', PUBLIC_BASE_URL: 'https://dazl.test' }
  const localAlertFetch = async (_url, init) => fetch(`http://127.0.0.1:${operatorPort}/hook`, init)
  const now = Math.floor(Date.now() / 1000)
  const shots = process.env.SHOTS
  if (shots) mkdirSync(shots, { recursive: true })
  browser = await chromium.launch()
  const context = await newContext(browser, app)
  const page = await context.newPage()
  await page.goto(`${app.base}/app`, { waitUntil: 'networkidle' })
  assert.equal(await page.getByTestId('workspace-stalls').count(), 0)
  if (shots) await page.screenshot({ path: `${shots}/before.png` })

  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM outreach_messages').get().n, 0)
  await assert.rejects(getAccessToken(raw, owner, { env: oauthEnv, master, fetchImpl: async () => new Response('{"error":"invalid_grant"}', { status: 400 }) }), /grant_revoked/)
  assert.equal(raw.prepare('SELECT status FROM gmail_accounts WHERE tenant_id = ?').get(owner).status, 'needs_reconnect')
  assert.deepEqual(await sendWorkspaceStallAlerts(db, { now: now - 3601, env, fetchImpl: localAlertFetch }), { mail: 0, operator: 0 })
  assert.deepEqual(await sendWorkspaceStallAlerts(db, { now, env, fetchImpl: localAlertFetch }), { mail: 1, operator: 1 })
  assert.deepEqual(await workspaceStallReasons(db, owner, now, env), ['gmail_reconnect'])
  await page.reload({ waitUntil: 'networkidle' })
  await page.getByTestId('workspace-stalls').getByText('Gmail needs reconnecting before dazl can send your emails.').waitFor()
  if (shots) await page.screenshot({ path: `${shots}/stalled.png` })
  assert.equal(receivedMail.length, 1)
  assert.deepEqual(recipients, [address])
  assert.match(receivedMail[0], /Gmail needs reconnecting/)
  assert.equal(receivedAlerts.length, 1)
  assert.equal(receivedAlerts[0].type, 'workspace_stall')
  assert.deepEqual(receivedAlerts[0].counts, { gmail_reconnect: 1 })
  assert.equal(receivedAlerts[0].workspaces.length, 1)
  assert.match(receivedAlerts[0].workspaces[0].tenant_hash, /^[a-f0-9]{12}$/)
  assert.deepEqual(receivedAlerts[0].workspaces[0].reasons, ['gmail_reconnect'])
  assert.doesNotMatch(JSON.stringify(receivedAlerts[0]), /smoke@example\.test|smoke-user/)
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM outreach_messages').get().n, 0)

  await connect(raw)
  assert.equal(raw.prepare('SELECT status FROM gmail_accounts WHERE tenant_id = ?').get(owner).status, 'active')
  assert.deepEqual(await workspaceStallReasons(db, owner, now, env), [])
  await page.reload({ waitUntil: 'networkidle' })
  assert.equal(await page.getByTestId('workspace-stalls').count(), 0)
  if (shots) await page.screenshot({ path: `${shots}/reconnected.png` })
  console.log('PASS #1090: invalid_grant detection, Home notice, local SMTP and operator receivers, and reconnect; the one-hour threshold was advanced in the isolated scheduler clock. No external OAuth, operator endpoint, email or production workspace was used.')
} finally {
  raw?.close()
  await browser?.close()
  app?.stop()
  if (smtp.listening) await close(smtp)
  if (operator.listening) await close(operator)
}
