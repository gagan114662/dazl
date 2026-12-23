import test from 'node:test'
import assert from 'node:assert/strict'
import { saveIntroduction, takeIntroduction } from '../lib/landing-intro.ts'

function tab() {
  const data = new Map<string,string>()
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, value: string) => { data.set(k, value) },
    removeItem: (k: string) => { data.delete(k) },
  }
}

test('a website or introduction survives sign-in once in the same tab only', () => {
  for (const input of ['studio.example', 'Sales training and coaching for B2B teams']) {
    const storage = tab()
    assert.ok(saveIntroduction(storage, input, 100))
    assert.equal(takeIntroduction(tab(), 200), '')
    assert.equal(takeIntroduction(storage, 200), input)
    assert.equal(takeIntroduction(storage, 201), '')
  }
})

test('abandoned, invalid and unavailable drafts cannot replace an introduction', () => {
  const storage = tab()
  for (const time of [99, 600100]) {
    saveIntroduction(storage, 'studio.example', 100)
    assert.equal(takeIntroduction(storage, time), '')
  }
  for (const bad of [' ', 'ftp://example.com', 'me@example.com', 'x'.repeat(601)]) {
    saveIntroduction(storage, 'studio.example', 100)
    assert.equal(saveIntroduction(storage, bad, 101), false)
    assert.equal(takeIntroduction(storage, 102), '')
  }
  const blocked = () => { throw Error('unavailable') }
  assert.equal(saveIntroduction({ ...storage, setItem: blocked }, 'studio.example', 100), false)
  assert.equal(takeIntroduction({ ...storage, getItem: blocked }, 102), '')
  assert.equal(takeIntroduction({ ...storage, getItem: () => '{' }, 102), '')
})
