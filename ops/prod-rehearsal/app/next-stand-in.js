#!/usr/bin/env node
// Rehearsal stand-in for `next start` (ops/prod-rehearsal/rehearse.sh). It is packed as node_modules/next/dist/bin/next in a
// synthetic prebuilt build, so the installed run-release.sh starts it exactly as it starts Next on the box:
// `./node_modules/.bin/next start -p <port> -H 127.0.0.1` from a release's web/ folder, as the unit's main process.
// It answers only what the deploy asks of a release, from that release's own unpacked build:
//   /api/health   200 {"ok":true,"commit":<.build-commit>,"instance":<new for every process>}
//   / /sign-in /sign-up   the generation's pages under .next/rehearsal/pages
//   /app          307 to /sign-in, as the signed-out app answers
//   /_next/static/*   the files under .next/static
// Never shipped: only the rehearsal packs it, and nothing in production reads this folder.
'use strict'
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const args = process.argv.slice(2)
const opt = name => { const i = args.indexOf(name); return i > 0 ? args[i + 1] : undefined }
const port = Number(opt('-p'))
const host = opt('-H')
if (args[0] !== 'start' || !Number.isInteger(port) || !host) {
  console.error('usage: next start -p <port> -H <host>')
  process.exit(2)
}
const commit = fs.readFileSync('.build-commit', 'utf8').trim()
// A build that carries this marker starts but never answers healthy: the staging rehearsal's release that must be rolled back.
const unhealthy = fs.existsSync(path.join('.next', 'rehearsal-unhealthy'))
// The deploy tells a restarted or replaced process from the one it checked by this id.
const instance = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`
const build = path.resolve('.next')
const staticRoot = path.join(build, 'static') + path.sep
const PAGES = { '/': 'index.html', '/sign-in': 'sign-in.html', '/sign-up': 'sign-up.html' }
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' }

function notFound(res) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('not found\n')
}

function sendFile(res, file) {
  fs.readFile(file, (err, body) => {
    if (err) return notFound(res)
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'content-length': body.length })
    res.end(body)
  })
}

http.createServer((req, res) => {
  const p = new URL(req.url, 'http://localhost').pathname
  if (p === '/api/health') {
    const body = JSON.stringify({ ok: !unhealthy, commit, instance })
    if (unhealthy) console.log(`rehearsal stand-in: commit ${commit} answered /api/health with 503 (unhealthy build)`)
    res.writeHead(unhealthy ? 503 : 200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
    return res.end(body)
  }
  if (p === '/app') {
    res.writeHead(307, { location: '/sign-in' })
    return res.end()
  }
  if (PAGES[p]) return sendFile(res, path.join(build, 'rehearsal', 'pages', PAGES[p]))
  if (p.startsWith('/_next/static/')) {
    const file = path.resolve(staticRoot, '.' + p.slice('/_next/static'.length))
    if (file.startsWith(staticRoot)) return sendFile(res, file)
  }
  notFound(res)
}).listen(port, host, () => console.log(`rehearsal stand-in: commit ${commit} on ${host}:${port}, instance ${instance}`))

process.on('SIGTERM', () => process.exit(0))
