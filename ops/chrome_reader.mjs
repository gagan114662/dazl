// A page reader for websites that refuse plain HTTP readers (order F5).
//
// POST /read {"url": "https://..."} loads the page in headless Chrome with an ordinary browser's user agent, waits (at
// most about fifteen seconds) for the network to go quiet, and answers {ok, title, text, links, ...}: the title and the
// visible text, cut at 200 KB. GET /health says the service is up. Free, no key, no account.
//
// What it will not do: load an address that is not a public website (loopback, private, link-local and metadata
// addresses are refused, for the page, every redirect and every request the page makes); read a page the site's
// robots.txt disallows; load more than a few pages at once or two pages of one website without a pause; solve a captcha.
// A page already read is answered from memory for six hours.
//
// Run: node ops/chrome_reader.mjs   (listens on 127.0.0.1 only; see ops/dazl-chrome-reader.service)
import http from 'node:http'
import net from 'node:net'
import dns from 'node:dns/promises'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

export const CHROME = process.env.DAZL_CHROME_PATH || '/opt/google/chrome/chrome'
const HERE = path.dirname(fileURLToPath(import.meta.url))
// playwright-core is the only dependency and is not part of the repository: DAZL_PLAYWRIGHT_CORE names its directory.
export function playwrightPath() {
  const places = [process.env.DAZL_PLAYWRIGHT_CORE, path.join(HERE, 'node_modules/playwright-core'), '/home/ubuntu/dazl-chrome-reader/node_modules/playwright-core',
    '/home/ubuntu/.hermes/cache/scratch/dazl-buyer-home-20261211/ui-tools/node_modules/playwright-core'].filter(Boolean)
  return places.find(place => existsSync(place)) ?? places[0]
}

const TEXT_CAP = 200_000, LINK_CAP = 200, PAGE_TTL_MS = 6 * 3600_000, FAIL_TTL_MS = 10 * 60_000, ROBOTS_TTL_MS = 3600_000
const PORTS = ['', '80', '443', '8080', '8443']
const INSIDE = new net.BlockList()
for (const [prefix, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) INSIDE.addSubnet(prefix, bits, 'ipv4')
for (const [prefix, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32]]) INSIDE.addSubnet(prefix, bits, 'ipv6')

/** True for anything that is not a public internet address (and for anything that is not an address at all). */
export function isPrivateAddress(address) {
  const ip = String(address).replace(/^\[|\]$/g, '')
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1]
  if (mapped) return isPrivateAddress(mapped)
  const family = net.isIP(ip)
  if (!family) return true
  if (family === 6 && /^::ffff:/i.test(ip)) return true
  return INSIDE.check(ip, family === 4 ? 'ipv4' : 'ipv6')
}

const resolve = host => dns.lookup(host, { all: true, verbatim: true })
// Names that are never a public website, whatever they resolve to.
const insideName = host => !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home|corp|test|invalid|onion)$/.test(host)

/** Whether an address may be loaded: a public http(s) website, by every address its name resolves to. */
export async function checkTarget(raw, lookup = resolve, ports = PORTS) {
  let url
  try { url = new URL(String(raw)) } catch { return { ok: false } }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !ports.map(String).includes(url.port)) return { ok: false }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (net.isIP(host)) { if (isPrivateAddress(host)) return { ok: false } }
  else {
    if (insideName(host)) return { ok: false }
    try {
      const found = await lookup(host)
      if (!found.length || found.some(entry => isPrivateAddress(entry.address))) return { ok: false }
    } catch { return { ok: false } }
  }
  url.hash = ''
  return { ok: true, url: url.href, host, origin: url.origin, path: url.pathname + url.search }
}

/** Whether robots.txt allows a path. The rules for every reader (`*`) and any rules that name this reader (`dazl`) both
 *  apply: the stricter reading, since the page is fetched by a browser on a program's behalf. Longest rule wins; an
 *  equal Allow beats a Disallow. No file, or one that is not a robots file, allows everything. */
export function robotsAllows(file, pathAndQuery) {
  if (typeof file !== 'string') return true
  const rules = []; let agents = [], inRules = false
  for (const line of file.split(/\r?\n/)) {
    const [, field, value] = /^\s*([a-z-]+)\s*:\s*([^#]*)/i.exec(line) ?? []
    if (!field) continue
    const name = field.toLowerCase(), text = value.trim()
    if (name === 'user-agent') { if (inRules) { agents = []; inRules = false } agents.push(text.toLowerCase()) }
    else if (name === 'allow' || name === 'disallow') {
      inRules = true
      if (text && agents.some(agent => agent === '*' || agent.includes('dazl'))) rules.push({ allow: name === 'allow', pattern: text })
    }
  }
  let best = null
  for (const rule of rules) {
    const anchored = rule.pattern.endsWith('$'), body = anchored ? rule.pattern.slice(0, -1) : rule.pattern
    const matcher = new RegExp('^' + body.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (anchored ? '$' : ''))
    if (!matcher.test(pathAndQuery)) continue
    if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) best = rule
  }
  return best ? best.allow : true
}

const CHALLENGE_TITLE = /^(?:just a moment|attention required|access denied|checking your browser|one moment|please wait|security check|pardon our interruption|are you a robot)/i
const CHALLENGE_TEXT = /verif(?:y|ying) (?:that )?you are (?:a )?human|enable javascript and cookies to continue|unusual traffic from your|complete the security check|press and hold/i
const looksChallenged = (title, text) => CHALLENGE_TITLE.test(title.trim()) || (text.length < 1500 && CHALLENGE_TEXT.test(text))

function capped(text) {
  let out = text.length > TEXT_CAP ? text.slice(0, TEXT_CAP) : text
  for (let bytes = Buffer.byteLength(out); bytes > TEXT_CAP; bytes = Buffer.byteLength(out)) out = out.slice(0, Math.floor(out.length * TEXT_CAP / bytes))
  return out
}

/** The reader without the browser: checks, robots, limits and the cache around a `load(url, may, signal)` function. */
export function createReader(options = {}) {
  const { lookup = resolve, tabs = 2, maxWaiting = 20, hostGapMs = 3000, deadlineMs = 40_000, maxCached = 200, clock = Date.now, ports = PORTS } = options
  const load = options.load ?? chromeLoader()
  const allowedPorts = [...PORTS, ...ports.map(String)]
  const target = url => checkTarget(url, lookup, allowedPorts)
  const robots = options.robots ?? robotsFetcher(target, load)
  const pages = new Map(), robotFiles = new Map(), inflight = new Map(), hosts = new Map(), waiting = []
  let active = 0, served = 0, loaded = 0
  // What the page itself may request: public addresses only. data: and blob: never leave the browser.
  const may = async url => /^(?:data|blob|about):/i.test(url) || (await target(url)).ok
  const slot = () => active < tabs ? (active++, Promise.resolve()) : new Promise(go => waiting.push(go))
  const release = () => { const next = waiting.shift(); if (next) next(); else active-- }
  // Two reads of one website start at least hostGapMs apart, whichever tabs they run in.
  const pause = host => {
    const before = hosts.get(host) ?? Promise.resolve()
    hosts.set(host, before.then(() => new Promise(done => setTimeout(done, hostGapMs)))); if (hosts.size > 2000) hosts.delete(hosts.keys().next().value)
    return before
  }
  const keep = (key, value, ttl) => { pages.delete(key); pages.set(key, { until: clock() + ttl, value }); while (pages.size > maxCached) pages.delete(pages.keys().next().value) }
  const allowedByRobots = async at => {
    let known = robotFiles.get(at.origin)
    if (!known || known.until <= clock()) {
      let file = null, down = false
      try { file = await robots(at.origin) } catch { down = true }  // unreachable or failing robots.txt: do not read the site for now
      known = { until: clock() + (down ? FAIL_TTL_MS : ROBOTS_TTL_MS), file, down }
      robotFiles.set(at.origin, known); if (robotFiles.size > 2000) robotFiles.delete(robotFiles.keys().next().value)
    }
    return !known.down && robotsAllows(known.file, at.path)
  }
  async function fresh(at) {
    if (waiting.length >= maxWaiting) return { ok: false, error: 'busy' }
    await slot()
    try {
      await pause(at.host)
      if (!await allowedByRobots(at)) return { ok: false, error: 'robots' }
      const stop = new AbortController(); let timer
      const started = Date.now(); loaded++
      const got = await Promise.race([load(at.url, may, stop.signal), new Promise(done => { timer = setTimeout(() => done('timeout'), deadlineMs) })]).finally(() => clearTimeout(timer))
      if (got === 'timeout') { stop.abort(); return { ok: false, error: 'timeout' } }
      const final = got.final_url && got.final_url !== at.url ? await target(got.final_url) : at
      if (!final.ok) return { ok: false, error: 'refused_address' }
      const title = String(got.title ?? '').slice(0, 300), whole = String(got.text ?? '').replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n').trim()
      if ([401, 403, 429, 503].includes(got.status) || looksChallenged(title, whole)) return { ok: false, error: 'blocked', status: got.status }
      if (got.status >= 400) return { ok: false, error: 'http_error', status: got.status }
      if (whole.length < 50) return { ok: false, error: 'empty', status: got.status }
      const text = capped(whole)
      return { ok: true, url: at.url, final_url: final.url, status: got.status, title, text, truncated: text.length < whole.length, links: [...new Set(got.links ?? [])].filter(link => /^https?:\/\//i.test(link)).slice(0, LINK_CAP), ms: Date.now() - started }
    } catch { return { ok: false, error: 'error' } } finally { release() }
  }
  return {
    async read(raw) {
      served++
      const at = await target(raw)
      if (!at.ok) return { ok: false, error: 'refused_address', cached: false }
      const hit = pages.get(at.url)
      if (hit && hit.until > clock()) return { ...hit.value, cached: true }
      let run = inflight.get(at.url)
      if (!run) {
        run = fresh(at).then(value => { if (value.ok) keep(at.url, value, PAGE_TTL_MS); else if (['blocked', 'empty', 'http_error', 'timeout'].includes(value.error)) keep(at.url, value, FAIL_TTL_MS); return value }).finally(() => inflight.delete(at.url))
        inflight.set(at.url, run)
      }
      return { ...await run, cached: false }
    },
    stats: () => ({ cached: pages.size, loading: active, waiting: waiting.length, asked: served, loaded }),
    close: async () => { await load.close?.() },
  }
}

// robots.txt, fetched plainly first. A website that refuses plain readers often refuses this request too; then the file
// is read through the browser, like the page would be. No file (404 and the like) means no rules; a server error or an
// unreachable site throws, and the caller leaves the site alone for a while.
function robotsFetcher(target, load) {
  return async origin => {
    const address = origin + '/robots.txt'
    let status = 0, body = ''
    try {
      let next = address, response
      for (let hop = 0; hop < 4; hop++) {
        if (!(await target(next)).ok) throw new Error('refused_address')
        response = await fetch(next, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (compatible; dazl-reader/1.0)', accept: 'text/plain,*/*;q=0.5' }, signal: AbortSignal.timeout(8000) })
        const to = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
        if (!to) break
        next = new URL(to, next).href
      }
      status = response.status; body = status === 200 ? (await response.text()).slice(0, 500_000) : ''
    } catch { status = 0 }
    if (status === 0 || [401, 403, 429].includes(status)) {
      const seen = await load(address, async url => (await target(url)).ok, AbortSignal.timeout(20_000))
      status = seen.status; body = seen.text ?? ''
      if ([401, 403, 429].includes(status) || looksChallenged(String(seen.title ?? ''), body)) return null  // the wall, not an answer: treated as no file, like any other 4xx
    }
    if (status >= 500 || status === 0) throw new Error('robots_unavailable')
    return status === 200 ? body : null
  }
}

// Every connection Chrome makes goes through this proxy, inside this process: the page, each redirect, each request the
// page makes, by whatever means. It resolves the name itself, refuses unless every address is public, and connects to the
// address it checked, so a redirect to an inside address is never sent and a name cannot resolve differently for Chrome
// than it did for the check. `pin` (tests only) connects a named host to a given address.
export function guardProxy({ lookup = resolve, pin = {} } = {}) {
  const vet = async name => {
    const host = String(name).replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
    if (Object.hasOwn(pin, host)) return pin[host]
    if (net.isIP(host)) return isPrivateAddress(host) ? null : host
    if (insideName(host)) return null
    try { const found = await lookup(host); return found.length && !found.some(entry => isPrivateAddress(entry.address)) ? found[0].address : null } catch { return null }
  }
  const proxy = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url), address = url.protocol === 'http:' ? await vet(url.hostname) : null
      if (!address) { response.writeHead(403); return response.end() }
      const headers = { ...request.headers, host: url.host }; delete headers['proxy-connection']
      const onward = http.request({ host: address, port: url.port || 80, method: request.method, path: url.pathname + url.search, headers }, answer => { response.writeHead(answer.statusCode ?? 502, answer.headers); answer.pipe(response) })
      onward.setTimeout(20_000, () => onward.destroy()); onward.on('error', () => response.destroy()); request.pipe(onward)
    } catch { response.destroy() }
  })
  proxy.on('connect', async (request, socket, head) => {
    socket.on('error', () => {})
    const [, host, port] = /^(.+):(\d+)$/.exec(request.url ?? '') ?? []
    const address = host ? await vet(host) : null
    if (!address) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    const onward = net.connect(Number(port), address, () => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); onward.write(head); onward.pipe(socket); socket.pipe(onward) })
    onward.setTimeout(20_000, () => { if (onward.connecting) onward.destroy() }); onward.on('error', () => socket.destroy()); socket.on('close', () => onward.destroy())
  })
  return proxy
}

/** Loads a page in headless Chrome. One browser, started on first use and again if it dies; a new private context
 *  (no cookies or storage kept) for every page. */
export function chromeLoader({ executablePath = CHROME, navMs = 15_000, lookup = resolve, pin = {} } = {}) {
  let starting = null, proxy = null
  const browser = () => {
    starting ??= (async () => {
      const { chromium } = createRequire(import.meta.url)(playwrightPath())
      proxy = guardProxy({ lookup, pin })
      const port = await new Promise((done, failed) => { proxy.once('error', failed); proxy.listen(0, '127.0.0.1', () => done(proxy.address().port)) })
      const started = await chromium.launch({ executablePath, headless: true, chromiumSandbox: process.env.DAZL_CHROME_READER_NO_SANDBOX !== '1',
        // <-loopback> removes Chrome's built-in "localhost goes direct" exception, so those requests reach the proxy and are refused.
        args: [`--proxy-server=http://127.0.0.1:${port}`, '--proxy-bypass-list=<-loopback>', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp',
          '--disable-blink-features=AutomationControlled', '--no-first-run', '--disable-extensions', '--disable-background-networking', '--disable-sync', '--mute-audio', '--disable-dev-shm-usage'] })
      started.on('disconnected', () => { starting = null; proxy?.close(); proxy = null })
      return started
    })().catch(error => { starting = null; proxy?.close(); proxy = null; throw error })
    return starting
  }
  const load = async (url, may, signal) => {
    const chrome = await browser()
    const agent = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome.version().split('.')[0]}.0.0.0 Safari/537.36`
    const context = await chrome.newContext({ userAgent: agent, locale: 'en-CA', viewport: { width: 1366, height: 900 }, acceptDownloads: false, serviceWorkers: 'block' })
    const end = () => context.close().catch(() => {})
    signal?.addEventListener('abort', end, { once: true })
    try {
      await context.routeWebSocket?.(/.*/, socket => socket.close())
      await context.route('**/*', async route => {
        const request = route.request()
        // Pictures, video and fonts are not text. The address check here is the second one: the proxy is the first.
        if (['image', 'media', 'font'].includes(request.resourceType()) || !await may(request.url()).catch(() => false)) return route.abort('blockedbyclient').catch(() => {})
        return route.continue().catch(() => {})
      })
      const tab = await context.newPage(), started = Date.now()
      const response = await tab.goto(url, { waitUntil: 'domcontentloaded', timeout: navMs })
      await tab.waitForLoadState('networkidle', { timeout: Math.max(1000, navMs - (Date.now() - started)) }).catch(() => {})
      const seen = async () => ({ title: await tab.title().catch(() => ''), text: await tab.evaluate(() => document.body?.innerText ?? '').catch(() => '') })
      let now = await seen()
      // A browser check that passes by itself (no puzzle) replaces the page within a few seconds: wait for that, briefly.
      for (let waited = 0; waited < 6 && looksChallenged(now.title, now.text) && !signal?.aborted; waited++) { await tab.waitForTimeout(1000); now = await seen() }
      const links = await tab.evaluate(cap => [...new Set([...document.querySelectorAll('a[href]')].map(a => a.href).filter(href => /^https?:/i.test(href)))].slice(0, cap), LINK_CAP).catch(() => [])
      const challenged = looksChallenged(now.title, now.text)
      return { status: challenged && response?.status() === 200 ? 403 : response?.status() ?? 0, final_url: tab.url(), title: now.title, text: now.text.slice(0, TEXT_CAP * 2), links }
    } finally { signal?.removeEventListener('abort', end); await end() }
  }
  load.close = async () => { const running = starting; starting = null; if (running) await (await running.catch(() => null))?.close().catch(() => {}); proxy?.close(); proxy = null }
  return load
}

/** The HTTP face. When a token is set every /read must carry it; without one the listen address (loopback) is the guard. */
export function createServer(reader, { token = '' } = {}) {
  const answer = (response, status, body) => { const text = JSON.stringify(body); response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' }); response.end(text) }
  const authorised = request => {
    if (!token) return true
    const given = Buffer.from(String(request.headers.authorization ?? '')), wanted = Buffer.from('Bearer ' + token)
    return given.length === wanted.length && timingSafeEqual(given, wanted)
  }
  return http.createServer(async (request, response) => {
    try {
      const route = new URL(request.url ?? '/', 'http://reader').pathname
      if (request.method === 'GET' && route === '/health') return answer(response, 200, { ok: true, ...reader.stats() })
      if (request.method !== 'POST' || route !== '/read') return answer(response, 404, { error: 'not_found' })
      if (!authorised(request)) return answer(response, 401, { error: 'unauthorised' })
      let body = ''
      for await (const chunk of request) { body += chunk; if (body.length > 8192) return answer(response, 400, { error: 'invalid_request' }) }
      let url
      try { url = JSON.parse(body).url } catch { /* answered below */ }
      if (typeof url !== 'string' || !url || url.length > 2000) return answer(response, 400, { error: 'invalid_request' })
      return answer(response, 200, await reader.read(url))
    } catch { try { answer(response, 500, { error: 'error' }) } catch { /* the caller has gone */ } }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.DAZL_CHROME_READER_PORT) || 48904
  const reader = createReader({ tabs: Math.min(3, Math.max(1, Number(process.env.DAZL_CHROME_READER_TABS) || 2)) })
  const server = createServer(reader, { token: process.env.DAZL_CHROME_READER_TOKEN ?? '' })
  server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ type: 'chrome_reader_listening', port })))
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { server.close(); reader.close().finally(() => process.exit(0)) })
}
