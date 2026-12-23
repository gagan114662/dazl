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

test('#2251 keeps a cross-domain address when the own page binds the person and role to the buyer', () => {
  const own = 'https://harbourhr.example/contact'
  const lead = { company: 'Harbour HR', domain: null, person: null } as never
  const candidate = { domain: 'harbourhr.example', person: 'Samina Sial', title: 'Owner', person_source_url: own, email: 'samina@saminasial.example', email_source_url: own, linkedin_url: null }
  const page = { url: own, title: 'Harbour HR', page_age: null, text: 'Harbour HR. Samina Sial, Owner. samina@saminasial.example.' }
  assert.equal(verifyContact(lead, candidate, new Map([[own, page]])).email, 'samina@saminasial.example')
})

test('#2251 keeps a parent-domain mailbox on the buyer\'s named subsite directory', () => {
  const own = 'https://secondary.board.example/lakeside/contact-us/'
  const lead = { company: 'Lakeside Catholic Secondary School', domain: null, person: null } as never
  const candidate = { domain: 'secondary.board.example', person: 'Dana Ruiz', title: 'Principal', person_source_url: own, email: 'ruizd@board.example', email_source_url: own, linkedin_url: null }
  const page = { url: own, title: 'Staff', page_age: null, text: 'Lakeside Catholic Secondary School. Dana Ruiz Principal RuizD@board.example.' }
  assert.equal(verifyContact(lead, candidate, new Map([[own, page]])).email, 'ruizd@board.example')
})
