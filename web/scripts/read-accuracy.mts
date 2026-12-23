// #2550: the accuracy set for a company read (lib/evals/read-accuracy.ts), on the search host. docs/COMPANY-BASE.md says how it was
// drawn and labelled.
//
//   node --experimental-strip-types --no-warnings scripts/read-accuracy.mts save <draw.json> <set-dir> [concurrency]
//   node --experimental-strip-types --no-warnings scripts/read-accuracy.mts sheets <set-dir>
//   node --experimental-strip-types --no-warnings scripts/read-accuracy.mts check <set-dir> <labels.jsonl>
//   node --experimental-strip-types --no-warnings scripts/read-accuracy.mts old <set-dir> <rows.jsonl> [concurrency] [who]
//   node --experimental-strip-types --no-warnings scripts/read-accuracy.mts score <set-dir> <labels.jsonl> <reader>=<rows.jsonl> ...
//
// save draws companies with their own website from the company base for each place and category of <draw.json> ({ base, seed, per_cell,
// categories, places: [{ box, country }], exclude: [jsonl files whose company_id lines are left out] }) and saves every answer the product's site
// reader asks for, and the listed home page with up to three own-site team, about or contact pages, one gzip file a company under
// <set-dir>/companies. A company already saved is not fetched again. sheets writes one plain-text page a company for labelling,
// check counts labelled names and addresses that no saved page prints (and fails on any), old writes the product reader's rows for a
// search whose buyer roles are [who] (roles separated by ";"), and score prints the table. A replay that reports pages asked for but
// never saved read less than a live run would, so its scores are not comparable.
// Everything under <set-dir> holds names and addresses: keep it on the search host, never in this repository or a CI artifact.
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { crawlSite, rawGet, type Get } from '../lib/connectors/sitecrawl.ts'
import { revealEmails } from '../lib/people/email-reveal.ts'
import { printed, readOld, score, scoreTable, siteHost, unprinted, type Label, type ReadRow, type SavedCompany, type SavedResponse } from '../lib/evals/read-accuracy.ts'

const [verb, a, b, ...rest] = process.argv.slice(2)
const jsonl = <T,>(file: string): T[] => readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as T)
const companies = (dir: string): SavedCompany[] => existsSync(join(dir, 'companies'))
  ? readdirSync(join(dir, 'companies')).filter(f => f.endsWith('.json.gz')).sort().map(f => JSON.parse(gunzipSync(readFileSync(join(dir, 'companies', f))).toString('utf8')) as SavedCompany)
  : []
// Written whole or not at all: save skips a company whose file exists, so a half-written file would stay half.
const writePrivate = (file: string, data: string | Buffer) => { writeFileSync(`${file}.part`, data, { mode: 0o600 }); chmodSync(`${file}.part`, 0o600); renameSync(`${file}.part`, file) }
const privateDir = (dir: string) => { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700) }
// The listed home page as the fast read asks for it (https, since the product's fetch reads nothing else).
const homeUrl = (website: string) => website.includes('://') ? website.replace(/^http:/i, 'https:') : `https://${website}`
// The fast read's choice of pages (spike/fast-company-read, ops/spikes/fast_company_read.py): own-host links whose path names a team,
// about or contact page, people pages first, then the shortest. Used only to save what that read will ask for.
function fastLinks(html: string, finalUrl: string): string[] {
  const host = URL.parse(finalUrl)?.hostname, links: string[] = []
  for (const m of html.matchAll(/href=["']([^"'#]+)/g)) {
    const u = URL.parse(m[1], finalUrl)
    if (u && u.hostname === host && /team|about|contact|staff|people|our-|meet/i.test(u.pathname) && !links.includes(u.href)) links.push(u.href)
  }
  return links.sort((x, y) => Number(!/team|staff|people|meet/i.test(x)) - Number(!/team|staff|people|meet/i.test(y)) || x.length - y.length).slice(0, 3)
}

async function save(drawFile: string, dir: string, concurrency: number) {
  const draw = JSON.parse(readFileSync(drawFile, 'utf8')) as { base?: string; seed: string; per_cell: number; categories: string[]; places: { box: number[]; country: string }[]; exclude?: string[] }
  const base = draw.base ?? 'http://127.0.0.1:48904'
  const excluded = new Set((draw.exclude ?? []).flatMap(f => jsonl<{ company_id?: string }>(f).map(r => { if (!r.company_id) throw new Error(`${f}: a line with no company_id`); return r.company_id })))
  privateDir(dir); privateDir(join(dir, 'companies'))
  const picked: { id: string; name: string; website: string; country: string; category: string }[] = []
  // One list a place and category: a list of several kinds puts its first kind first, so one list would draw mostly that kind.
  for (const place of draw.places) for (const category of draw.categories) {
    const head = await (await fetch(`${base}/companies`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ categories: [category], places: [{ ...place, shape: null }] }) })).json() as { id: string; kept: number }
    const rows: { id: string; name: string; website: string | null; own_site: boolean; country: string; category: string }[] = []
    // The first 400 of a list, which is sorted best first, are plenty to draw three from; a list can hold tens of thousands.
    for (let off = 0; off < Math.min(head.kept, 400); off += 50) rows.push(...(await (await fetch(`${base}/companies/${head.id}?offset=${off}&limit=50`)).json() as { rows: typeof rows }).rows)
    // A seeded order, so the same draw file picks the same companies, and nobody picks them by hand.
    const order = (id: string) => createHash('sha256').update(draw.seed + id).digest('hex')
    picked.push(...rows.filter(r => r.website && r.own_site && !excluded.has(r.id) && !picked.some(p => p.id === r.id)).sort((x, y) => order(x.id).localeCompare(order(y.id))).slice(0, draw.per_cell)
      .map(r => ({ id: r.id, name: r.name, website: r.website!, country: r.country, category: r.category })))
  }
  const queue = picked.filter(p => !existsSync(join(dir, 'companies', `${p.id}.json.gz`)))
  let saved = 0
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let p = queue.shift(); p; p = queue.shift()) {
      const host = siteHost(p.website)
      if (!host) continue
      const responses: Record<string, SavedResponse | null> = {}
      const rec: Get = async (url, opts) => {
        if (!Object.hasOwn(responses, url)) {
          const r = await rawGet(url, 0, undefined, undefined, opts?.signal, opts?.noRedirect)
          responses[url] = r ? { status: r.status, body: r.body, finalUrl: r.finalUrl, ...(r.redirect ? { redirect: r.redirect } : {}), ...(r.text ? { text: r.text } : {}) } : null
        }
        const r = responses[url]
        return r ? { ...r } : null
      }
      await crawlSite(host, rec)
      const home = await rec(homeUrl(p.website))
      if (home && home.status === 200 && home.body) for (const u of fastLinks(home.body, home.finalUrl)) await rec(u)
      const c: SavedCompany = { company_id: p.id, name: p.name, website: p.website, country: p.country, category: p.category, saved_at: Math.floor(Date.now() / 1000), responses }
      writePrivate(join(dir, 'companies', `${p.id}.json.gz`), gzipSync(JSON.stringify(c)))
      saved++
    }
  }))
  const all = companies(dir), read = all.filter(c => readable(c).length)
  console.log(JSON.stringify({ drawn: picked.length, saved_now: saved, saved: all.length, with_a_page_read: read.length, pages_read: read.reduce((n, c) => n + readable(c).length, 0) }))
}

const readable = (c: SavedCompany) => Object.entries(c.responses).filter((e): e is [string, SavedResponse] => !!e[1] && e[1].status === 200 && !!e[1].body && !e[0].endsWith('/robots.txt'))
// A page's text with a line break at each block, so a labeller reads cards and lists as they look.
// A page cut at the fetch's size limit can end inside a style or script, which then runs to the end.
const lines = (html: string) => revealEmails(html).replace(/<(script|style|svg|noscript)\b[\s\S]*?(?:<\/\1>|$)/gi, ' ').replace(/<(br|p|div|li|tr|h[1-6]|section|article|header|footer)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean)

function sheets(dir: string) {
  privateDir(join(dir, 'sheets'))
  let n = 0
  for (const c of companies(dir)) {
    const pages = readable(c)
    if (!pages.length) continue
    const seen = new Set<string>(), out = [`company_id: ${c.company_id}`, `company: ${c.name}`, `website: ${c.website}`, `country: ${c.country}`, `category: ${c.category}`]
    for (const [url, r] of pages) {
      const html = revealEmails(r.body), addresses = [...new Set([...html.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map(m => m[0].toLowerCase()))]
      out.push('', `=== PAGE ${url}`, `addresses in this page's markup: ${addresses.join(', ') || 'none'}`)
      for (const l of lines(r.body)) if (!seen.has(l)) { seen.add(l); out.push(l) }
    }
    writePrivate(join(dir, 'sheets', `${c.company_id}.txt`), out.join('\n') + '\n')
    n++
  }
  console.log(JSON.stringify({ sheets: n }))
}

function check(dir: string, labelFile: string) {
  const saved = companies(dir).filter(c => readable(c).length), by = new Map(saved.map(c => [c.company_id, printed(c)])), labels = jsonl<Label>(labelFile)
  const bad: { company_id: string; names: number; addresses: number }[] = []
  for (const l of labels) {
    const p = by.get(l.company_id)
    const u = p ? unprinted(l, p) : { names: -1, addresses: -1 }
    if (u.names || u.addresses) bad.push({ company_id: l.company_id, ...u })
  }
  const labelled = new Set(labels.map(l => l.company_id))
  console.log(JSON.stringify({ labels: labels.length, not_printed: bad, unlabelled: saved.filter(c => !labelled.has(c.company_id)).length }))
  if (bad.length) process.exitCode = 1
}

// Companies are read side by side: a replay fetches nothing, but crawlSite still waits a site's robots.txt crawl-delay between its pages.
async function old(dir: string, out: string, concurrency: number, who?: string) {
  const queue = companies(dir).filter(c => readable(c).length), rows = new Map<string, string>(), missed: string[] = [], order = queue.map(c => c.company_id)
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      const { company_id, people, emails } = await readOld(c, missed, who)
      rows.set(company_id, JSON.stringify({ company_id, people, emails }))
    }
  }))
  writePrivate(out, order.map(id => rows.get(id)).join('\n') + '\n')
  console.log(JSON.stringify({ rows: rows.size, asked_but_not_saved: missed.length }))
}

function scoreAll(dir: string, labelFile: string, readers: string[]) {
  const pages = new Map(companies(dir).map(c => [c.company_id, printed(c)])), labels = jsonl<Label>(labelFile)
  console.log(scoreTable(readers.map(spec => { const at = spec.indexOf('='); return { reader: spec.slice(0, at), score: score(labels, jsonl<ReadRow>(spec.slice(at + 1)), pages) } })))
}

if (verb === 'save' && a && b) await save(a, b, Number(rest[0]) || 16)
else if (verb === 'sheets' && a) sheets(a)
else if (verb === 'check' && a && b) check(a, b)
else if (verb === 'old' && a && b) await old(a, b, Number(rest[0]) || 8, rest[1])
else if (verb === 'score' && a && b && rest.length && rest.every(r => r.indexOf('=') > 0)) scoreAll(a, b, rest)
else {
  console.error('usage: read-accuracy.mts save <draw.json> <set-dir> [concurrency] | sheets <set-dir> | check <set-dir> <labels.jsonl> | old <set-dir> <rows.jsonl> [concurrency] [who] | score <set-dir> <labels.jsonl> <reader>=<rows.jsonl> ...')
  process.exit(2)
}
