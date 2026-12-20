// #2256: no customer screen prints a stored code. The codes are read from the code that stores them, so a new one is covered.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { activityText, codeText, errorText, replyLabel } from '../lib/plain-codes.ts'

const root = new URL('../', import.meta.url)
const read = (f: string) => readFileSync(new URL(f, root), 'utf8')
const tsIn = (dir: string, ext: RegExp): string[] => (readdirSync(new URL(dir, root), { recursive: true }) as string[]).filter(f => ext.test(f)).map(f => `${dir}${f}`)
const outreach = tsIn('lib/outreach/', /\.ts$/).map(read).join('\n')
const found = (re: RegExp, src = outreach) => [...new Set([...src.matchAll(re)].map(m => m[1]))]

// A code stripped of underscores, or inserted raw, in what a screen shows.
const RAW = [/\.replace(?:All)?\((?:\/_\/g|'_'), ' '\)/, /\$\{j\.(?:error\b|state\})/, /\{m\.status\}/, /\(\$\{(?:s\.pause_reason|a\.detail|t\.stopped|x\.fail\?\?'error')\}\)/, /Failed \(\{s\.error\}\)/, /\(\{st\.status\}\)/, /\?\?j\.verdict\}/]
const leaks = (src: string) => src.split('\n').filter(l => RAW.some(r => r.test(l)))

test('control: the scan finds a screen that prints a stored code', () => {
  assert.equal(leaks("<p>{`Paused (${s.pause_reason.replace(/_/g, ' ')})`}</p>\n<p>{codeText(s.pause_reason)}</p>").length, 1)
  assert.equal(leaks('setMsg(`Could not save: ${j.error || 1}`)\n<div>{m.status}</div>').length, 2)
})

test('#2256: no screen under /app prints a stored code', () => {
  const bad = tsIn('app/app/', /\.tsx$/).flatMap(f => leaks(read(f)).map(l => `${f}: ${l.trim().slice(0, 160)}`))
  // Signal tags on a lead card are a fixed list of plain words (lib/scan/score.ts SIGNALS), not a status or a reason.
  assert.deepEqual(bad.filter(b => !/leads-client\.tsx: .*parseSignals/.test(b)), [])
})

test('#2256: every stored stop, pause and hold reason reads as plain words', () => {
  const stops = [...found(/SET stopped = '([a-z_]+)'/g), ...found(/stop_reason = '([a-z_]+)'/g), ...found(/[pP]ause\((?:db, ?tenantId, ?)?'([a-z_]+)'\)/g),
    ...found(/OutreachError\('([a-z_]+)'/g).filter(c => /^(gmail|smtp|lead|seller|no_|not_sales|undeliv|suppressed|recipient|domain|sender|reply|connection|daily|paused|consent|offer|send_|already_unc|changed|public|placeholder|sales)/.test(c)),
    'launch_spend_cap', 'spend_check_unavailable', 'model_unpriced', 'converted_payment', 'positive', 'negative', 'opt_out']
  assert.ok(stops.length > 30, `only ${stops.length} codes found`)
  const none = 'NO WORDS'
  assert.deepEqual(stops.filter(c => codeText(c, none) === none), [], 'codes with no words')
  for (const c of stops) assert.doesNotMatch(codeText(c), /_/, c)
})

test('#2256: a held email says why, and the activity list never shows a code', () => {
  const actions = [...found(/audit\(db, tenantId, '([a-z_]+)'/g), 'held_gmail_reconnect_needed', 'held_paused']
  assert.ok(actions.includes('held_warmup') && actions.length > 12, actions.join())
  for (const a of actions) for (const d of [null, 'gmail_reconnect_needed', 'a_new_code']) {
    const t = activityText(a, d)
    assert.doesNotMatch(t, /_/, `${a} ${d}`)
    assert.notEqual(t, 'Autopilot activity', `${a} has no words`)
    if (a.startsWith('held_')) assert.match(t, /^Email held: \S+ \S+ \S+/, a)
  }
  assert.match(activityText('held_stop_check_unavailable', 'stop_check_unavailable'), /could not check for replies.*press Resume in Settings/)
})

test('#2256: an unknown code falls back to plain words; a server sentence is kept', () => {
  assert.equal(codeText('some_new_code'), 'no reason was recorded')
  assert.equal(codeText('constructor'), 'no reason was recorded')
  assert.equal(replyLabel('constructor'), 'other')
  assert.equal(errorText('bad_postal_address', 'Could not save'), 'Could not save')
  assert.equal(errorText('Too many previews. Try again later.', 'Could not check.'), 'Too many previews. Try again later.')
})
