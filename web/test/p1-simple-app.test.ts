// Owner decision 2026-12-12: the signed-in app is four menu items, a Home that is one question and one field, a Settings
// page of three sections, and the home page's own look. The rendered check is the pre-switch look check on the compiled
// candidate (release tooling look-check.mjs); these hold the source to the same contract in `npm test`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL('../' + p, import.meta.url), 'utf8')
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

test('the sidebar is exactly Search, Leads, Inbox, Settings: no groups, no More, no plans link', () => {
  const nav = code('app/app/nav.tsx')
  assert.deepEqual([...nav.matchAll(/href: '([^']+)', label: '([^']+)'/g)].map(m => [m[2], m[1]]), [['Search', '/app'], ['Leads', '/app/leads?latest=1'], ['Inbox', '/app/inbox'], ['Settings', '/app/settings']])
  for (const gone of ['Find', 'Engage', 'Your business', 'Plays', 'Outcomes', 'Campaigns', 'Outreach', 'More', 'Plans and pricing', '<details', '<summary', 'uppercase'])
    assert.equal(nav.includes(gone), false, gone)
  assert.match(code('app/app/layout.tsx'), /<Suspense fallback=\{null\}><Nav \/><\/Suspense>/)
})

test('Home is one question, one field and Start search; what you sell and the second New search button are gone', () => {
  const page = code('app/app/page.tsx')
  assert.deepEqual([...page.matchAll(/<([A-Z]\w+) \/>/g)].map(m => m[1]), ['HomeSearch', 'HomeResultsPanel'])
  for (const gone of ['NewSearchLink', 'Welcome to dazl', 'ReadyCard', 'Journey', 'Readiness', 'FeatureDiscovery', 'setup-details', '<details'])
    assert.equal(page.includes(gone), false, gone)
  const box = code('app/app/leads/app-search-start.tsx')
  assert.match(box, /<h1 [^>]*><label htmlFor="app-search-query">Who do you want to reach\?<\/label><\/h1>/)
  assert.equal((box.match(/<(?:input|textarea)\b/g) ?? []).length, 1, 'one field')
  assert.match(box, /'Start search'/)
  for (const gone of ['What you sell', 'Save what you sell', 'app-search-offer', 'New search'])
    assert.equal(box.includes(gone), false, gone)
})

test('Home shows nothing under the field until there is something to show, and never a tile of zero', () => {
  const results = code('app/app/home-results.tsx')
  assert.match(results, /if \(empty && unfinished\.length === 0\) return null/)
  assert.match(results, /=> n === 0 \? null : \(/)
  assert.match(results, /\{!noneReady && <Link href=\{readyHref\}/)
  assert.equal(results.includes('results-empty'), false, 'no "Nothing yet" line')
  assert.match(results, /\{r\.latest_replies\.length > 0 && <div className="card p-4"><h3[^>]*>Latest replies/)
})

test('Settings is three sections: Plan, Account, Connect your email; every other panel sits inside one of them, closed', () => {
  const page = code('app/app/settings/page.tsx')
  assert.deepEqual([...page.matchAll(/<h2 [^>]*>([^<]+)<\/h2>/g)].map(m => m[1]), ['Plan', 'Account', 'Connect your email'])
  assert.deepEqual([...page.matchAll(/<section id="([a-z]+)"/g)].map(m => m[1]), ['plan', 'account', 'gmail'])
  assert.equal(page.includes('Settings sections'), false, 'no row of section links')
  const top = page.replace(/<details[\s\S]*?<\/details>/g, '')
  assert.deepEqual([...top.matchAll(/<([A-Z]\w+Panel)\b/g)].map(m => m[1]), ['PlanPanel', 'SellsPanel', 'AccountPanel', 'GmailPanel'], 'what shows before anything is opened')
  for (const kept of ['TeamPanel', 'SessionsPanel', 'LifecyclePanel', 'AuditPanel', 'MemoryPanel', 'CompetitorsPanel', 'RepliesPanel', 'AutopilotPanel', 'CrmPanel', 'CalcomPanel', 'EnrichmentPanel', 'UsagePanel', 'AdvancedPanel', 'LinkedInExtensionPanel', 'SearchMarketPanel'])
    assert.equal((page.match(new RegExp('<' + kept + '\\b', 'g')) ?? []).length, 1, kept + ' is still reachable')
  assert.equal((page.match(/<details className="drawer card mb-4"/g) ?? []).length, 3)
  assert.equal(/<details[^>]*\bopen\b/.test(page), false, 'groups start closed')
  // a link to a part inside a closed group still lands on it
  assert.match(code('app/app/settings/open-on-hash.tsx'), /group\.open = true/)
  assert.match(page, /<OpenOnHash \/>/)
})

test('the signed-in look is the home page\'s: no canvas, line or heading override of its own', () => {
  const css = code('app/signed-in-polish.css')
  assert.doesNotMatch(css, /#fff\b|#ffffff|background-color|--canvas|--color-dazl-canvas\s*:|--line\s*:|--line-2\s*:|--color-dazl-line\s*:|--color-dazl-line-strong\s*:/)
  assert.match(css, /\.app-shell h1 \{ font-family: var\(--font-dazl-display\); font-weight: 700;/)
  assert.match(css, /\.app-shell :is\(\.card, \.row-box\) \{\s*border: 1px solid var\(--color-dazl-line\);\s*border-radius: 12px;\s*background: var\(--color-dazl-surface\);/)
  const tokens = read('app/design-tokens.css')
  for (const [name, value] of [['canvas', '#fdfcf4'], ['ink', '#221d1a'], ['line', '#ddd7cc'], ['surface', '#ffffff']])
    assert.match(tokens, new RegExp('--color-dazl-' + name + ':\\s*' + value))
})

test('Leads has no Campaign page button, no repeating-searches box and no line about where searches start; Home has no held line or by-source table', () => {
  const leads = code('app/app/leads/leads-client.tsx')
  for (const gone of ['Campaign page', 'campaign-page-link', 'Manage in Plays', 'manage-plays', 'repeating-heading', 'watch-query', 'Searches start on', 'say what you sell'])
    assert.equal(leads.includes(gone), false, gone)
  assert.match(leads, /Download CSV/)
  const home = code('app/app/home-results.tsx')
  for (const gone of ['ready-held', 'held-line', 'Not ready', 'by-signal', 'by_signal', 'By signal or source'])
    assert.equal(home.includes(gone), false, gone)
})
