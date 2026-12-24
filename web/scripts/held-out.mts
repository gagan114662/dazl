// #2550 step 5: judge a held-out sample of the lead base on the companies' own sites (lib/people/held-out.ts), and print the rates.
//
//   node --experimental-strip-types --no-warnings scripts/held-out.mts judge <sample.jsonl> <judged.jsonl> [concurrency]
//   node --experimental-strip-types --no-warnings scripts/held-out.mts rates <judged.jsonl>
//
// Each sample line is one company: company_id, name, website, country, segment and contacts (email, phone, person, source, seen_at).
// docs/COMPANY-BASE.md says how the sample is drawn. judge appends one line a company to <judged.jsonl> as it finishes; a run that stops and
// is started again judges only the companies it has no line for. rates prints the published table and why sites were not read, counts only.
// The sample holds names, addresses and phones, and the judged file holds the base's company ids: keep both on the search host, never in
// this repository or a shared CI artifact.
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { judgeCompany, rates, ratesTable, readSiteWith, type HeldOutCompany, type Judged } from '../lib/people/held-out.ts'

const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } }) : []
const [verb, a, b, c] = process.argv.slice(2)

if (verb === 'rates' && a) {
  const judged = lines(a).filter((j): j is Judged => typeof j?.company_id === 'string'), unread = new Map<string, number>()
  for (const j of judged) if (j.unread) unread.set(j.unread, (unread.get(j.unread) ?? 0) + 1)
  console.log(ratesTable(rates(judged)))
  console.log(`\nSites not read: ${[...unread].sort((x, y) => y[1] - x[1]).map(([why, n]) => `${why} ${n}`).join(', ') || 'none'}`)
} else if (verb === 'judge' && a && b) {
  // A line cut short by a stopped run does not parse, so that company is judged again.
  const done = new Set(lines(b).map(j => j?.company_id).filter(Boolean))
  const out = createWriteStream(b, { flags: 'a' }), read = readSiteWith(), started = Date.now()
  const workers = Math.max(1, Number(c) || 16)
  const queue = createInterface({ input: createReadStream(a), crlfDelay: Infinity })[Symbol.asyncIterator]()
  let judged = 0
  const next = async (): Promise<HeldOutCompany | null> => {
    for (;;) {
      const r = await queue.next()
      if (r.done) return null
      let row: HeldOutCompany
      try { row = JSON.parse(r.value) } catch { continue }
      if (typeof row?.company_id === 'string' && !done.has(row.company_id)) { done.add(row.company_id); return row }
    }
  }
  await Promise.all(Array.from({ length: workers }, async () => {
    for (let row = await next(); row; row = await next()) {
      const j = await judgeCompany({ ...row, contacts: Array.isArray(row.contacts) ? row.contacts : [] }, read)
      if (!out.write(JSON.stringify(j) + '\n')) await once(out, 'drain')
      judged++
    }
  }))
  out.end(); await once(out, 'finish')
  console.log(JSON.stringify({ judged, judged_before: done.size - judged, seconds: (Date.now() - started) / 1000 }))
} else {
  console.error('usage: held-out.mts judge <sample.jsonl> <judged.jsonl> [concurrency] | rates <judged.jsonl>')
  process.exit(2)
}
