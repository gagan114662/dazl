import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyContact } from '../lib/discover/enrich.ts'

// #2251: public team-page wording, https://enigma.rutgers.edu/our-team/.
const url = 'https://enigma.rutgers.edu/our-team/'
const text = 'Robert M. Hazen is a Senior Staff Scientist at the Carnegie Institution of Sciences’ Geophysical Laboratory and the Clarence Robinson Professor of Earth Sciences at George Mason University. Email: rhazen@ciw.edu' 

test('#2251 a person listed at another employer does not lend their email to the site owner', () => {
  const lead = { company: 'Rutgers University', domain: 'enigma.rutgers.edu', person: null } as never
  const candidate = { domain: 'enigma.rutgers.edu', person: 'Robert M. Hazen', title: 'Senior Staff Scientist', person_source_url: url, email: 'rhazen@ciw.edu', email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Our Team', page_age: null, text }
  const result = verifyContact(lead, candidate, new Map([[url, page]]))
  assert.equal(result.email, null)
})
