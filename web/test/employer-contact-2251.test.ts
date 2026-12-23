import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyContact } from '../lib/discover/enrich.ts'

// #2251: anonymised public team-page wording; all identities and addresses are fictional.
const url = 'https://example-institute.example/our-team/'
const text = 'Arden Example is a Senior Staff Scientist at the Other Example Institution’s Geophysical Laboratory and the Professor of Earth Sciences at Example University. Email: arden.example@other-example.example'

test('#2251 a person listed at another employer does not lend their email to the site owner', () => {
  const lead = { company: 'Example Institute', domain: 'example-institute.example', person: null } as never
  const candidate = { domain: 'example-institute.example', person: 'Arden Example', title: 'Senior Staff Scientist', person_source_url: url, email: 'arden.example@other-example.example', email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Our Team', page_age: null, text }
  const result = verifyContact(lead, candidate, new Map([[url, page]]))
  assert.equal(result.email, null)
})
