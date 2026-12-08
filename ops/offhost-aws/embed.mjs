#!/usr/bin/env node
// Writes ops/offhost-aws/index.js into template.yaml as the Lambda's inline code (the lines under `ZipFile: |`), with
// the comment lines, the blank lines and the indentation removed so it fits the 4096 characters CloudFormation takes.
//   node ops/offhost-aws/embed.mjs           rewrite the template
//   node ops/offhost-aws/embed.mjs --check   change nothing; exit 1 when the template is not what this would write
import { readFileSync, writeFileSync } from 'node:fs'

const LIMIT = 4096
const source = readFileSync(new URL('index.js', import.meta.url), 'utf8')
const lines = source.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//'))
const size = lines.join('\n').length + 1
if (size > LIMIT) { console.error(`offhost-aws embed: the code is ${size} characters without comments; CloudFormation takes ${LIMIT} inline`); process.exit(1) }
const file = new URL('template.yaml', import.meta.url), template = readFileSync(file, 'utf8')
const block = /^( +)ZipFile: \|\n(?:\1 {2}.*\n|\n)*/m, m = block.exec(template)
if (!m) { console.error('offhost-aws embed: no `ZipFile: |` in template.yaml'); process.exit(1) }
const next = template.replace(block, () => `${m[1]}ZipFile: |\n${lines.map(l => `${m[1]}  ${l}\n`).join('')}`)
if (process.argv.includes('--check')) {
  if (next !== template) { console.error('offhost-aws embed: template.yaml does not carry the current index.js: run `node ops/offhost-aws/embed.mjs`'); process.exit(1) }
  console.log(`offhost-aws embed: the template carries index.js (${size} of ${LIMIT} characters)`)
} else {
  writeFileSync(file, next)
  console.log(`offhost-aws embed: wrote ${size} of ${LIMIT} characters into template.yaml`)
}
