// The off-server uptime check that runs in AWS (dazl-qa#31, #32): the probe function, once a minute. It asks the
// health addresses and decides what to say; saying it is the other function's job (alert.js), the only one that may
// read the alert address.
// template.yaml carries a copy of this file with the comment lines and the indentation removed, because CloudFormation
// takes at most 4096 characters of inline code: after any change here run `node ops/offhost-aws/embed.mjs`
// (web/test/offhost-aws-probe-32.test.ts tests the copy, and fails while the two differ). So: comments on their own
// lines only, no multi-line strings, Node's standard library and the AWS SDK the Lambda runtime already has.
const NAMES = { app: 'app health', deep: 'app deep health', engine: 'lead engine deep health' }
const obj = v => v && typeof v === 'object' && !Array.isArray(v) && v
const utc = t => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

// What an address answered, safe to put in an email: anything that looks like a token or a key is removed (a value
// after "Bearer", a Telegram bot token, a value whose name says token/key/secret/password..., any run of 20 or more
// key-like characters), then the first 200 characters are kept.
const scrub = s => String(s)
  .replace(/\b(bearer|basic)\s+[^\s"']+/gi, '$1 [removed]')
  .replace(/\d{5,}:[\w-]{20,}/g, '[removed]')
  .replace(/((?:token|key|secret|passw(?:or)?d|authorization|cookie|credential|signature)\w*["']?\s*[:=]\s*["']?)[^"'\s,;&{}[\]]+/gi, '$1[removed]')
  .replace(/[\w+/=-]{20,}/g, m => /\d/.test(m) || !m.includes('/') ? '[removed]' : m)
  .replace(/\s+/g, ' ').trim().slice(0, 200)

// One answer: null = healthy, else { k: 's' slow or 'd' down, what: what answered }. The rules are those of
// ops/uptime/probe.mjs, and a test gives both probes the same answers, so they agree:
// healthy = HTTP 200 with a JSON object whose ok is true; deep healthy = that, and `checks` names at least one
// component and every component in it is an object whose ok is true.
// Slow, not down (the other probe's SLOW) = a deep answer whose components that are not ok are all only late: the
// engine's database saying "a check is still under way", or a component the app reports as "timeout". Anything else
// that is not healthy is down. A component that is not ok is named.
function judge(rule, status, text) {
  let b = null
  try { b = JSON.parse(text) } catch {}
  const c = rule === 'deep' && obj(b) && obj(b.checks) ? Object.entries(b.checks) : []
  const bad = c.filter(([, v]) => !(obj(v) && v.ok === true))
  // plain health: readiness judge v1 (ops/health-judge-vectors.json), a copy kept in step with the vectors by its test
  if (status === 200 && obj(b) && b.ok === true && (rule === 'deep' ? c.length && !bad.length : rule !== 'http' || /^[0-9a-f]{40}$/.test(b.commit))) return null
  const late = ([k, v]) => obj(v) && (k === 'database' ? v.why === 'a check is still under way' || v.reason === 'busy' : v.reason === 'timeout' && /^(db_write|scan_progress|provider_credential)$/.test(k))
  const names = bad.map(([k]) => /^[a-z_]{1,30}$/.test(k) ? k : 'unnamed')
  return { k: bad.length && bad.every(late) ? 's' : 'd', what: `HTTP ${status}${names.length ? `, not ok: ${names.join(', ')}` : ''}: "${scrub(text)}"` }
}

// One address: TLS is verified (fetch's default), a redirect is not followed (its 3xx is the answer, so: down), and
// `ms` covers the whole answer, the body included. No answer in time is slow for a deep check and down for the plain
// health check, as in the other probe; a connection that fails is down.
async function check(url, rule, ms) {
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(ms) })
    return judge(rule, r.status, await r.text())
  } catch (e) {
    const code = e.cause && /^[A-Z_0-9]{1,40}$/.test(e.cause.code) ? ` (${e.cause.code})` : ''
    const late = /^(Timeout|Abort)Error$/.test(e.name)
    return { k: late && rule === 'deep' ? 's' : 'd', what: late ? `nothing within ${ms / 1000} s` : `nothing: connection failed${code}` }
  }
}

// The decision, with no clock and no network of its own. State per check that is not forgotten:
//   h        its last cfg.window runs, one letter each: o ok, s slow, d down
//   since    when this trouble began
//   alerted  when the last message about it was sent (0 = none yet), k: what that message called it, 'd' or 's'
// A message goes out when cfg.failures of the last cfg.window runs were not ok (so a check that flaps is told, and
// three bad runs in a row are told at the third). It says DOWN only when that many were really down, else SLOW; a
// SLOW that becomes DOWN is told at once (`kind < s.k`: 'd' after 's'). After that: at most one reminder every cfg.remindMin minutes, on a run
// that is not ok, and ONE "back" message when cfg.good runs in a row were ok. A check never told is forgotten when
// its whole window is ok. The first version's state ({ fails, since, alerted }) is read as that many down runs.
function decide(prev, results, now, cfg) {
  const next = {}, out = []
  for (const { id, url, k, what } of results) {
    const p = obj(prev[id]) || {}, name = `${NAMES[id]} (${url})`, look = `\nLook at: ${url}`
    const h = ((typeof p.h === 'string' ? p.h : 'd'.repeat(p.fails > 0 ? p.fails : 0)) + k).slice(-cfg.window)
    const count = c => h.split(c).length - 1, bad = h.length - count('o'), kind = count('d') < cfg.failures ? 's' : 'd'
    const s = { h, since: p.since || now, alerted: p.alerted || 0, k: p.alerted ? p.k || 'd' : '' }
    if (s.alerted ? h.endsWith('o'.repeat(cfg.good)) : !bad) {
      if (s.alerted) out.push(`dazl ${s.k === 's' ? 'NOT SLOW NOW' : 'BACK UP'}: ${name}\nHealthy again at ${utc(now)}, ${cfg.good} checks in a row. It was not since ${utc(s.since)}.${look}`)
      continue
    }
    if (k !== 'o' && bad >= cfg.failures && (!s.alerted || now - s.alerted >= cfg.remindMin * 60000 || kind < s.k)) {
      out.push(`dazl ${s.k === kind ? 'STILL ' : ''}${kind === 's' ? 'SLOW (not confirmed down)' : 'DOWN'}: ${name}\nSince ${utc(s.since)} (${bad} of the last ${h.length} checks).\nWhat answered: ${what}${look}`)
      s.alerted = now
      s.k = kind
    }
    next[id] = s
  }
  return { next, out }
}

// One run. io = { get, put: the state; say: one message; check; now }. Everything a run has to say is ONE message,
// and the state is written only after it was sent: a failed send throws and the same message is owed again on the
// next run. What the checks answered is logged first, so a run that could not send still shows it. `_ran` in the
// state is when a run last completed, rewritten at most every 5 minutes: the self-check in alert.js reads it, so a
// probe that stops running, or can no longer send, is told.
async function run(env, io) {
  const raw = await io.get(), now = io.now(), failures = +env.FAILURES, good = +env.GOOD
  let prev = {}
  try { prev = JSON.parse(raw) || {} } catch {}
  const results = await Promise.all(Object.keys(NAMES).map(async id => {
    const url = env['URL_' + id]
    return { id, url, ...(await io.check(url, id === 'app' ? 'http' : 'deep', 10000) || { k: 'o', what: null }) }
  }))
  const { next, out } = decide(prev, results, now, { failures, good, window: Math.max(env.WINDOW, failures, good), remindMin: +env.REMIND })
  console.log(JSON.stringify({ say: out.length, results }))
  if (out.length) await io.say(out.join('\n\n') + '\n\nChecked from AWS, outside the server.')
  next._ran = now - prev._ran < 300000 ? prev._ran : now
  const json = JSON.stringify(next)
  if (json !== raw) await io.put(json)
}

exports.handler = () => {
  const env = process.env, ssm = require('@aws-sdk/client-ssm'), lambda = require('@aws-sdk/client-lambda'), store = new ssm.SSMClient()
  return run(env, {
    get: async () => (await store.send(new ssm.GetParameterCommand({ Name: env.STATE }))).Parameter.Value,
    put: Value => store.send(new ssm.PutParameterCommand({ Name: env.STATE, Value, Overwrite: true })),
    say: async text => {
      const r = await new lambda.LambdaClient().send(new lambda.InvokeCommand({ FunctionName: env.ALERT, Payload: JSON.stringify({ text }) }))
      if (r.FunctionError) throw new Error('the alert was not sent')
    },
    check, now: Date.now,
  })
}
Object.assign(exports, { scrub, judge, check, decide, run })
