import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { sortLeads, readLeadsSort, writeLeadsSort } from '../app/app/leads/leads-table-sort.ts'

// #1038, PR 1 of 3: the Leads page default becomes a dense table (company / person / signal+date /
// fit / email status / approval state), sortable by fit and date with the choice surviving a reload,
// and a toggle keeps the existing card view. These pins lock the structure and the ordering; the
// rendered density proof (15+ rows at 1440x900) and the 390px check ride in test/ui/lead-cards.ui.mjs.
const table = readFileSync(new URL('../app/app/leads/leads-table.tsx', import.meta.url), 'utf8')
const client = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')

test('#1038 the table component renders the promised structure', () => {
  assert.match(table, /data-testid="leads-table"/, 'the table is identifiable')
  assert.match(table, /data-testid="leads-row"/, 'each lead is a row')
  assert.match(table, /data-testid="sort-fit"/, 'fit is a sort control')
  assert.match(table, /data-testid="sort-date"/, 'date is a sort control')
  for (const col of ['Company', 'Person', 'Signal', 'Fit', 'Email', 'Status']) {
    assert.ok(table.includes(col), `column header: ${col}`)
  }
  assert.match(table, /data-testid="contact-status" title=\{c\.contactStatus\.text\}>\{c\.contactStatus\.text\}/, 'the email status is the card\'s own sentence on one line, whole on hover')
  assert.doesNotMatch(table, /ContactStatusLine/, 'no boxed or barred status on a row')
  assert.match(table, /leadPerson/, 'person comes from the same buyer logic as the cards')
  assert.match(table, /from '\.\/leads-table-sort\.ts'/, 'the ordering lives in a dependency-free helper the table imports')
})

test('#1038 sortLeads orders by fit and date, unknown fit last, stable on ties', () => {
  const L = (id: string, fit: number | null, date: string) => ({ lead_id: id, company: id, signal: 's', fit, event_date: date })
  const rows = [L('a', 40, '2026-10-02'), L('b', 90, '2026-09-01'), L('c', null, '2026-10-05'), L('d', 90, '2026-10-01')]
  assert.deepEqual(sortLeads(rows, 'fit', 'desc').map(l => l.lead_id), ['b', 'd', 'a', 'c'], 'fit desc: 90s first (stable), then 40, unknown last')
  assert.deepEqual(sortLeads(rows, 'fit', 'asc').map(l => l.lead_id), ['a', 'b', 'd', 'c'], 'fit asc: lowest first')
  assert.deepEqual(sortLeads(rows, 'date', 'asc').map(l => l.lead_id), ['b', 'd', 'a', 'c'], 'date asc: oldest first')
  assert.deepEqual(sortLeads(rows, 'date', 'desc').map(l => l.lead_id), ['c', 'a', 'd', 'b'], 'date desc: newest first')
})

test('#1038 the sort choice persists through the storage seam', () => {
  const mem = new Map<string, string>()
  const store = { getItem: (k: string) => mem.has(k) ? mem.get(k)! : null, setItem: (k: string, v: string) => void mem.set(k, v) }
  writeLeadsSort({ key: 'date', dir: 'asc' }, store)
  assert.deepEqual(readLeadsSort(store), { key: 'date', dir: 'asc' }, 'a written choice reads back (survives reload)')
  assert.deepEqual(readLeadsSort({ getItem: () => null, setItem: () => {} }), { key: 'fit', dir: 'desc' }, 'default: highest fit first')
  assert.deepEqual(readLeadsSort({ getItem: () => 'not-json', setItem: () => {} }), { key: 'fit', dir: 'desc' }, 'corrupt storage falls back to the default')
})

// Owner decision 2026-12-12 (lists, not cards): the list is always the one-line table; the card view and its toggle are gone,
// on a phone too. The lead's full card opens beside the list.
test('the Leads list is always one line per lead; a row opens the lead beside the list', () => {
  for (const gone of ['leads-view-toggle', 'view-table', 'view-cards', 'effectiveLeadsView', 'compactLeads', "localStorage.getItem('leads-view')"]) assert.equal(client.includes(gone), false, gone)
  assert.match(client, /<LeadsTable leads=\{visibleLeads\.filter[^\n]*openId=\{panelLead\?\.id \?\? null\} onOpen=\{openLeadPanel\} \/>/)
  assert.match(client, /\{panelLead && <aside data-testid="lead-panel"[^\n]*className="lead-panel">/)
  assert.match(client, /\{leadCard\(panelLead\)\}/, 'the panel shows the lead\'s whole card: proof, contact and every action')
  assert.match(client, /new URLSearchParams\(window\.location\.search\)\.get\('lead'\)/, 'a link can open a lead')
  assert.match(client, /if \(e\.key === 'Escape'\) setOpenLead\(null\)/)
})

test('a row has no buttons of its own beyond opening it, at most one pill, and never wraps', () => {
  const row = table.slice(table.indexOf('<tr key={l.id}'), table.indexOf('</tr>', table.indexOf('<tr key={l.id}')))
  assert.equal((row.match(/<button/g) ?? []).length, 1, 'the one button opens the lead (keyboard reach)')
  assert.match(row, /data-testid="open-lead"/)
  assert.doesNotMatch(row, /btn-primary|onWriteMessage|<Pill/)
  assert.equal((row.match(/<LeadHeatBadge/g) ?? []).length, 1, 'the one pill')
  assert.match(row, /onClick=\{\(\) => onOpen\?\.\(l\.id\)\}/)
  // the same identity step as the card, so a buyer the card names never reads "No buyer named yet" in the list
  assert.match(table, /import \{ identityOf \} from '@\/lib\/scan\/opportunity'/)
  assert.match(table, /leadPerson\(l\.enrichments, icpWho, undefined, identityOf\(\{ id: l\.id, contact: l\.contact \}, l\.enrichments \?\? \[\]\)\)/)
  const css = readFileSync(new URL('../app/app-linear.css', import.meta.url), 'utf8')
  assert.match(css, /\.app-ui\.app-shell \.lead-rows tbody tr \{ height: 34px;/)
  assert.match(css, /\.app-ui\.app-shell \.lead-rows td \{ white-space: nowrap; overflow: hidden; text-overflow: ellipsis;/)
})

test("#1038 review fixes: unreadable drafts never read as a decision, and the approval states hold", () => {
  // (c) an honest "couldn't load" when drafts could not be read (drafted == null), never "To decide"
  assert.match(table, /drafted == null/, 'the table knows the unreadable-drafts case')
  const cantLoad = table.indexOf('couldn&apos;t load'); const pill = table.indexOf('<LeadHeatBadge lead={l} />')
  assert.ok(cantLoad !== -1, "the honest 'couldn't load' state exists")
  assert.ok(pill !== -1 && cantLoad < pill, "couldn't load is the branch before the ready pill")
  // the approval states: Rejected wins, Approved next
  assert.match(table, /quarantined_at[\s\S]{0,120}?Rejected/, 'quarantined reads Rejected')
  assert.match(table, /approved\[l\.id\] \|\| drafted\?\.has\(l\.id\)[\s\S]{0,120}?Approved/, 'approved or drafted reads Approved')
})

test('#1038 review fixes: the list renders the tab-filtered set', () => {
  const uses = client.match(/visibleLeads\.filter\(l => leadTab === 'rejected'/g) ?? []
  assert.equal(uses.length, 1, 'one list, one tab filter')
  assert.match(client, /<LeadsTable leads=\{visibleLeads\.filter/, 'the table renders the filtered set')
})
