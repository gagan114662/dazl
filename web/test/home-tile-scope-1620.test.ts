// #1620: Home's 30-day numbers say they cover every search, so they are not read as one search's count.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { homeWindowHeading, homeWindowScope } from '../lib/outreach/hold-words.ts'
import { renderHomePanel } from './helpers/home-panel.ts'

test('#1620 the heading and the scope line name every search and the window', () => {
  assert.equal(homeWindowHeading(30), 'Last 30 days, all your searches')
  assert.equal(homeWindowScope(30), 'These numbers cover every search in the last 30 days. Open a search for its own totals.')
})

// Production (2026-11-24): 15 lead rows in the window came from 13 companies, so a line saying every company counts once was
// untrue of any number that counts lead rows. The scope line claims no unit; the counts that repeat a company say so themselves.
test('#1620 Home shows the heading and the scope line for the window its results cover, with no per-company claim', () => {
  for (const days of [30, 7]) {
    const results = {
      since: 100, window_days: days, tiles: { leads: 15, contacted: 2, replied: 1, interested: 0 }, companies: 13, unnamed_leads: 0,
      by_signal: [{ signal: 'hiring', leads: 9, contacted: 2, replied: 1, interested: 0 }, { signal: 'unknown', leads: 6, contacted: 0, replied: 0, interested: 0 }],
      latest_leads: [{ id: 'l', job_id: 'a'.repeat(24), company: 'Example Offices', created_at: 104 }], latest_replies: [],
    }
    const html = renderHomePanel(results, 'failed', [])
    assert.match(html, new RegExp(`<h2 id="h-results"[^>]*>Last ${days} days, all your searches</h2>`))
    assert.match(html, new RegExp(`data-testid="results-scope">These numbers cover every search in the last ${days} days\\. Open a search for its own totals\\.</p>`))
    assert.doesNotMatch(html, /counts once|one count per company|once for each search/)
    assert.match(html, /data-testid="new-leads">\(15 found; a company found more than once counts each time\)<\/span>/)
    const footnote = html.match(/data-testid="results-by-signal">[\s\S]*?<p class="home-count">([^<]*)<\/p>/)?.[1]
    assert.equal(footnote, '15 leads from 13 companies. In the Leads column, a company found more than once counts each time. Contacted counts sent emails. Replied and Interested count conversations.')
  }
})
