// The off-server uptime check that runs in AWS (dazl-qa#31, #32): the alert function. The only one that may read
// the alert address, the one production already uses (OPS_ALERT_WEBHOOK_URL, ops/uptime/README.md), kept as an SSM
// SecureString. It is invoked with { text } by the probe function (index.js), with { test: true } by an operator, and
// with { selfcheck: true } every 10 minutes by a schedule.
// The address is a secret (a Telegram address carries the bot's token): it is never logged, and no error made here
// carries it or the destination's own error text, only a status or an error class.
// template.yaml carries a copy of this file: after any change run `node ops/offhost-aws/embed.mjs` (see index.js).
const utc = t => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

// The destination's request: the function of ops/uptime/probe.mjs, copied (a Lambda's inline code cannot import it).
// web/test/offhost-aws-probe-32.test.ts fails when the two differ: change both together.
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

// One message to the destination. The address is read once and kept for the life of the container; after a failure
// it is read again, so a corrected parameter is picked up.
let address = ''
async function send(io, text) {
  address = address || (await io.secret()).trim()
  const req = alertRequest(address, { type: 'uptime', source: 'aws' }, text)
  let status = 'no usable alert destination: the SecureString must hold an https webhook or https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>'
  if (req) {
    try {
      status = (await io.fetch(req.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: req.body, redirect: 'error', signal: AbortSignal.timeout(10000) })).status
    } catch (e) {
      status = e instanceof Error ? e.name : 'Error'
    }
    if (status >= 200 && status < 300) return
    status = `alert not delivered (${status > 0 ? 'HTTP ' : ''}${status})`
  }
  address = ''
  throw new Error(status)
}

// io = { secret: the address; get, put: a parameter by name; fetch; now }
// Returns what it did, and `sent`: whether a message went to the destination.
async function handle(event, env, io) {
  const now = io.now()
  if (event && event.selfcheck) {
    // The probe records when it last completed a run (`_ran` in its state, at most 5 minutes old while it works).
    // Older than 10 minutes, never written or unreadable: it is not running, or cannot send. Said once, again every
    // REMIND minutes, and once when it runs again; env.TOLD is the parameter that remembers when it was last said.
    let ran = 0
    try { ran = JSON.parse(await io.get(env.STATE))._ran } catch { ran = 0 }
    if (!(ran > 0)) ran = 0
    const told = +(await io.get(env.TOLD)) || 0, stale = now - ran > 600000, selfcheck = stale ? 'stale' : 'ok'
    if (stale && !(told && now - told < env.REMIND * 60000)) {
      await send(io, `dazl uptime check (AWS) is ${told ? 'STILL ' : ''}NOT RUNNING: its last complete run was ${ran ? utc(ran) : 'never'}. Nothing is watching production from outside the server. Look at the log group /aws/lambda/${env.PROBE}`)
      await io.put(env.TOLD, String(now))
    } else if (!stale && told) {
      await send(io, `dazl uptime check (AWS) is RUNNING again (${utc(now)}).`)
      await io.put(env.TOLD, '0')
    } else return { selfcheck }
    return { selfcheck, sent: true }
  }
  const text = event && event.test ? `dazl test alert from the off-server check (AWS) at ${utc(now)}: alerts reach this destination. Nothing is wrong.` : event && event.text
  if (!text || typeof text !== 'string') throw new Error('no text to send')
  await send(io, text)
  return { sent: true }
}

// One invocation, and one log line for it: which kind it was (test, alert: the probe had something to say,
// selfcheck) and whether a message was sent; an error by its own words when this file made it (they never carry the
// address), else by its class. Never the message's text.
async function run(event, env, io) {
  const line = { kind: event && event.selfcheck ? 'selfcheck' : event && event.test ? 'test' : 'alert', sent: false }
  try {
    const { sent, ...result } = await handle(event, env, io)
    line.sent = !!sent
    return line.kind === 'selfcheck' ? result : { sent: true }
  } catch (e) {
    line.error = /^(alert not delivered|no usable alert destination|no text to send)/.test(e && e.message) ? e.message : e instanceof Error ? e.name : 'Error'
    throw e
  } finally {
    console.log(JSON.stringify(line))
  }
}

exports.handler = event => {
  const env = process.env, ssm = require('@aws-sdk/client-ssm'), store = new ssm.SSMClient()
  const get = async (Name, WithDecryption) => (await store.send(new ssm.GetParameterCommand({ Name, WithDecryption }))).Parameter.Value
  return run(event, env, {
    secret: () => get(env.SECRET, true),
    get,
    put: (Name, Value) => store.send(new ssm.PutParameterCommand({ Name, Value, Overwrite: true })),
    fetch,
    now: Date.now,
  })
}
Object.assign(exports, { alertRequest, run, forget: () => { address = '' } })
