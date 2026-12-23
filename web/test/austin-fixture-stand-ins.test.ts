// Owner's rule for this public repository: a test file may not carry a person's name, email or phone, anything from a
// customer's account, or a lead saved in production. The Austin fixture keeps a stored scan's shape with made-up values;
// this pins that its company sites and addresses stay on .example names, so a real company's site or a person's real
// address pasted back into it fails here.
import test from 'node:test'
import assert from 'node:assert/strict'
import { AUSTIN_ENRICHMENTS, AUSTIN_LEADS } from './fixtures/austin-0e6a919e.ts'

const onExampleName = (host: string) => /\.example(\.invalid)?$/.test(host)
// The lead checks treat a job board or a profile page differently from a company's own page, so these keep real hosts.
const SHARED_HOSTS = new Set(['www.indeed.com', 'www.ziprecruiter.com', 'www.linkedin.com'])
const hostOk = (url: string) => { const host = new URL(url).hostname; return SHARED_HOSTS.has(host) || onExampleName(host) }

test('the Austin fixture keeps every company site, page and email address on .example names', () => {
  for (const lead of AUSTIN_LEADS) {
    if (lead.company_domain) assert.ok(onExampleName(lead.company_domain), `lead ${lead.id}: company domain`)
    assert.ok(hostOk(lead.source_url), `lead ${lead.id}: source page`)
  }
  for (const [i, row] of AUSTIN_ENRICHMENTS.entries()) {
    assert.ok(hostOk(row.source_url), `${row.kind} row ${i}: source page`)
    if (row.kind === 'email') assert.ok(onExampleName(row.value.split('@')[1] ?? ''), `${row.kind} row ${i}: address domain`)
    if (row.kind === 'linkedin') assert.ok(hostOk(row.value), `${row.kind} row ${i}: profile link`)
  }
})
