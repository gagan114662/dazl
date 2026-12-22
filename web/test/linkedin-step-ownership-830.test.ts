import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { Db } from '../lib/db/client.ts'
import { createLinkedinSteps, linkedinStepsPage } from '../lib/outreach/linkedin-steps.ts'
import { bothEngines } from './helpers/engines.ts'

const now = 1_800_000_000

async function savedSequence(db: Db, tenant: string, fixture: string) {
  const { company, url } = JSON.parse(readFileSync(new URL(`./fixtures/careers-2020/${fixture}.json`, import.meta.url), 'utf8')) as { company: string; url: string }
  const job = `${tenant}-job`, lead = `${tenant}-lead`, sequence = `${tenant}-sequence`, draft = `${tenant}-draft`
  const email = `ops@${tenant}.example.test`
  const body = 'Hi there,\n\nI saw you are hiring.\n\nWe help with scheduling.\n\nOpen to a quick chat?'
  await db.run("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status) VALUES (?, ?, 'Scheduling service', 'Software', 'Europe', 'running')", [job, tenant])
  await db.run("INSERT INTO leads (id, scan_job_id, company, signal, source_url) VALUES (?, ?, ?, 'Hiring', ?)", [lead, job, company, url])
  await db.run("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, ?, ?, ?, 'Scheduling', ?)", [draft, tenant, lead, email, body])
  await db.run('INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email) VALUES (?, ?, ?, ?, ?)', [sequence, tenant, lead, draft, email])
  await db.run("INSERT INTO sequence_steps (tenant_id, sequence_id, step, subject, body) VALUES (?, ?, 1, 'Scheduling', ?)", [tenant, sequence, body])
  await createLinkedinSteps(db, tenant, sequence, ['connect'], now)
  return { job, lead, company }
}

bothEngines('#830 the LinkedIn step read requires an owned source scan, not just an owned sequence', async ({ db }) => {
  const first = await savedSequence(db, 'first-workspace', 'bolt-named-by-ziggy')
  const second = await savedSequence(db, 'second-workspace', 'spotify-named-by-ziggy')
  const visibleLeads = async (tenant: string) => (await linkedinStepsPage(db, tenant, now)).steps.map(s => [s.lead_id, s.company])
  assert.deepEqual(await visibleLeads('first-workspace'), [[first.lead, first.company]])
  assert.deepEqual(await visibleLeads('second-workspace'), [[second.lead, second.company]])

  // Model a stale sequence whose source scan no longer belongs to its workspace. There is no account at the retired id.
  await db.run('UPDATE scan_jobs SET user_id = ? WHERE id = ?', ['retired-workspace', first.job])
  assert.equal((await linkedinStepsPage(db, 'first-workspace', now)).steps.length, 0, 'a stale step must not be listed')
  assert.deepEqual(await visibleLeads('second-workspace'), [[second.lead, second.company]])
})
