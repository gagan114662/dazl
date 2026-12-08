// The off-server uptime check that runs in AWS (dazl-qa#31, #32): one Lambda a minute, email through SNS.
// template.yaml carries a copy of this file with the comment lines and the indentation removed, because CloudFormation
// takes at most 4096 characters of inline code: after any change here run `node ops/offhost-aws/embed.mjs`
// (web/test/offhost-aws-probe-32.test.ts fails while the two differ). So: comments on their own lines only, no
// multi-line strings, Node's standard library and the AWS SDK that the Lambda runtime already has, nothing else.
const NAMES = { app: 'app health', deep: 'app deep health', engine: 'lead engine deep health' }
const obj = v => v && typeof v === 'object' && !Array.isArray(v)
const utc = t => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

// What an address answered, safe to put in an email: anything that looks like a token or a key is removed (a value
// after "Bearer", a value whose name says token/key/secret/password..., any run of 20 or more key-like characters),
// then the first 200 characters are kept.
const scrub = s => String(s)
  .replace(/\b(bearer|basic)\s+[^\s"']+/gi, '$1 [removed]')
  .replace(/((?:token|key|secret|passw(?:or)?d|authorization|cookie|credential|signature)\w*["']?\s*[:=]\s*["']?)[^"'\s,;&{}[\]]+/gi, '$1[removed]')
  .replace(/[\w+/=-]{20,}/g, m => /\d/.test(m) || !m.includes('/') ? '[removed]' : m)
  .replace(/\s+/g, ' ').trim().slice(0, 200)

// null = healthy, else what answered. The rules are those of ops/uptime/probe.mjs, so both probes agree:
// healthy = HTTP 200 with a JSON object whose ok is true; deep healthy = that, and `checks` names at least one
// component and every component in it is an object whose ok is true. A component that is not ok is named.
function judge(rule, status, text) {
  let b
  try { b = JSON.parse(text) } catch { b = null }
  const c = rule === 'deep' && obj(b) && obj(b.checks) ? Object.entries(b.checks) : []
  const bad = c.filter(([, v]) => !(obj(v) && v.ok === true)).map(([k]) => /^[a-z_]{1,30}$/.test(k) ? k : 'unnamed').slice(0, 8)
  if (status === 200 && obj(b) && b.ok === true && (rule !== 'deep' || (c.length && !bad.length))) return null
  return `HTTP ${status}${bad.length ? `, not ok: ${bad.join(', ')}` : ''}: "${scrub(text)}"`
}

// One address: TLS is verified (fetch's default), a redirect is not followed (its 3xx is the answer, so: down), and
// `ms` covers the whole answer, the body included.
async function check(url, rule, ms) {
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(ms), headers: { 'user-agent': 'dazl-uptime-aws' } })
    return judge(rule, r.status, await r.text())
  } catch (e) {
    const code = e && e.cause && /^[A-Z_0-9]{1,40}$/.test(e.cause.code) ? ` (${e.cause.code})` : ''
    return e && /^(Timeout|Abort)Error$/.test(e.name) ? `nothing within ${ms / 1000} s` : `nothing: connection failed${code}`
  }
}

// The decision, with no clock and no network of its own. State per check that is not healthy: { fails: runs in a
// row, since: the first of them, alerted: when the last message about it was sent (0 = none yet) }; a healthy check
// has no entry. One DOWN after cfg.failures runs in a row, one STILL DOWN every cfg.remindMin minutes after that,
// one BACK UP when a check that was alerted is healthy again.
function decide(prev, results, now, cfg) {
  const next = {}, out = []
  for (const { id, url, what } of results) {
    const p = obj(prev[id]) ? prev[id] : {}, name = NAMES[id], look = `\nLook at: ${url}`
    if (what === null) {
      if (p.alerted > 0) out.push({ subject: `dazl BACK UP: ${name}`, text: `BACK UP: ${name} (${url})\nHealthy again at ${utc(now)}. It was not healthy since ${utc(p.since)}.${look}` })
      continue
    }
    const s = { fails: (p.fails > 0 ? p.fails : 0) + 1, since: p.since > 0 ? p.since : now, alerted: p.alerted > 0 ? p.alerted : 0 }
    if (s.fails >= cfg.failures && (!s.alerted || now - s.alerted >= cfg.remindMin * 60000)) {
      const word = s.alerted ? 'STILL DOWN' : 'DOWN'
      out.push({ subject: `dazl ${word}: ${name}`, text: `${word}: ${name} (${url})\nNot healthy since ${utc(s.since)} (${s.fails} checks in a row).\nWhat answered: ${what}${look}` })
      s.alerted = now
    }
    next[id] = s
  }
  return { next, out }
}

// One run. io = { get, put: the state; say: one email; check; now }. Everything a run has to say is ONE email, and
// the state is written only after it was sent: a failed send throws (the alarm on this function's errors tells) and
// the same message is owed again on the next run. Nothing is written while the state does not change.
async function run(event, env, io) {
  if (event && event.test) {
    await io.say('dazl test alert', `Alerts reach this address. Nothing is wrong. Sent at ${utc(io.now())}.`)
    return { test: 'sent' }
  }
  const raw = await io.get()
  let prev
  try { prev = JSON.parse(raw) } catch { prev = null }
  const results = await Promise.all(Object.keys(NAMES).map(async id => {
    const url = env['URL_' + id.toUpperCase()]
    return { id, url, what: await io.check(url, id === 'app' ? 'http' : 'deep', 10000) }
  }))
  const { next, out } = decide(obj(prev) ? prev : {}, results, io.now(), { failures: +env.FAILURES, remindMin: +env.REMIND })
  if (out.length) await io.say(out[0].subject + (out.length > 1 ? ` (and ${out.length - 1} more)` : ''), out.map(o => o.text).join('\n\n') + '\n\nThe dazl uptime check: checked from AWS, outside the server.')
  const json = JSON.stringify(next)
  if (json !== raw) await io.put(json)
  const log = { sent: out.length, results }
  console.log(JSON.stringify(log))
  return log
}

exports.handler = event => {
  const env = process.env, now = Date.now, sns = require('@aws-sdk/client-sns'), ssm = require('@aws-sdk/client-ssm'), store = new ssm.SSMClient()
  return run(event, env, {
    get: async () => (await store.send(new ssm.GetParameterCommand({ Name: env.STATE }))).Parameter.Value,
    put: Value => store.send(new ssm.PutParameterCommand({ Name: env.STATE, Value, Overwrite: true })),
    say: (Subject, Message) => new sns.SNSClient().send(new sns.PublishCommand({ TopicArn: env.TOPIC, Subject, Message })),
    check, now,
  })
}
Object.assign(exports, { scrub, judge, check, decide, run })
