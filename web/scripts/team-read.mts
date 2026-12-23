// Scores the team read (lib/search/team-read.ts) on saved company pages: the same prompt, model, answer length and
// on-page checks the search uses, asked through the buyer gateway's own call (ops/hermes_buyer_gateway.py native_complete),
// which answers only on a Claude subscription login and refuses an API key. It runs that call in the gateway's Python, so the
// gateway's token is never needed: DAZL_HERMES_PYTHON is that Python and DAZL_HERMES_AGENT the folder it imports Hermes from.
//
//   node --experimental-strip-types --no-warnings scripts/team-read.mts --in companies.jsonl --out rows.jsonl [--together 8] [--answers raw.jsonl]
//
// --answers keeps each prompt's companies and the model's own answer before the checks, to see what a check took out. It holds
// names and addresses from the pages: keep it where the pages are, never in the repository or a shared CI artifact.
// Input, one company per line: {"company_id","name","website","pages":[{"url","kind","html"}]} (a page may give "text" with its
// line breaks instead of "html"). Output, one line per company: {"company_id","people":[{"name","title","email"}],"emails":[]},
// the shape the accuracy set's scorer reads. Timing and token counts go to stderr; no page text or answer is printed there.
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { childEnv } from './codex-local.mts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { readTeams, TEAM_READ_KIND, TEAM_READ_MODEL, type TeamCompany, type TeamRead } from '../lib/search/team-read.ts'
import { scanModelPrice } from '../lib/scan/spend-cap.ts'

const run = promisify(execFile)
const OPS = fileURLToPath(new URL('../../ops/', import.meta.url))
// The gateway's call, given one request on stdin. Hermes is imported the way the gateway's own launcher imports it.
const CALL = 'import json, sys; sys.path.insert(0, sys.argv[1]); import hermes_bootstrap; sys.path.insert(0, sys.argv[2]); ' +
  'import hermes_buyer_gateway as g; print(json.dumps(g.native_complete(json.load(sys.stdin))))'

type Json = Record<string, unknown>
const object = (v: unknown): Json => v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {}

export function loadCompanies(lines: string): TeamCompany[] {
  return lines.split('\n').filter(line => line.trim()).map(line => {
    const row = object(JSON.parse(line))
    const pages = (Array.isArray(row.pages) ? row.pages : []).map(object).map(page => ({
      url: String(page.url ?? ''),
      ...(typeof page.kind === 'string' ? { kind: page.kind } : {}),
      text: typeof page.html === 'string' ? (htmlToText(page.html, true).lined ?? '') : typeof page.text === 'string' ? page.text : '',
    })).filter(page => page.url && page.text)
    return { id: String(row.company_id ?? row.id ?? ''), name: String(row.name ?? ''), website: typeof row.website === 'string' ? row.website : null, pages }
  }).filter(company => company.id)
}

interface Use { input_tokens: number; output_tokens: number; seconds: number; cut_short: boolean }
async function ask(python: string, agent: string, prompt: string, uses: Use[]): Promise<string> {
  const started = Date.now()
  let stdout: string
  try {
    const child = run(python, ['-c', CALL, agent, OPS], { env: childEnv(), timeout: 100_000, maxBuffer: 8_000_000 })
    child.child.stdin?.on('error', () => {}).end(JSON.stringify({ prompt, model: TEAM_READ_MODEL, max_tokens: 4096, response_kind: TEAM_READ_KIND }))
    stdout = (await child).stdout
  } catch (error) {
    // Its output can hold the prompt: only the last line of stderr, the error's class, is passed on.
    const said = String((error as { stderr?: unknown })?.stderr ?? '').trim().split('\n').at(-1) ?? ''
    throw new Error(/rate.?limit|429|usage limit/i.test(said) ? 'claude_limit' : /subscription_auth_required/.test(said) ? 'claude_not_on_subscription' : `call_failed ${said.split(':')[0]!.slice(0, 80)}`)
  }
  let reply: Json
  // A parse error quotes what it read, and that may be the answer: only a fixed reason is passed on.
  try { reply = object(JSON.parse(stdout)) } catch { throw new Error('call_answer_not_json') }
  const usage = object(reply.usage)
  if (reply.model !== TEAM_READ_MODEL && !String(reply.model ?? '').startsWith(TEAM_READ_MODEL)) throw new Error('model_not_served')
  uses.push({ input_tokens: Number(usage.input_tokens ?? 0) + Number(usage.cache_read_input_tokens ?? 0) + Number(usage.cache_creation_input_tokens ?? 0), output_tokens: Number(usage.output_tokens ?? 0), seconds: (Date.now() - started) / 1000, cut_short: reply.stop_reason === 'max_tokens' })
  // The search passes an answer cut short on as it is: its whole lines are read, and a cut last line fails the on-page checks.
  if (typeof reply.response !== 'string') throw new Error('answer_not_text')
  return reply.response
}

async function main() {
  const { values } = parseArgs({ options: { in: { type: 'string' }, out: { type: 'string' }, together: { type: 'string', default: '8' }, answers: { type: 'string' } } })
  if (!values.in || !values.out) throw new Error('Usage: team-read.mts --in companies.jsonl --out rows.jsonl [--together 8]')
  const python = process.env.DAZL_HERMES_PYTHON?.trim(), agent = process.env.DAZL_HERMES_AGENT?.trim()
  if (!python || !agent) throw new Error('Set DAZL_HERMES_PYTHON and DAZL_HERMES_AGENT to the buyer gateway\'s Python and Hermes folder. No model calls made.')
  const companies = loadCompanies(readFileSync(values.in, 'utf8'))
  const uses: Use[] = [], failed: string[] = []
  const started = Date.now()
  let first: number | null = null
  const answers: string[] = []
  const rows: TeamRead[] = await readTeams(companies, async (prompt, batch) => {
    const answer = await ask(python, agent, prompt, uses)
    if (values.answers) answers.push(JSON.stringify({ companies: batch.map(c => c.id), answer }))
    return answer
  }, {
    together: Math.max(1, Number(values.together) || 8),
    onRead: () => { first ??= (Date.now() - started) / 1000 },
    onError: (error, batch) => {
      const reason = (error as Error)?.message ?? 'failed'
      failed.push(...batch.map(c => c.id))
      process.stderr.write(`team read failed for ${batch.length} companies: ${reason}\n`)
      return reason !== 'claude_limit' && reason !== 'claude_not_on_subscription'
    },
  })
  if (values.answers) writeFileSync(values.answers, answers.join('\n') + '\n', { mode: 0o600 })
  const unread = companies.filter(c => !rows.some(r => r.company_id === c.id)).map(c => c.id)
  // Companies with no page text get an empty row, so the scorer counts them as read and found nothing.
  const all = [...rows, ...unread.filter(id => !failed.includes(id)).map(id => ({ company_id: id, people: [], emails: [] }))]
  writeFileSync(values.out, all.map(r => JSON.stringify({ company_id: r.company_id, people: r.people.map(p => ({ name: p.name, title: p.title, email: p.email })), emails: r.emails })).join('\n') + '\n')
  const price = scanModelPrice(TEAM_READ_MODEL)!
  const input = uses.reduce((n, u) => n + u.input_tokens, 0), output = uses.reduce((n, u) => n + u.output_tokens, 0)
  process.stderr.write(JSON.stringify({
    companies: companies.length, rows: all.length, failed: failed.length, model: TEAM_READ_MODEL, calls: uses.length,
    with_person: all.filter(r => r.people.length).length, with_person_email: all.filter(r => r.people.some(p => p.email)).length,
    with_any_email: all.filter(r => r.emails.length).length, input_tokens: input, output_tokens: output,
    list_price_usd: Math.round((input * price.in + output * price.out) / 1e4) / 100, first_rows_s: first, total_s: (Date.now() - started) / 1000,
    cut_short: uses.filter(u => u.cut_short).length, call_s_avg: uses.length ? Math.round(uses.reduce((n, u) => n + u.seconds, 0) / uses.length * 10) / 10 : null,
  }) + '\n')
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(error => { process.stderr.write(`${(error as Error).message}\n`); process.exit(1) })
