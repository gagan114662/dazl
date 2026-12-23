#!/usr/bin/env node
// Writes index.js and alert.js into template.yaml as the inline code of the two Lambda functions: the lines under
// `ZipFile: |` that follow the comment `# code: <file>`. CloudFormation takes 4096 characters of inline code, so the
// copy is made smaller: comment lines, blank lines and indentation go, and so do the spaces that JavaScript does not
// need (those next to punctuation, outside strings, template literals and regular expressions) and the line breaks
// next to braces. Nothing is renamed and statements stay on their own lines, so the copy can still be read. web/test/offhost-aws-probe-32.test.ts runs the COPY, not the
// file, so a mistake in the squeezing would fail the tests.
//   node ops/offhost-aws/embed.mjs           rewrite the template
//   node ops/offhost-aws/embed.mjs --check   change nothing; exit 1 when the template is not what this would write
// For the squeezing to be right the two files keep to: comments on their own lines only; strings in single quotes
// or backticks; no `a + +b`, `a - -b` or `a++ + b`; no line that ends in `{` or begins with `}` or `.` inside a
// string that runs over lines (there are no such strings).
import { readFileSync, writeFileSync } from 'node:fs'

const LIMIT = 4096
const fail = why => { console.error(`offhost-aws embed: ${why}`); process.exit(1) }

// One line of code without its unneeded spaces. Strings, template literals (with what they nest) and regular
// expressions are copied as they are; a `/` begins a regular expression when what stands before it cannot end a value.
function squeeze(line, name) {
  let out = '', i = 0
  const word = c => c !== undefined && /[\w$]/.test(c)
  // the literal that begins with the quote at i, moving i past it; what stands in a template's ${ } is code, so squeezed
  const literal = () => {
    const q = line[i]
    let text = q
    for (i++; i < line.length && line[i] !== q;) {
      if (line[i] === '\\') { text += line.slice(i, i + 2); i += 2; continue }
      if (q === '`' && line[i] === '$' && line[i + 1] === '{') {
        const from = i += 2
        for (let depth = 1; i < line.length; i++) {
          if (line[i] === '`' || line[i] === "'") { literal(); i-- } else if (line[i] === '{') depth++; else if (line[i] === '}' && --depth === 0) break
        }
        text += '${' + squeeze(line.slice(from, i), name) + '}'
        i++
        continue
      }
      text += line[i++]
    }
    if (i >= line.length) fail(`${name}: a string does not end on its line: ${line}`)
    i++
    return text + q
  }
  while (i < line.length) {
    const c = line[i]
    if (c === "'" || c === '`') { out += literal(); continue }
    if (c === '"') fail(`${name}: a double-quoted string (use single quotes): ${line}`)
    if (c === '/' && (out === '' || /[(,=:[!&|?{};>]$/.test(out) || /\breturn$/.test(out))) {
      let j = i + 1, cls = false
      for (; j < line.length && (cls || line[j] !== '/'); j++) { if (line[j] === '\\') j++; else if (line[j] === '[') cls = true; else if (line[j] === ']') cls = false }
      if (j >= line.length) fail(`${name}: a regular expression does not end on its line: ${line}`)
      j++
      while (word(line[j])) j++
      out += line.slice(i, j); i = j; continue
    }
    if (c === ' ') {
      let j = i
      while (line[j] === ' ') j++
      if (word(out.at(-1)) && word(line[j])) out += ' '
      i = j; continue
    }
    out += c; i++
  }
  return out
}

const file = new URL('template.yaml', import.meta.url), template = readFileSync(file, 'utf8')
const sizes = []
const next = template.replace(/^( +)# code: (\S+)\n\1ZipFile: \|\n(?:\1 {2}.*\n|\n)*/gm, (_all, pad, name) => {
  if (!/^[a-z]+\.js$/.test(name)) fail(`unexpected file name ${name}`)
  let source = readFileSync(new URL(name, import.meta.url), 'utf8')
  if (name === 'index.js') {
    // CloudFormation's generated index.js has no repository files beside it. Embed only the synchronous verdict, not the CLI.
    const imported = "const { isMap, isReady } = require('../health-smoke.mjs')"
    const judge = readFileSync(new URL('../health-smoke.mjs', import.meta.url), 'utf8')
    const object = judge.match(/^export (const isMap = [^\n]+)$/m)
    const ready = judge.match(/^export const isReady = \(code, b\) => ([^\n]+)$/m)
    const call = 'isReady(code, b)'
    if (!object || !ready || !source.split('\n').includes(imported) || !source.includes(call)) fail('cannot inline the shared readiness predicate')
    source = source.replace(imported, () => object[1]).replace(call, () => `(${ready[1]})`)
  }
  const squeezed = source.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//')).map(l => squeeze(l, name))
  // a line break after an opening brace, or before a closing brace or a `.method(` that continues a chain, is not needed
  const lines = squeezed.join('\n').replace(/\{\n/g, '{').replace(/\n(?=[}.])/g, '').split('\n')
  const size = lines.join('\n').length + 1
  if (size > LIMIT) fail(`${name} is ${size} characters when squeezed; CloudFormation takes ${LIMIT} inline`)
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
