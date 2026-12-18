import assert from 'node:assert/strict'
import { test } from 'node:test'
import { filterProspects, allProspects, type ListFilters } from '../app/app/leads/leads-table-filter.ts'

const ordered = [
  { c: { company: 'Hill Dental' }, person: { name: 'Joël García', title: 'Practice owner' },
    contact: { email: 'team@hill.example', lines: [{ number: '+1 (905) 555-0101' }, { number: '416.555.0199' }] } },
  { c: { company: 'East Dental' }, person: null, contact: { email: null, lines: [{ number: '905-555-0111' }] } },
  { c: { company: 'Bay Orthodontics' }, person: null, contact: { email: 'hello@bay.example', lines: [] } },
  { c: { company: 'West Dental' }, person: null, enrichments: [{ value: 'hidden@west.example' }, { value: '9055550133' }] },
]
const matches = (query: string, channel: ListFilters['channel'] = 'all') =>
  filterProspects(ordered, { query, channel }).rows.map(row => row.c.company)

test('matches displayed company, person, title and sourced email but never raw contact facts', () => {
  for (const query of [' HILL   dental ', 'joel garcia', 'owner', 'TEAM@HILL']) assert.deepEqual(matches(query), ['Hill Dental'])
  for (const query of ['hidden@west', '9055550133', 'Dental 905']) assert.deepEqual(matches(query), [])
})

test('searches any published line independent of formatting without matching punctuation alone', () => {
  for (const query of ['9055550101', '+1 905 555 0101', '(416) 555-0199']) assert.deepEqual(matches(query), ['Hill Dental'])
  assert.deepEqual(matches('---'), [])
  assert.deepEqual(matches('905', 'email'), ['Hill Dental'])
})

test('counts matching leads once per channel, preserves order and keeps total counts intact', () => {
  const { counts, rows } = filterProspects(ordered, { query: 'dental', channel: 'contact' })
  assert.deepEqual(counts, { all: 3, contact: 2, email: 1, phone: 2 })
  assert.deepEqual(rows, [ordered[0], ordered[1]])
  assert.deepEqual(matches('', 'phone'), ['Hill Dental', 'East Dental'])
  assert.deepEqual(matches('', 'email'), ['Hill Dental', 'Bay Orthodontics'])
  assert.deepEqual(filterProspects(ordered, allProspects), { counts: { all: 4, contact: 3, email: 2, phone: 2 }, rows: ordered })
})
