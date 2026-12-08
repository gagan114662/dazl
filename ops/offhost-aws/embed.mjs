#!/usr/bin/env node
// Writes index.js and alert.js into template.yaml as the inline code of the two Lambda functions: the lines under
// `ZipFile: |` that follow the comment `# code: <file>`. Comment lines, blank lines and indentation are removed so
// each fits the 4096 characters CloudFormation takes inline.
//   node ops/offhost-aws/embed.mjs           rewrite the template
//   node ops/offhost-aws/embed.mjs --check   change nothing; exit 1 when the template is not what this would write
import { readFileSync, writeFileSync } from 'node:fs'

const LIMIT = 4096
const fail = why => { console.error(`offhost-aws embed: ${why}`); process.exit(1) }
const file = new URL('template.yaml', import.meta.url), template = readFileSync(file, 'utf8')
const sizes = []
const next = template.replace(/^( +)# code: (\S+)\n\1ZipFile: \|\n(?:\1 {2}.*\n|\n)*/gm, (_all, pad, name) => {
  if (!/^[a-z]+\.js$/.test(name)) fail(`unexpected file name ${name}`)
  const lines = readFileSync(new URL(name, import.meta.url), 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//'))
  const size = lines.join('\n').length + 1
  if (size > LIMIT) fail(`${name} is ${size} characters without comments; CloudFormation takes ${LIMIT} inline`)
  sizes.push(`${name} ${size}`)
  return `${pad}# code: ${name}\n${pad}ZipFile: |\n${lines.map(l => `${pad}  ${l}\n`).join('')}`
})
if (sizes.length !== 2) fail(`expected two \`# code: <file>\` blocks in template.yaml, found ${sizes.length}`)
if (process.argv.includes('--check')) {
  if (next !== template) fail('template.yaml does not carry the current index.js and alert.js: run `node ops/offhost-aws/embed.mjs`')
  console.log(`offhost-aws embed: the template carries the current code (${sizes.join(', ')} of ${LIMIT} characters)`)
} else {
  writeFileSync(file, next)
  console.log(`offhost-aws embed: wrote ${sizes.join(', ')} of ${LIMIT} characters into template.yaml`)
}
