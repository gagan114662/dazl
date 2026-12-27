import assert from 'node:assert/strict'
import test from 'node:test'
import { saveSearchDraft, takeSearchDraft } from '../lib/search-draft.ts'

function tabStorage() {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value) },
    removeItem: (key: string) => { items.delete(key) },
  }
}

const request = 'Independent design studios looking for review software'
const design = 'design-workspace'
const inventory = 'inventory-workspace'

test('#2552 hands a saved search to the matching workspace once', () => {
  const storage = tabStorage()
  assert.equal(saveSearchDraft(storage, design, ` ${request} `), true)
  assert.equal(takeSearchDraft(storage, design), request)
  assert.equal(takeSearchDraft(storage, design), '')
})

test('#2552 discards a saved search rather than showing it in another workspace', () => {
  const storage = tabStorage()
  assert.equal(saveSearchDraft(storage, design, request), true)
  assert.equal(takeSearchDraft(storage, inventory), '')
  assert.equal(takeSearchDraft(storage, design), '')
})

test('#2552 waits for workspace confirmation before reading a saved search', () => {
  const storage = tabStorage()
  assert.equal(saveSearchDraft(storage, null, request), false)
  assert.equal(takeSearchDraft(storage, design), '')
  assert.equal(saveSearchDraft(storage, design, request), true)
  assert.equal(takeSearchDraft(storage, null), '')
  assert.equal(takeSearchDraft(storage, design), request)
})
