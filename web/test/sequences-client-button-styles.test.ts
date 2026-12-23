import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
const css = ['app/globals.css', 'app/app-linear.css'].map(read).join('\n')

// Whole class tokens of every className literal, so a name that merely starts with a defined class (btn-ghost-missing) still counts as used.
export const buttonClasses = (source: string) => new Set(
  [...source.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\})/g)]
    .flatMap(m => (m[1] ?? m[2]).split(/\s+/))
    .filter(t => /^btn-[\w-]+$/.test(t)))
export const undefinedIn = (classes: Set<string>, sheet: string) => [...classes].filter(c => !new RegExp(`\\.${c}(?![\\w-])`).test(sheet))

test('every button class the sequences page uses is defined by a stylesheet', () => {
  const used = buttonClasses(read('app/app/outreach/sequences-client.tsx'))
  assert.ok(used.has('btn-ghost') && used.has('btn-primary'))
  assert.deepEqual(undefinedIn(used, css), [])
})

test('a class that only starts with a defined one is reported as undefined', () => {
  const used = buttonClasses('<button className="btn-ghost-missing text-xs"/><i className={`btn-primary btn-ghost`}/>')
  assert.deepEqual(undefinedIn(used, css), ['btn-ghost-missing'])
})
