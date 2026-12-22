// DAZL-344's served-page check of #2457 found the unread-message confirmation button unstyled: it used a class no stylesheet defines.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const css = ['app/globals.css', 'app/app-linear.css'].map(f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')).join('\n')
const page = readFileSync(new URL('../app/app/outreach/sequences-client.tsx', import.meta.url), 'utf8')

test('every button class the sequences page uses is defined by a stylesheet', () => {
  const used = new Set([...page.matchAll(/className="(?:[^"]*\s)?(btn-[a-z]+)(?:\s[^"]*)?"/g)].map(m => m[1]))
  assert.ok(used.size > 0)
  const undefinedClasses = [...used].filter(c => !new RegExp(`\\.${c}\\b`).test(css))
  assert.deepEqual(undefinedClasses, [])
})
