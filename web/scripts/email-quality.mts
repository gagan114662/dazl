// #2550 step 3: the free reading of every address in a contacts file (lib/people/email-quality.ts), for the lead base on the search host.
//
//   node --experimental-strip-types --no-warnings scripts/email-quality.mts <contacts.jsonl> <out.jsonl[.gz]> <domains.jsonl> [concurrency]
//
// Each input line is JSON with email, source and seen_at (seconds), and optionally website and person; other fields are kept as they are.
// <domains.jsonl> keeps every finished mail-server reading, one per line, appended as it is taken: a run that stops and is started again
// asks again only what it did not finish, and a reading older than 30 days is retaken. An output name ending in .gz is written compressed
// (measured on 10,000 base listings: about 514 MB a million addresses plain, 66 MB compressed). The counts go to standard output and carry no
// address. The files hold addresses: keep them on the search host, never in this repository or a shared CI artifact.
import { createReadStream, createWriteStream, existsSync, readFileSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { createGzip } from 'node:zlib'
import { annotateContacts, type DomainReading } from '../lib/people/email-quality.ts'

const [input, output, cache, concurrency] = process.argv.slice(2)
if (!input || !output || !cache) { console.error('usage: email-quality.mts <contacts.jsonl> <out.jsonl[.gz]> <domains.jsonl> [concurrency]'); process.exit(2) }

const known = new Map<string, DomainReading>()
if (existsSync(cache)) for (const line of readFileSync(cache, 'utf8').split('\n')) {
  try { const r = JSON.parse(line) as DomainReading; if (r?.domain && r.verdict) known.set(r.domain, r) } catch { /* a line cut short by a stopped run is asked again */ }
}
const file = createWriteStream(output), kept = createWriteStream(cache, { flags: 'a' })
const out = output.endsWith('.gz') ? createGzip() : file
if (out !== file) out.pipe(file)
const started = Date.now()
const counts = await annotateContacts(createInterface({ input: createReadStream(input), crlfDelay: Infinity }), line => out.write(line + '\n') ? undefined : once(out, 'drain'), {
  known, concurrency: Number(concurrency) || 32, onReading: r => { kept.write(JSON.stringify(r) + '\n') },
})
out.end(); kept.end()
await Promise.all([once(file, 'finish'), once(kept, 'finish')])
const seconds = (Date.now() - started) / 1000, bytes = statSync(output).size
console.log(JSON.stringify({ ...counts, readings_kept_before: known.size, seconds, lookups_per_second: Math.round(counts.looked_up / Math.max(seconds, 0.001)),
  out_bytes: bytes, out_bytes_per_million_addresses: counts.addresses ? Math.round(bytes / counts.addresses * 1e6) : null }))
