// Order F5: a page reader for websites that refuse plain HTTP readers. It loads the page in headless Chrome and returns
// the title and the visible text. These tests use no network: the browser is replaced by a function, except the last
// test, which drives real Chrome against a server in this process and is skipped where Chrome is not installed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync } from 'node:fs'
import net from 'node:net'
import { isPrivateAddress, checkTarget, robotsAllows, createReader, createServer, chromeLoader, guardProxy, CHROME, playwrightPath } from './chrome_reader.mjs'

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }]
const page = (over = {}) => ({ status: 200, final_url: null, title: 'Fixture Realty', text: 'Fixture Realty sells homes in Fixtureville. '.repeat(10), links: ['https://fixture.example/team'], ...over })
const reader = (over = {}) => createReader({ lookup: publicLookup, robots: async () => null, hostGapMs: 0, load: async () => page(), ...over })

test('private, loopback, link-local and metadata addresses are recognised, in both families', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::7f00:1', 'ff02::1', 'not-an-ip']) assert.equal(isPrivateAddress(ip), true, ip)
  for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPrivateAddress(ip), false, ip)
})

test('only a public web address is accepted: no other scheme, credentials, odd port, bare name, or name that resolves inside', async () => {
  const ok = await checkTarget('https://Fixture.example/a?b=1#frag', publicLookup)
  assert.equal(ok.ok, true); assert.equal(ok.url, 'https://fixture.example/a?b=1')
  const refused = async (url, lookup = publicLookup) => (await checkTarget(url, lookup)).ok
  for (const url of ['ftp://fixture.example/', 'file:///etc/passwd', 'javascript:alert(1)', 'https://user:pw@fixture.example/', 'http://localhost/', 'http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/', 'https://intranet/', 'https://fixture.example:22/', 'https://fixture.example:6379/', 'https://x.internal/', 'https://x.local/', 'not a url', '', 'http://2130706433/', 'http://0x7f.1/']) assert.equal(await refused(url), false, url)
  assert.equal(await refused('https://rebind.example/', async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.7', family: 4 }]), false, 'one private answer among several refuses the name')
  assert.equal(await refused('https://gone.example/', async () => { throw new Error('ENOTFOUND') }), false)
  assert.equal(await refused('https://fixture.example:8443/'), true)
})

test('robots.txt is honoured: the longest matching rule wins, a group that names this reader applies as well as the general one, no file means allowed', () => {
  const file = 'User-agent: *\nDisallow: /private/\nAllow: /private/open\nDisallow: /*.pdf$\n\nUser-agent: dazl-reader\nDisallow: /only-us/\n\nUser-agent: Googlebot\nDisallow: /\n'
  assert.equal(robotsAllows(file, '/'), true); assert.equal(robotsAllows(file, '/private/x'), false); assert.equal(robotsAllows(file, '/private/open/day'), true)
  assert.equal(robotsAllows(file, '/files/a.pdf'), false); assert.equal(robotsAllows(file, '/files/a.pdf?x=1'), true)
  assert.equal(robotsAllows(file, '/only-us/x'), false, 'the group that names this reader applies')
  assert.equal(robotsAllows(file, '/private/x'), false, 'and the general group still applies with it: the stricter reading')
  assert.equal(robotsAllows('User-agent: *\nDisallow: /\n', '/anything'), false)
  assert.equal(robotsAllows('User-agent: *\nDisallow:\n', '/anything'), true)
  assert.equal(robotsAllows(null, '/anything'), true); assert.equal(robotsAllows('<html>not a robots file</html>', '/x'), true)
})

test('a page is loaded once and then answered from the cache; a failure is remembered for a shorter time', async () => {
  let loads = 0, now = 0
  const r = reader({ clock: () => now, load: async url => { loads++; return url.includes('down') ? { status: 403, title: 'Access denied', text: 'no', links: [] } : page() } })
  const first = await r.read('https://fixture.example/about')
  assert.equal(first.ok, true); assert.equal(first.title, 'Fixture Realty'); assert.match(first.text, /sells homes/); assert.equal(first.cached, false)
  const again = await r.read('https://fixture.example/about#team')
  assert.equal(again.cached, true); assert.equal(loads, 1)
  assert.deepEqual(await r.read('https://fixture.example/down'), { ok: false, error: 'blocked', status: 403, cached: false })
  assert.equal((await r.read('https://fixture.example/down')).cached, true); assert.equal(loads, 2)
  now += 11 * 60_000; await r.read('https://fixture.example/down'); assert.equal(loads, 3, 'a failure is tried again after ten minutes')
  await r.read('https://fixture.example/about'); assert.equal(loads, 3)
  now += 7 * 3600_000; await r.read('https://fixture.example/about'); assert.equal(loads, 4, 'a page is read again after six hours')
})

test('nothing private is ever loaded, robots.txt is asked before the page, and a disallowed page is not loaded', async () => {
  const asked = []; let loads = 0
  const r = reader({ load: async () => { loads++; return page() }, robots: async origin => { asked.push(origin); return 'User-agent: *\nDisallow: /members/\n' } })
  assert.deepEqual(await r.read('http://127.0.0.1:3131/api'), { ok: false, error: 'refused_address', cached: false })
  assert.deepEqual(await r.read('file:///etc/passwd'), { ok: false, error: 'refused_address', cached: false })
  assert.deepEqual(asked, [], 'a refused address is not even asked for its robots file'); assert.equal(loads, 0)
  assert.equal((await r.read('https://fixture.example/members/list')).error, 'robots'); assert.equal(loads, 0)
  assert.equal((await r.read('https://fixture.example/team')).ok, true); assert.equal((await r.read('https://fixture.example/contact')).ok, true)
  assert.deepEqual(asked, ['https://fixture.example'], 'the robots file is fetched once per website')
})

test('a page that ends up at a private address after redirects is refused, and its text is not returned', async () => {
  const r = reader({ lookup: async host => [{ address: host === 'inside.example' ? '10.0.0.9' : '93.184.216.34', family: 4 }], load: async () => page({ final_url: 'https://inside.example/admin', text: 'internal admin console '.repeat(30) }) })
  assert.deepEqual(await r.read('https://fixture.example/go'), { ok: false, error: 'refused_address', cached: false })
})

test('the loader is told which sub-requests it may make: public ones only', async () => {
  let allowed
  const r = reader({ lookup: async host => [{ address: host.endsWith('inside.example') ? '192.168.0.4' : '93.184.216.34', family: 4 }], load: async (url, may) => { allowed = may; return page() } })
  await r.read('https://fixture.example/')
  assert.equal(await allowed('https://cdn.fixture.example/app.js'), true); assert.equal(await allowed('http://api.inside.example/v1'), false)
  assert.equal(await allowed('http://169.254.169.254/latest'), false); assert.equal(await allowed('data:text/plain,hi'), true); assert.equal(await allowed('file:///etc/passwd'), false)
})

test('at most the configured number of pages load at once, and two reads of one website keep a gap', async () => {
  let active = 0, peak = 0; const at = {}
  const r = reader({ tabs: 2, hostGapMs: 80, load: async url => { active++; peak = Math.max(peak, active); (at[new URL(url).hostname] ??= []).push(Date.now()); await new Promise(done => setTimeout(done, 30)); active--; return page() } })
  await Promise.all([...Array.from({ length: 5 }, (_, i) => r.read(`https://site${i}.example/`)), r.read('https://same.example/a'), r.read('https://same.example/b'), r.read('https://same.example/c')])
  assert.equal(peak, 2)
  const same = at['same.example']; assert.equal(same.length, 3); assert.ok(same[1] - same[0] >= 75 && same[2] - same[1] >= 75, 'gap between reads of one website: ' + same.map(t => t - same[0]))
})

test('the same address asked twice at once is loaded once; a full queue answers busy instead of piling up', async () => {
  let loads = 0, release; const hold = new Promise(done => { release = done })
  const r = reader({ tabs: 1, maxWaiting: 2, load: async () => { loads++; await hold; return page() } })
  const a = r.read('https://fixture.example/1'), twin = r.read('https://fixture.example/1')
  const b = r.read('https://fixture.example/2'), c = r.read('https://fixture.example/3')
  await new Promise(done => setTimeout(done, 20))
  assert.deepEqual(await r.read('https://fixture.example/4'), { ok: false, error: 'busy', cached: false })
  release(); const got = await Promise.all([a, twin, b, c])
  assert.ok(got.every(g => g.ok)); assert.equal(loads, 3)
  assert.equal((await r.read('https://fixture.example/4')).ok, true, 'busy is not remembered')
})

test('long text is cut at the cap, a browser failure is an error not a crash, and an empty or challenge page is not a page', async () => {
  const r = reader({ load: async url => { if (url.includes('crash')) throw new Error('Target closed'); if (url.includes('empty')) return page({ text: ' \n ' }); if (url.includes('challenge')) return page({ title: 'Just a moment...', text: 'Verifying you are human. This may take a few seconds. '.repeat(5) }); return page({ text: 'é'.repeat(300_000), links: Array.from({ length: 500 }, (_, i) => 'https://fixture.example/' + i) }) } })
  const big = await r.read('https://fixture.example/big')
  assert.ok(Buffer.byteLength(big.text) <= 200_000, 'capped in bytes: ' + Buffer.byteLength(big.text)); assert.ok(big.text.length > 90_000); assert.equal(big.truncated, true); assert.equal(big.links.length, 200)
  assert.deepEqual(await r.read('https://fixture.example/crash'), { ok: false, error: 'error', cached: false })
  assert.equal((await r.read('https://fixture.example/empty')).error, 'empty'); assert.equal((await r.read('https://fixture.example/challenge')).error, 'blocked')
  assert.equal((await r.read('https://fixture.example/fine')).ok, true)
})

test('a load that never finishes is given up on, and its tab is free for the next page', async () => {
  let n = 0
  const r = reader({ tabs: 1, deadlineMs: 60, load: async () => (++n === 1 ? new Promise(() => {}) : page()) })
  assert.deepEqual(await r.read('https://fixture.example/hangs'), { ok: false, error: 'timeout', cached: false })
  assert.equal((await r.read('https://fixture.example/next')).ok, true)
})

test('the cache is bounded', async () => {
  const r = reader({ maxCached: 5 })
  for (let i = 0; i < 12; i++) await r.read('https://fixture.example/p' + i)
  assert.equal(r.stats().cached, 5)
})

const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)))
test('the service answers POST /read with the page, refuses a bad request, and asks for its token when one is set', async () => {
  const server = createServer(reader(), { token: 'fixture-token' }); const port = await listen(server)
  const post = (body, headers = { authorization: 'Bearer fixture-token' }, path = '/read', method = 'POST') => fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'POST' ? body : undefined })
  try {
    const ok = await post(JSON.stringify({ url: 'https://fixture.example/about' })); assert.equal(ok.status, 200)
    const body = await ok.json(); assert.equal(body.ok, true); assert.equal(body.title, 'Fixture Realty'); assert.equal(body.url, 'https://fixture.example/about')
    assert.equal((await post(JSON.stringify({ url: 'https://fixture.example/about' }), {})).status, 401); assert.equal((await post('{}', { authorization: 'Bearer wrong' })).status, 401)
    assert.equal((await post('not json')).status, 400); assert.equal((await post(JSON.stringify({ url: 7 }))).status, 400); assert.equal((await post(JSON.stringify({ url: 'x'.repeat(5000) }))).status, 400)
    const refused = await post(JSON.stringify({ url: 'http://127.0.0.1/' })); assert.equal(refused.status, 200); assert.deepEqual(await refused.json(), { ok: false, error: 'refused_address', cached: false })
    assert.equal((await post(null, {}, '/health', 'GET')).status, 200, 'health needs no token and loads nothing'); assert.equal((await post(null, undefined, '/other', 'GET')).status, 404)
  } finally { server.close() }
  const open = createServer(reader(), {}); const p2 = await listen(open)
  try { assert.equal((await fetch(`http://127.0.0.1:${p2}/read`, { method: 'POST', body: JSON.stringify({ url: 'https://fixture.example/' }) })).status, 200, 'no token configured: loopback callers only, by the listen address') } finally { open.close() }
})

test('the proxy every browser connection goes through refuses inside addresses and names that resolve inside, for tunnels and plain requests', async () => {
  const hits = []; const inside = http.createServer((request, response) => { hits.push(request.url); response.end('INSIDE') }); const insidePort = await listen(inside)
  const proxy = guardProxy({ lookup: async host => [{ address: host === 'rebind.example' ? '127.0.0.1' : '93.184.216.34', family: 4 }], pin: { 'pinned.test-only': '127.0.0.1' } }); const port = await listen(proxy)
  const tunnel = to => new Promise(done => { const socket = net.connect(port, '127.0.0.1', () => socket.write(`CONNECT ${to} HTTP/1.1\r\nHost: ${to}\r\n\r\n`)); socket.once('data', data => { done(String(data).split('\r\n')[0]); socket.destroy() }); socket.on('error', () => done('refused: error')); socket.on('close', () => done('refused: closed')) })
  const plain = to => new Promise(done => { const request = http.request({ host: '127.0.0.1', port, path: to, agent: false, headers: { host: new URL(to).host } }, response => { let body = ''; response.on('data', chunk => { body += chunk }); response.on('end', () => done([response.statusCode, body])) }); request.on('error', () => done([0, ''])); request.end() })
  try {
    for (const to of [`127.0.0.1:${insidePort}`, `localhost:${insidePort}`, `[::1]:${insidePort}`, '169.254.169.254:80', '10.0.0.1:443', `rebind.example:${insidePort}`, 'garbage']) assert.match(await tunnel(to), /403|refused/, to)
    for (const to of [`http://127.0.0.1:${insidePort}/x`, `http://rebind.example:${insidePort}/x`, `http://localhost:${insidePort}/x`]) assert.deepEqual(await plain(to), [403, ''], to)
    assert.deepEqual(hits, [], 'nothing inside was reached')
    assert.match(await tunnel(`pinned.test-only:${insidePort}`), /200/); assert.deepEqual(await plain(`http://pinned.test-only:${insidePort}/page?a=1`), [200, 'INSIDE']); assert.deepEqual(hits, ['/page?a=1'])
  } finally { proxy.closeAllConnections(); proxy.close(); inside.closeAllConnections(); inside.close() }
})

const canDrive = existsSync(CHROME) && existsSync(playwrightPath())
test('real Chrome: text written by the page\'s own script is read, private sub-requests are stopped, robots.txt is obeyed', { skip: canDrive ? false : 'Chrome or playwright-core is not installed here' }, async () => {
  const hits = []
  const site = http.createServer((request, response) => {
    hits.push(request.url)
    if (request.url === '/robots.txt') return response.end('User-agent: *\nDisallow: /members/\n')
    if (request.url === '/secret') return response.end('SECRET-INSIDE')
    if (request.url === '/hop') { response.writeHead(302, { location: `http://127.0.0.1:${site.address().port}/secret?via=redirect` }); return response.end() }
    if (request.url === '/name-hop') { response.writeHead(302, { location: `http://inside.localtest.me:${site.address().port}/secret?via=name` }); return response.end() }
    response.setHeader('content-type', 'text/html')
    response.end(`<html><head><title>Harbour Realty</title></head><body><h1>Harbour Realty</h1><a href="/team">Our team</a><div id="late"></div><div style="display:none">hidden words</div>
      <script>setTimeout(()=>{document.getElementById('late').textContent='Rendered by script: call Jordan Fixture on 555-0100. '+'More about the brokerage. '.repeat(12)},300);fetch('http://127.0.0.1:${site.address().port}/secret').then(r=>r.text()).then(t=>{document.body.append(t)}).catch(()=>{document.body.append(' sub-request stopped')})</script></body></html>`)
  })
  const port = await listen(site), base = `http://localtest.me:${port}`
  // Test wiring only: the page's own name is treated as public so Chrome may load it from this process; every other
  // name and address keeps the real rule, so the page's request to 127.0.0.1 must be stopped. There is no such switch in the service.
  const lookup = async host => [{ address: host === 'localtest.me' ? '93.184.216.34' : '127.0.0.1', family: 4 }]
  const load = chromeLoader({ pin: { 'localtest.me': '127.0.0.1' } })
  const r = createReader({ lookup, load, hostGapMs: 0, ports: [port], robots: async origin => (await fetch(`http://127.0.0.1:${port}/robots.txt`)).text() })
  try {
    const got = await r.read(base + '/')
    assert.equal(got.ok, true, JSON.stringify(got).slice(0, 300)); assert.equal(got.title, 'Harbour Realty')
    assert.match(got.text, /Rendered by script: call Jordan Fixture on 555-0100/); assert.doesNotMatch(got.text, /hidden words/); assert.doesNotMatch(got.text, /SECRET-INSIDE/); assert.match(got.text, /sub-request stopped/)
    assert.deepEqual(got.links, [base + '/team']); assert.equal(hits.includes('/secret'), false, 'the private sub-request never left the browser')
    // A public page that redirects inside: the browser must not even make the request, by address or by a name that resolves inside.
    for (const hop of ['/hop', '/name-hop']) { const sent = await r.read(base + hop); assert.equal(sent.ok, false, hop); assert.doesNotMatch(JSON.stringify(sent), /SECRET-INSIDE/) }
    assert.deepEqual(hits.filter(h => h.startsWith('/secret')), [], 'no redirect reached the private address')
    const before = hits.length
    assert.equal((await r.read(base + '/members/list')).error, 'robots'); assert.equal(hits.filter(h => h.startsWith('/members')).length, 0); assert.ok(hits.length >= before)
  } finally { await r.close(); site.close() }
})
