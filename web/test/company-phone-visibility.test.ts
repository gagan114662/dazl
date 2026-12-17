import assert from 'node:assert/strict'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { visibleLeadChannels } from '../lib/outreach/company-phone-visibility.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'

const phone = (value: string, host = 'company.example') => ({ kind: 'company_phone', value, source_url: 'https://' + host + '/contact' })
const email = { kind: 'email', value: 'office@company.example', source_url: 'https://company.example/' }

test('removes opt-outs before sending lead facts to the browser, including national formats', () => {
  const db = new Database(':memory:')
  try {
    migrateAllSqlite(db)
    const suppress = db.prepare('INSERT INTO phone_suppressions (tenant_id, phone, reason) VALUES (?, ?, ?)')
    suppress.run('a', '442079460100', 'unsubscribe')
    suppress.run('a', '15125550100', 'manual')
    const rows = { one: [phone('+44 (0) 20 7946 0100'), phone('020 7946 0100','sample.co.uk'), phone('0044 20 7946 0100'), { ...phone('0044 (0)20 7946 0100'), kind: 'phone' }, email],
      two: [phone('512 555 0100'), phone('+1 512 555 0100'), phone('+1 512 555 0101')] }
    assert.deepEqual(visibleLeadChannels(db, 'a', rows), { one: [email], two: [rows.two[2]] })
    assert.deepEqual(visibleLeadChannels(db, 'b', rows), { one: [email], two: rows.two })
  } finally { db.close() }
})

test('an unreadable suppression table withholds phone rows while retaining email', () => {
  const db = new Database(':memory:')
  try { assert.deepEqual(visibleLeadChannels(db, 'a', { one: [phone('+1 512 555 0100'), email] }), { one: [email] }) }
  finally { db.close() }
})
