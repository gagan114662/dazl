// Owner's rule for this public repository: a test file may not carry a person's name, email or phone, anything from a
// customer's account, or a lead saved in production. The Austin fixture keeps a stored scan's shape with made-up values;
// this pins the parts a check can tell apart from real ones: company sites and addresses stay on .example names, and
// links on shared hosts carry a made-up id, so a real site, address, posting or profile pasted back into it fails here.
// It cannot tell a real person's name from a made-up one.
import test from 'node:test'
import assert from 'node:assert/strict'
import { AUSTIN_ENRICHMENTS, AUSTIN_LEADS } from './fixtures/austin-0e6a919e.ts'

const onExampleName = (host: string) => /\.example(\.invalid)?$/.test(host)
// The lead checks treat a job board or a profile page differently from a company's own page, so these keep real hosts.
const SHARED_HOSTS = new Set(['www.indeed.com', 'www.ziprecruiter.com', 'www.linkedin.com'])
// The fixture's made-up ids: zero-padded, ending in its own lead number.
const MADE_UP_ID = /0000b00\d/
const linkOk = (url: string) => {
  const host = new URL(url).hostname
  return onExampleName(host) || (SHARED_HOSTS.has(host) && MADE_UP_ID.test(url))
}

test('the Austin fixture keeps company sites and addresses on .example names and shared-host links on made-up ids', () => {
  for (const lead of AUSTIN_LEADS) {
    if (lead.company_domain) assert.ok(onExampleName(lead.company_domain), `lead ${lead.id}: company domain`)
    assert.ok(linkOk(lead.source_url), `lead ${lead.id}: source page`)
  }
  for (const [i, row] of AUSTIN_ENRICHMENTS.entries()) {
    assert.ok(linkOk(row.source_url), `${row.kind} row ${i}: source page`)
    if (row.kind === 'email') assert.ok(onExampleName(row.value.split('@')[1] ?? ''), `${row.kind} row ${i}: address domain`)
    if (row.kind === 'linkedin') assert.ok(linkOk(row.value), `${row.kind} row ${i}: profile link`)
  }
})
