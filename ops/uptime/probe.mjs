#!/usr/bin/env node
// External uptime probe for dazl (issue #1088). Runs every minute on a machine that is NOT the production box (its
// whole point is to notice when the box, its network or Caddy is gone), from ops/uptime/dazl-uptime.timer or cron.
// Free: Node 20+ and this one file, no account, no dependency. It reads public health endpoints only.
//
//   node ops/uptime/probe.mjs --state ~/.local/state/dazl-uptime.json [--check name=url[=rule]]...
//
// Checks (default when no --check is given):
//   prod            https://dazl.ai/api/health                    rule http: answers 200 with {"ok":true}
//   prod-scheduler  https://dazl.ai/api/health/scheduler          rule scheduler: operational.state is fresh or running
//   staging         https://staging.dazl.ai/api/health            rule http
//   prod-deep       https://dazl.ai/api/health/deep               rule deep (dazl-qa#31, below)
//   engine-deep     https://api.dazl.ai/dazl/health/deep          rule deep; the lead engine. Its address is
//                   --engine-deep URL or UPTIME_ENGINE_DEEP_URL (the flag wins); `off` switches the check off. With
//                   --check given it is added only when one of the two names an address.
// The scheduler rule looks at the scheduler's own state only; tenant-level problems (the endpoint's 503) are the
// on-box scheduler check's alert, not an outage.
// A check is DOWN after --fail-after (2) consecutive failures, i.e. about 2 minutes at one run a minute: one alert when
// it goes down, a reminder every --remind-s (3600) while it stays down, one "recovered" notice when it is back.
// Alerts go to OPS_ALERT_WEBHOOK_URL (the environment only, never a flag: a bot token on the command line would show in `ps`): the same destinations as the app's own alerts
// (web/lib/ops/alert-destination.ts): a Telegram bot URL https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>
// gets { chat_id, text }; any other https URL gets JSON with a Slack-compatible `text`. UPTIME_ALERT_CMD (tests) runs a
// command with the JSON as its argument instead. The alert carries check names, URLs, HTTP status or error class and
// times: no response body. A state change is recorded only after its alert was DELIVERED, so a failed send is retried
// on the next run. The alert URL is never printed.
// A redirect is not followed: a health URL that answers 301 is reported as "HTTP 301" (give the final URL).
// Stalled workspaces (#1090): a scheduler-rule answer also carries `stalls` (web/lib/ops/stalls.ts: mailboxes that need
// reconnect, workspaces with autopilot on and everything held for over 24 h, scans stuck running), counts only. While
// any count is above zero one alert goes out, then one every --stall-remind-s (86400: once a day) until all are zero
// again. It is not an outage: it does not change the exit code.
// Deep health (rule deep, dazl-qa#31): the answer is 200 {"ok":true,"checks":{<component>:{"ok":true},...}} when the
// service can really work. Anything else is told with the component in plain words, built here from the component
// NAME and its fixed reason word only ("database write failed", "no scan has progressed (2 stuck past the limit)",
// "provider credential missing", "model provider refused the key", "model provider account is out of credit",
// "engine workers not running"); a component this file does not list is counted, not
// quoted. The alert says which kind it is, never "DOWN" (the plain health checks above say that):
//   RED          a component failed, or the answer is not ok
//   SLOW         no answer within --timeout-ms, or the only failing components ran out of their own time: not
//                confirmed red, level warn
//   UNREACHABLE  the connection failed
//   UNREADABLE   the answer is not JSON or carries no component states (a proxy's error page): the HTTP status only
// Same counting as every check: nothing after one failure, one alert after --fail-after in a row, hourly reminders, one
// notice when it is green again. While a deep check is already alerted, a component that newly turns red (or the check
// turning from slow to red) is told once more ("is now RED") when two runs in a row saw it; each component at most
// once per outage, so a flapping answer cannot send a stream. A check that stays SLOW is never called red: its hourly
// reminder says how long. An engine address that is not usable is told as that check's failure; the others still run. The probe restarts nothing: what to do about a red check is the owner's call.
//   node ops/uptime/probe.mjs --print-checks   prints the checks this command line and environment select, and exits
//   node ops/uptime/probe.mjs --test-alert     sends one test message to the alert destination and exits (0 = delivered,
//                                              1 = not): the operator's "do alerts arrive?" check. Probes nothing.
// Exit 0 = every check up; 1 = at least one failing or down; 2 = usage; 3 = the state file cannot be written.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const argv = process.argv.slice(2)
const all = f => argv.flatMap((a, i) => a === f && argv[i + 1] !== undefined ? [argv[i + 1]] : [])
const one = f => all(f).pop()
const usage = why => { console.error(`uptime-probe: ${why}\nusage: probe.mjs --state FILE [--check name=url[=http|scheduler|deep]]... [--engine-deep URL|off] [--fail-after N] [--remind-s S] [--stall-remind-s S] [--timeout-ms MS]\n       probe.mjs --print-checks [--check ...] [--engine-deep URL|off]\n       probe.mjs --test-alert`); process.exit(2) }
const int = (f, d, min) => { const v = one(f); if (v === undefined) return d; const n = Number(v); if (!Number.isSafeInteger(n) || n < min) usage(`${f} must be an integer >= ${min}`); return n }
const testAlert = argv.includes('--test-alert'), printChecks = argv.includes('--print-checks')
const stateFile = one('--state'); if (!stateFile && !testAlert && !printChecks) usage('--state FILE is required')
const failAfter = int('--fail-after', 2, 1), remindS = int('--remind-s', 3600, 60), stallRemindS = int('--stall-remind-s', 86_400, 60), timeoutMs = int('--timeout-ms', 10_000, 100)
const DEFAULTS = ['prod=https://dazl.ai/api/health=http', 'prod-scheduler=https://dazl.ai/api/health/scheduler=scheduler', 'staging=https://staging.dazl.ai/api/health=http', 'prod-deep=https://dazl.ai/api/health/deep=deep']
// the lead engine's deep check: the flag, else the environment, else (only with the default checks) its public address
const engineDeep = (one('--engine-deep') ?? process.env.UPTIME_ENGINE_DEEP_URL ?? '').trim() || (all('--check').length ? 'off' : 'https://api.dazl.ai/dazl/health/deep')
const usable = u => u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))
const checks = (all('--check').length ? all('--check') : DEFAULTS).map(spec => {
  const m = /^([a-z0-9][a-z0-9-]{0,31})=(.+?)(?:=(http|scheduler|deep))?$/.exec(spec); if (!m) usage(`bad --check ${JSON.stringify(spec)} (name=url[=http|scheduler|deep])`)
  let u; try { u = new URL(m[2]) } catch { usage(`bad URL in --check ${m[1]}`) }
  if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) usage(`--check ${m[1]}: the URL must be https (or loopback)`)
  return { name: m[1], url: u.href, rule: m[3] ?? 'http' }
})
if (new Set(checks.map(c => c.name)).size !== checks.length) usage('two --check entries share a name')
// The engine's address comes from an env file an operator edits: a value that is not a usable address must not stop
// the other checks (exit 2 would silence all of them). It becomes that one check's own failure, told like any other;
// the value itself is never printed. A --check already named engine-deep stands, and this one is left out.
if (engineDeep.toLowerCase() !== 'off' && !checks.some(c => c.name === 'engine-deep')) {
  let u = null; try { u = new URL(engineDeep) } catch { /* told below */ }
  checks.push(u && usable(u) && !u.username && !u.password ? { name: 'engine-deep', url: u.href, rule: 'deep' } : { name: 'engine-deep', url: 'address not usable', rule: 'deep', misset: true })
}
if (printChecks) { console.log(JSON.stringify(checks)); process.exit(0) }

// dazl-qa#31 deep health: the words for each component, by its name and its fixed reason word ('' = any other reason).
// Nothing else from the answer is ever put in an alert: not a reason this table does not have, not the engine's `why`.
const DEEP = {
  db_write: { '': 'database write failed', timeout: 'database write timed out', mismatch: 'database write did not read back' },
  scan_progress: { '': 'scan progress check failed', timeout: 'scan progress check timed out', stuck: 'no scan has progressed' },
  provider_credential: { '': 'provider credential check failed', timeout: 'provider credential check timed out', missing: 'provider credential missing', refused: 'model provider refused the key', out_of_credit: 'model provider account is out of credit' },
  database: { '': 'engine database write failed', busy: 'engine check still under way' },
  credential: { '': 'engine search credential missing' },
  workers: { '': 'engine workers not running' },
}
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
// a deep answer: null = green, else { kind: red|slow|unreadable, reason, failing: [component names], keys: what an
// alert about it covers (a component name, or `name:slow`; 'other' for unlisted ones) }
function readDeep(status, body) {
  const obj = body && typeof body === 'object' && !Array.isArray(body) ? body : null
  if (!obj) return { kind: 'unreadable', reason: `HTTP ${status} ${status === 200 ? 'but' : 'and'} the answer is not a JSON object`, failing: [], keys: ['unreadable'] }
  const entries = obj.checks && typeof obj.checks === 'object' && !Array.isArray(obj.checks) ? Object.entries(obj.checks) : []
  if (!entries.length) return { kind: 'unreadable', reason: `HTTP ${status} without component states`, failing: [], keys: ['unreadable'] }
  const parts = []
  let unlisted = 0
  for (const [name, v] of entries) {
    if (v && typeof v === 'object' && v.ok === true) continue
    if (!own(DEEP, name)) { unlisted++; continue }
    // the engine answers "a check is still under way" for a caller that arrives during a long check: slow, not failed
    const r = v && typeof v === 'object' ? (name === 'database' && v.why === 'a check is still under way' ? 'busy' : typeof v.reason === 'string' && own(DEEP[name], v.reason) ? v.reason : '') : ''
    const slow = r === 'timeout' || r === 'busy'
    const stuck = r === 'stuck' && Number.isSafeInteger(v.stuck) && v.stuck > 0 && v.stuck < 1e9 ? ` (${v.stuck} stuck past the limit)` : ''
    parts.push({ name, slow, words: DEEP[name][r] + stuck })
  }
  if (!parts.length && !unlisted) {
    if (status === 200 && obj.ok === true) return null
    return { kind: 'red', reason: status === 200 ? 'HTTP 200, not ok, no failing component named' : `HTTP ${status}, no failing component named`, failing: [], keys: ['unnamed'] }
  }
  const words = [...parts.map(p => p.words), ...(unlisted ? [`${unlisted} unlisted check${unlisted === 1 ? '' : 's'} failed`] : [])]
  const slow = !unlisted && parts.every(p => p.slow)
  return { kind: slow ? 'slow' : 'red', reason: words.join(', '), failing: parts.map(p => p.name), keys: [...parts.map(p => p.slow ? `${p.name}:slow` : p.name), ...(unlisted ? ['other'] : [])] }
}

// #1090: the stall counts a scheduler answer carried, per check name: known keys, whole numbers only (nothing else is read)
const STALLS = [['needs_reconnect', 'mailbox(es) need reconnect'], ['held_over_24h', 'workspace(s) with autopilot on and everything held for over 24 h'], ['scans_stuck', 'scan(s) stuck running']]
const stallsSeen = new Map()
// #2326: only known states from the scheduler, no remotely supplied copy.
const searchWords = new Map([
  ['missing_views', 'Fewer than half of accepted searches reported a visible browser session. Check the Leads page and search receipts.'],
  ['slow_or_empty', 'Fewer than half of accepted searches displayed a buyer within two minutes. Check queue delays and empty outcomes.'],
  ['low_ready', 'Fewer than one in ten accepted searches displayed a Ready buyer within five minutes. Check proof and contact coverage.'],
])
const searchSeen = new Map()
function readStalls(c, body) {
  const st = body && typeof body === 'object' && body.stalls && typeof body.stalls === 'object' ? body.stalls : null
  if (st && STALLS.every(([k]) => Number.isSafeInteger(st[k]) && st[k] >= 0)) stallsSeen.set(c.name, Object.fromEntries(STALLS.map(([k]) => [k, st[k]])))
}

// Readiness judge, version 1 (ops/health-judge-vectors.json): a copy, so a missing shared file can never silence this probe.
// Returns true when the answer is NOT ready. A change to the rule is made in the vectors and in every copy together.
const readyJudge = (status, body) => status !== 200 || !body || typeof body !== 'object' || Array.isArray(body) || body.ok !== true || typeof body.commit !== 'string' || !/^[0-9a-f]{40}$/.test(body.commit)
// one probe: null = up, else a short reason built here (never the response body); a deep check answers
// { kind, reason, failing, keys } (readDeep) instead
async function probe(c) {
  if (c.misset) return { kind: 'unreachable', reason: 'the engine address is not usable: set UPTIME_ENGINE_DEEP_URL (or --engine-deep) to an https address, or to off', failing: [], keys: ['unreachable'] }
  try {
    const r = await fetch(c.url, { cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'dazl-uptime-probe' } })
    const body = await r.json().catch(e => { if (c.rule === 'deep' && e instanceof Error && ['TimeoutError', 'AbortError'].includes(e.name)) throw e; return undefined })
    if (c.rule === 'deep') return readDeep(r.status, body)
    if (c.rule === 'scheduler') {
      readStalls(c, body)
      if (body?.search_health === 'ok' || searchWords.has(body?.search_health)) searchSeen.set(c.name, body.search_health)
      const s = body && typeof body === 'object' && body.operational && typeof body.operational === 'object' ? body.operational.state : undefined
      if (typeof s !== 'string' || !/^[a-z_]{1,20}$/.test(s)) return `HTTP ${r.status}, no scheduler state in the answer`
      return s === 'fresh' || s === 'running' ? null : `scheduler state ${s}`
    }
    if (r.status !== 200) return `HTTP ${r.status}`
    return readyJudge(r.status, body) ? 'HTTP 200 but not ready ({"ok":true} with a full commit)' : null
  } catch (e) {
    const n = e instanceof Error ? e.name : 'Error', code = e instanceof Error && e.cause && typeof e.cause === 'object' && typeof e.cause.code === 'string' && /^[A-Z_0-9]{1,40}$/.test(e.cause.code) ? ` ${e.cause.code}` : ''
    const reason = n === 'TimeoutError' ? `no answer in ${timeoutMs} ms` : `${['TypeError', 'AbortError'].includes(n) ? 'connection failed' : 'error'}${code}`
    if (c.rule !== 'deep') return reason
    // (a stall while the body was being read ends as an AbortError or a TimeoutError: both are "no answer in time")
    const late = n === 'TimeoutError' || (n === 'AbortError' && !code)
    return late ? { kind: 'slow', reason: `no answer in ${timeoutMs} ms`, failing: [], keys: ['slow'] } : { kind: 'unreachable', reason, failing: [], keys: ['unreachable'] }
  }
}

// state: per check { fails, down, since, alerted_at, reason }; a deep check also { kind, keys: what it has alerted about }. An unreadable state file starts clean (and says so).
let state = {}
if (stateFile) try { const j = JSON.parse(readFileSync(stateFile, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) state = j } catch (e) { if (e?.code !== 'ENOENT') console.error('uptime-probe: state file unreadable, starting clean') }
const now = Date.now(), iso = t => new Date(t).toISOString()

// the destination's body (mirrors web/lib/ops/alert-destination.ts; this file must run on a machine with no checkout)
function alertRequest(url, payload, text) {
  if (!url || !/^https:\/\//.test(url)) return null
  let u; try { u = new URL(url) } catch { return null }
  const tg = u.hostname.replace(/\.$/, '').toLowerCase() === 'api.telegram.org'
  if (tg && !/^\/bot[^/]+\/sendMessage$/.test(u.pathname)) return null
  if (tg) {
    const chat = u.searchParams.get('chat_id')?.trim()
    if (!chat || !/^-?\d{1,20}$|^@[A-Za-z0-9_]{4,64}$/.test(chat)) return null
    return { url: `${u.origin}${u.pathname}`, body: JSON.stringify({ chat_id: /^-?\d{1,15}$/.test(chat) ? Number(chat) : chat, text: text.slice(0, 4000) || 'dazl alert', disable_web_page_preview: true }) }
  }
  return { url, body: JSON.stringify({ text, ...payload }) }
}
async function send(payload, text) {
  const cmd = process.env.UPTIME_ALERT_CMD
  if (cmd) { const r = spawnSync(cmd, [JSON.stringify({ text, ...payload })], { stdio: 'inherit', timeout: 10_000, killSignal: 'SIGKILL' }); return !r.error && r.status === 0 }
  const req = alertRequest(process.env.OPS_ALERT_WEBHOOK_URL, payload, text)
  if (!req) { console.error('uptime-probe: no usable alert destination (OPS_ALERT_WEBHOOK_URL: an https webhook, or https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>)'); return false }
  try {
    const r = await fetch(req.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: req.body, redirect: 'error', signal: AbortSignal.timeout(10_000) })
    if (!r.ok) console.error(`uptime-probe: alert destination answered HTTP ${r.status}`)
    return r.ok
  } catch (e) { console.error(`uptime-probe: alert not delivered (${e instanceof Error ? e.name : 'error'})`); return false }
}

if (testAlert) {
  const ok = await send({ type: 'uptime', level: 'info', state: 'test', host: os.hostname(), at: iso(now) }, `dazl test alert from ${os.hostname()} at ${iso(now)}: alerts reach this destination. Nothing is wrong.`)
  console.log(JSON.stringify({ level: ok ? 'info' : 'error', type: 'uptime_test_alert', delivered: ok, at: iso(now) }))
  process.exit(ok ? 0 : 1)
}

// each check is probed on its own: one that cannot be reached never hides another's result
const results = await Promise.all(checks.map(async c => { const r = await probe(c); return r === null || typeof r === 'string' ? { c, reason: r, deep: null } : { c, reason: r.reason, deep: r } }))
const KINDS = ['red', 'slow', 'unreachable', 'unreadable'], SLOW_NOTE = ' (not confirmed red)'
const next = {}, lines = []
let bad = 0
for (const { c, reason, deep } of results) {
  const prev = state[c.name] && typeof state[c.name] === 'object' ? state[c.name] : {}
  const s = { fails: Number.isSafeInteger(prev.fails) ? prev.fails : 0, down: prev.down === true, since: typeof prev.since === 'number' ? prev.since : null, alerted_at: typeof prev.alerted_at === 'number' ? prev.alerted_at : null, reason: typeof prev.reason === 'string' ? prev.reason : null }
  const isDeep = c.rule === 'deep', UP = isDeep ? 'GREEN again' : 'back UP'
  const strs = v => Array.isArray(v) ? v.filter(k => typeof k === 'string').slice(0, 32) : []
  if (isDeep) { s.kind = KINDS.includes(prev.kind) ? prev.kind : 'red'; s.keys = strs(prev.keys); s.pending = strs(prev.pending) }
  const base = { type: 'uptime', check: c.name, url: c.url, host: os.hostname(), at: iso(now) }
  if (reason === null) {
    if (s.down) {
      const mins = s.since ? Math.max(1, Math.round((now - s.since) / 60_000)) : null
      const ok = await send({ ...base, level: 'info', state: 'recovered', down_since: s.since ? iso(s.since) : null }, `dazl ${c.name} is ${UP} (${c.url})${mins ? ` after about ${mins} min` : ''}.`)
      // a recovery notice that could not be sent is retried next run: the check stays "down" in the state until it is delivered
      next[c.name] = ok ? { fails: 0, down: false, since: null, alerted_at: null, reason: null } : s
    } else {
      // it was failing long enough to be an outage but the DOWN alert never got through: the outage must not vanish
      if (s.fails >= failAfter) {
        const mins = s.since ? Math.max(1, Math.round((now - s.since) / 60_000)) : null
        const ok = await send({ ...base, level: 'info', state: 'recovered', down_since: s.since ? iso(s.since) : null, down_alert_delivered: false },
          `dazl ${c.name} was ${isDeep ? s.kind.toUpperCase() : 'DOWN'}${mins ? ` for about ${mins} min` : ''} (${s.reason ?? 'no answer'}) and is ${UP} (${c.url}). The ${isDeep ? '' : 'DOWN '}alert could not be delivered at the time.`)
        if (!ok) console.error(`uptime-probe: ${c.name} was down for ${s.fails} checks and recovered; neither alert could be delivered`)
      }
      next[c.name] = { fails: 0, down: false, since: null, alerted_at: null, reason: null }
    }
    lines.push({ check: c.name, up: true })
    continue
  }
  bad++
  s.fails += 1; s.reason = reason; if (s.since === null) s.since = now
  const due = s.fails >= failAfter && (!s.down || s.alerted_at === null || now - s.alerted_at >= remindS * 1000)
  const mins = Math.max(1, Math.round((now - s.since) / 60_000))
  if (isDeep) {
    s.kind = deep.kind
    // already alerted, not yet time for a reminder: said again only for something not yet told in this outage that is
    // not merely slow (a component newly red, slow turned red, unreachable), and only once it has been seen in
    // --fail-after runs in a row like any first alert (2: `pending` is what the run before saw and had not told).
    // Each key once, so flapping cannot stream.
    const fresh = deep.keys.filter(k => !s.keys.includes(k) && k !== 'slow' && !k.endsWith(':slow'))
    const seenBefore = failAfter <= 1 ? fresh : fresh.filter(k => s.pending.includes(k))
    const changed = !due && s.down && seenBefore.length > 0
    s.pending = fresh
    if (due || changed) {
      const K = deep.kind.toUpperCase(), note = deep.kind === 'slow' ? SLOW_NOTE : ''
      const ok = await send({ ...base, level: deep.kind === 'slow' ? 'warn' : 'error', state: `${due && s.down ? 'still_' : ''}${deep.kind}`, reason, failing: deep.failing, failing_since: iso(s.since), consecutive_failures: s.fails },
        `dazl ${c.name} is ${changed ? 'now ' : due && s.down ? 'STILL ' : ''}${K}${note}: ${reason} (${c.url}), failing for about ${mins} min, ${s.fails} checks in a row. Seen from ${os.hostname()}.`)
      if (ok) { s.down = true; s.alerted_at = due ? now : s.alerted_at; s.keys = [...new Set([...s.keys, ...deep.keys])].slice(0, 32); s.pending = [] }
    }
  } else if (due) {
    const ok = await send({ ...base, level: 'error', state: s.down ? 'still_down' : 'down', reason, failing_since: iso(s.since), consecutive_failures: s.fails },
      `dazl ${c.name} is ${s.down ? 'STILL DOWN' : 'DOWN'}: ${reason} (${c.url}), failing for about ${mins} min, ${s.fails} checks in a row. Seen from ${os.hostname()}.`)
    if (ok) { s.down = true; s.alerted_at = now }   // not delivered: stays un-alerted, so the next run tries again
  }
  next[c.name] = s
  lines.push({ check: c.name, up: false, ...(isDeep ? { kind: deep.kind } : {}), reason, consecutive_failures: s.fails, alerted: s.down })
}
// #1090 stalled workspaces: one alert when a count is above zero, then one every --stall-remind-s while any still is.
// state._stalls[check] = when the last one was DELIVERED (a failed send is owed again next run). All zero: forgotten, so
// the next stall alerts at once. An answer without readable counts changes nothing.
const prevStalls = state._stalls && typeof state._stalls === 'object' ? state._stalls : {}, nextStalls = {}
for (const c of checks) {
  const last = typeof prevStalls[c.name] === 'number' ? prevStalls[c.name] : null, seen = stallsSeen.get(c.name)
  if (!seen) { if (last !== null) nextStalls[c.name] = last; continue }
  const parts = STALLS.filter(([k]) => seen[k] > 0).map(([k, words]) => `${seen[k]} ${words}`)
  if (!parts.length) continue
  if (last !== null && now - last < stallRemindS * 1000) { nextStalls[c.name] = last; continue }
  const ok = await send({ type: 'uptime', check: c.name, url: c.url, host: os.hostname(), at: iso(now), level: 'warn', state: 'stalled', stalls: seen },
    `dazl ${c.name}: work is stalled for some workspaces: ${parts.join(', ')}. Repeats every ${Math.round(stallRemindS / 3600) || 1} h until all are zero (${c.url}).`)
  if (ok) nextStalls[c.name] = now; else if (last !== null) nextStalls[c.name] = last
  lines.push({ check: c.name, stalled: seen, alerted: ok })
}
if (Object.keys(nextStalls).length) next._stalls = nextStalls
// Independent of availability. Low volume, a missing field or an unreadable
// response cannot clear an incident. Retry failed deliveries on the next check.
const searchNext = {}
for (const c of checks) {
  const last = state._search?.[c.name]
  const prior = searchWords.has(last?.issue) && Number.isFinite(last.at) ? last : null
  const issue = searchSeen.get(c.name)
  if (prior) searchNext[c.name] = prior
  if (!issue || (issue === 'ok' && !prior)) continue
  if (issue === prior?.issue && now - prior.at < remindS * 1000) continue
  const recovered = issue === 'ok'
  const ok = await send({ type: 'uptime', check: c.name, url: c.url, host: os.hostname(), at: iso(now),
    level: recovered ? 'info' : 'warn', state: recovered ? 'search_recovered' : 'search_degraded', issue },
    `dazl ${c.name}. ${recovered ? 'Search delivery recovered.' : searchWords.get(issue)} Based on searches aged 5 minutes to 24 hours. See scripts/search-experience.mts.`)
  if (ok && recovered) delete searchNext[c.name]
  else if (ok) searchNext[c.name] = { issue, at: now }
  lines.push({ check: c.name, search_health: issue, alerted: ok })
}
if (Object.keys(searchNext).length) next._search = searchNext
// a state that cannot be written would make every run alert again: say so and exit 3 (a real unit failure, unlike exit 1)
try {
  mkdirSync(path.dirname(path.resolve(stateFile)), { recursive: true, mode: 0o700 })
  writeFileSync(`${stateFile}.tmp`, JSON.stringify(next), { mode: 0o600 }); renameSync(`${stateFile}.tmp`, stateFile)
} catch (e) { console.error(`uptime-probe: cannot write the state file (${e?.code ?? 'error'}): alerts will repeat until this is fixed`); process.exit(3) }
console.log(JSON.stringify({ level: bad ? 'error' : 'info', type: 'uptime_probe', ok: bad === 0, at: iso(now), checks: lines }))
process.exit(bad ? 1 : 0)
