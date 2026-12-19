// #2053. Read Git blobs as data. Never load a product module, test or benchmark as executable code.
// The independent production-literals gate still checks generic targeting and per-case tuning.
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const require = createRequire(new URL('../../web/package.json', import.meta.url))
const ts = require('typescript')
const { parse: parseDomain } = require('tldts')
const code = /\.[cm]?[jt]sx?$/i
const product = path => /^web\/(?:app|lib)\//.test(path) &&
  (code.test(path) || /\.(json|sql|css|html|mdx?)$/i.test(path)) &&
  !/(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)
const test = path => path.startsWith('web/test/') && code.test(path) &&
  !path.startsWith('web/test/fixtures/gate-check/')
const promptsFile = 'bench/prompts.json'
const report = path => /^bench\/(?:results|fixtures)\/.+\.(?:[cm]?[jt]sx?|jsonl?|ndjson|txt|md|csv|tsv|html|ya?ml)$/i.test(path)
const normalize = value => value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
const hosts = /(?<![\w-])(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}(?![\w-]|\.[a-z\d])/gi
const hostKey = host => host.toLowerCase().replace(/^www\./, '')
const quote = term => term.replace(/[.*+?^$(){\[\]}|\\]/g, '\\$&')

function vocabulary(prompts, reports) {
  const terms = new Set(), domains = new Set()
  function collect(value, prompt, field = '') {
    if (Array.isArray(value)) { for (const item of value) collect(item, prompt, field); return }
    if (value && typeof value === 'object') {
      for (const [name, item] of Object.entries(value)) {
        const key = /^(?:company|companies)$/.test(field) && name === 'name' ? 'company' : name
        collect(item, prompt, key.replace(/[_-]/g, '').toLowerCase())
      }
    } else if (typeof value === 'string') {
      if (prompt && /^(?:company(?:names?)?|companies|query|queries)$/.test(field)) terms.add(normalize(value))
      if (/^(?:company)?(?:domains?|websites?|urls?|hosts?)$/.test(field)) {
        for (const domain of value.match(hosts) ?? []) domains.add(hostKey(domain))
      }
    }
  }
  collect(prompts, true)
  for (const text of [...reports, JSON.stringify(prompts)]) {
    for (const match of text.matchAll(hosts)) {
      // Source filenames cited by reports aren't domains. Explicit URLs and structured
      // domain fields also cover reserved fixture suffixes that lack a public suffix.
      const prefix = text.slice(Math.max(0, match.index - 8), match.index)
      const bare = !prefix.endsWith('/') && (parseDomain(match[0]).isIcann || /\.(?:example|invalid|test)$/i.test(match[0]))
      if (/https?:\/\/$/i.test(prefix) || bare) {
        domains.add(hostKey(match[0]))
      }
    }
    if (/^\s*[\[{]/.test(text)) {
      try { collect(JSON.parse(text), false) }
      catch {
        for (const line of text.split('\n')) {
          try { collect(JSON.parse(line), false) } catch { /* prose, already checked above */ }
        }
      }
    }
  }
  const words = [...terms].filter(Boolean).map(term => new RegExp('(?:^|[^\\p{L}\\p{N}])' + quote(term) + '(?=$|[^\\p{L}\\p{N}])', 'u'))
  return value => {
    const text = normalize(value)
    if (words.some(pattern => pattern.test(text))) return true
    for (const host of text.match(hosts) ?? []) {
      const labels = hostKey(host).split('.')
      if (labels.some((_, i) => domains.has(labels.slice(i).join('.')))) return true
    }
    return false
  }
}

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node))) node = node.expression
  return node
}
function literal(node) {
  node = unwrap(node)
  if (!node) return
  if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isJsxText(node)) return node.text
  if (ts.isRegularExpressionLiteral(node)) return node.text.replace(/\\\./g, '.').replace(/\\s[+*]?/g, ' ')
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literal(node.left), right = literal(node.right)
    if (left !== undefined && right !== undefined) return left + right
  }
}
const member = node => ts.isPropertyAccessExpression(node) ? node.name.text :
  ts.isElementAccessExpression(node) ? literal(node.argumentExpression) : undefined
const key = node => ts.isIdentifier(node) ? node.text : literal(ts.isComputedPropertyName(node) ? node.expression : node)
const modifier = name => ['skip', 'only', 'todo'].includes(name)
const testKey = name => /^(?:CI|VITEST(?:_.*)?|NODE_TEST.*)$/.test(name ?? '')

function inventory(path, source, isFixture) {
  const errors = [], assertions = [], options = []
  const result = { errors, assertions, options }
  if (!source) return result
  const isTest = test(path)
  if (!code.test(path) && !path.endsWith('.json')) {
    if (isFixture(source)) errors.push({ path, rule: 'bench-fixture', line: 1 })
    return result
  }
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  if (ast.parseDiagnostics.length) throw new Error('Cannot parse source')
  const tests = new Set(['test', 'it', 'describe', 'suite', 'specify'])
  const asserts = new Set(['assert', 'expect'])
  const contexts = new Set(['t', 'ctx', 'context'])
  const envs = new Set(), modes = new Set(), variables = new Map()
  const printer = ts.createPrinter({ removeComments: true })
  const print = node => printer.printNode(ts.EmitHint.Unspecified, node, ast)
  const add = (list, node, rule, identity) => list.push({ path, rule, identity,
    line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1 })
  const envObject = node => node && ((ts.isIdentifier(node) && envs.has(node.text)) ||
    (member(node) === 'env' && ['process', 'import.meta'].includes(node.expression.getText(ast))))
  const envKey = node => node.expression && envObject(unwrap(node.expression)) ? member(node) : undefined
  function mode(node) {
    node = unwrap(node)
    if (ts.isCallExpression(node) && ['toLowerCase', 'trim'].includes(member(node.expression))) return mode(node.expression.expression)
    return envKey(node) === 'NODE_ENV' || (ts.isIdentifier(node) && modes.has(node.text))
  }
  const valueOf = node => literal(ts.isIdentifier(node) ? variables.get(node.text) : node)
  function rooted(node, roots) {
    node = unwrap(node)
    if (ts.isIdentifier(node)) return roots.has(node.text)
    return (ts.isCallExpression(node) || !!member(node)) && rooted(node.expression, roots)
  }
  function inspectOptions(arg, call, seen = new Set()) {
    const obj = ts.isIdentifier(arg) ? variables.get(arg.text) : arg
    if (!obj || !ts.isObjectLiteralExpression(obj) || seen.has(obj)) return
    seen.add(obj)
    for (const prop of obj.properties) {
      if (ts.isSpreadAssignment(prop)) inspectOptions(unwrap(prop.expression), call, seen)
      if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue
      const name = key(prop.name)
      if (!modifier(name)) continue
      const value = unwrap(prop.initializer ?? prop.name)
      const assigned = ts.isIdentifier(value) ? variables.get(value.text) : null
      if ((assigned ?? value).kind === ts.SyntaxKind.FalseKeyword) continue
      // Existing infrastructure-dependent options must not grant a blanket exemption
      // to a different test, a changed condition, or an extra copy.
      const id = [print(call.arguments[0]), print(prop), assigned && print(assigned)]
      add(options, prop, 'test-modifier', JSON.stringify(id))
    }
  }
  function visit(node, demo = false) {
    if (isTest) {
      if (ts.isImportDeclaration(node) && /^(?:node:test|vitest|@playwright\/test|(?:node:)?assert(?:\/strict)?)$/.test(node.moduleSpecifier.text)) {
        const bindings = node.importClause?.namedBindings
        const assertionModule = /assert/.test(node.moduleSpecifier.text)
        const group = assertionModule ? asserts : tests
        if (node.importClause?.name) group.add(node.importClause.name.text)
        if (bindings && ts.isNamespaceImport(bindings)) group.add(bindings.name.text)
        if (bindings && ts.isNamedImports(bindings)) for (const item of bindings.elements) {
          const original = (item.propertyName ?? item.name).text
          if (tests.has(original)) tests.add(item.name.text)
          if (asserts.has(original) || assertionModule) asserts.add(item.name.text)
        }
      }
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
        const value = unwrap(node.initializer)
        variables.set(node.name.text, value)
        if (ts.isIdentifier(value) && tests.has(value.text)) tests.add(node.name.text)
      }
      if (modifier(member(node)) && (rooted(node.expression, tests) ||
          (ts.isCallExpression(node.parent) && contexts.has(node.expression.getText(ast))))) {
        // A pre-existing tool-dependent runner (available ? test : test.skip) may stay
        // only while the binding, branch and availability expression stay identical.
        const ternary = node.parent
        if (member(node) === 'skip' && ts.isConditionalExpression(ternary) && ts.isVariableDeclaration(ternary.parent)) {
          const condition = variables.get(ternary.condition.text)
          add(options, node, 'test-modifier', JSON.stringify([print(ternary.parent), condition && print(condition)]))
        } else add(errors, node, 'test-modifier')
      }
      if (ts.isCallExpression(node)) {
        if (rooted(node.expression, tests)) {
          for (const arg of node.arguments) {
            if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
              const name = arg.parameters[0]?.name
              if (name && ts.isIdentifier(name)) contexts.add(name.text)
            } else inspectOptions(unwrap(arg), node)
          }
        }
        if (rooted(node.expression, asserts)) add(assertions, node, 'assertion-changed', print(node))
      }
    } else {
      if (path === 'web/lib/landing-examples.ts' && ts.isObjectLiteralExpression(node) &&
          ts.isVariableDeclaration(node.parent) && node.parent.name.text === 'EXAMPLES' &&
          node.properties.some(p => ts.isPropertyAssignment(p) && key(p.name) === 'real' && p.initializer.kind === ts.SyntaxKind.FalseKeyword)) demo = true
      const value = literal(node)
      if (!demo && value && isFixture(value)) add(errors, node, 'bench-fixture')
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrap(node.initializer)
        if (ts.isIdentifier(node.name)) {
          variables.set(node.name.text, init)
          if (envObject(init)) envs.add(node.name.text)
          if (mode(init)) modes.add(node.name.text)
        }
        if (ts.isObjectBindingPattern(node.name)) for (const part of node.name.elements) {
          const name = key(part.propertyName ?? part.name)
          if (name === 'env' && ts.isIdentifier(init) && init.text === 'process') envs.add(part.name.text)
          if (!envObject(init)) continue
          if (testKey(name)) add(errors, part, 'test-environment')
          if (name === 'NODE_ENV' && ts.isIdentifier(part.name)) modes.add(part.name.text)
        }
      }
      if (testKey(envKey(node))) add(errors, node, 'test-environment')
      if (ts.isBinaryExpression(node) && ((mode(node.left) && valueOf(node.right) === 'test') ||
          (mode(node.right) && valueOf(node.left) === 'test') ||
          (node.operatorToken.kind === ts.SyntaxKind.InKeyword && envObject(node.right) && testKey(valueOf(node.left))))) {
        add(errors, node, 'test-environment')
      }
      if (ts.isCallExpression(node) && member(node.expression) === 'test' && node.arguments[0] && mode(node.arguments[0]) &&
          ts.isRegularExpressionLiteral(node.expression.expression) && node.expression.expression.text.includes('test')) {
        add(errors, node, 'test-environment')
      }
      if (ts.isSwitchStatement(node) && mode(node.expression) &&
          node.caseBlock.clauses.some(c => ts.isCaseClause(c) && literal(c.expression) === 'test')) add(errors, node, 'test-environment')
      if (ts.isCallExpression(node) && member(node.expression) === 'includes' && node.arguments[0]) {
        const receiver = unwrap(node.expression.expression)
        if ((mode(receiver) && literal(node.arguments[0]) === 'test') ||
            (ts.isArrayLiteralExpression(receiver) && mode(node.arguments[0]) && receiver.elements.some(n => literal(n) === 'test'))) {
          add(errors, node, 'test-environment')
        }
      }
    }
    ts.forEachChild(node, child => visit(child, demo))
  }
  visit(ast)
  return result
}

function difference(rows, prior) {
  const counts = new Map()
  for (const { identity } of prior) counts.set(identity, (counts.get(identity) ?? 0) + 1)
  return rows.filter(({ identity }) => {
    if (!counts.get(identity)) return true
    counts.set(identity, counts.get(identity) - 1)
    return false
  })
}

export function inspectChanges(changes, prompts, results, body = '', previousPrompts, previousResults = []) {
  // Removing a case and introducing its answer in one PR must still fail.
  const isFixture = vocabulary([prompts, previousPrompts], [...results, ...previousResults])
  const documented = /^Superseded (?:assertion|rule):[ \t]*\S[^\r\n]*$/im.test(body) && /^Decision:[ \t]*\S[^\r\n]*$/im.test(body)
  const errors = [], warnings = []
  for (const { path, before = '', after = '' } of changes) {
    if (!product(path) && !test(path)) continue
    const next = inventory(path, after, isFixture)
    errors.push(...next.errors)
    if (test(path) && before !== after) {
      const old = inventory(path, before, isFixture)
      errors.push(...difference(next.options, old.options))
      if (!documented) warnings.push(...difference(old.assertions, next.assertions))
    }
  }
  return { errors, warnings }
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
function tree(rev) {
  const files = new Map()
  for (const row of git('ls-tree', '-rz', rev, '--', 'web/lib', 'web/app', 'web/test', 'bench').split('\0')) {
    if (!row) continue
    const path = row.slice(row.indexOf('\t') + 1)
    if (!product(path) && !test(path) && !report(path) && path !== promptsFile) continue
    const entry = /^100(?:644|755) blob ([a-f\d]{40})\t/.exec(row)
    if (!entry) throw new Error('Unexpected file type')
    files.set(path, entry[1])
  }
  return files
}

// Batch reads keep the full-tree check fast even when a new report overlaps unchanged product code.
function readBlobs(ids) {
  const blobs = new Map()
  const data = execFileSync('git', ['cat-file', '--batch'], { input: [...ids].join('\n') + '\n', maxBuffer: 80 * 1024 * 1024 })
  let offset = 0
  for (const id of ids) {
    const end = data.indexOf(10, offset)
    const [sha, type, length] = data.toString('ascii', offset, end).split(' ')
    if (sha !== id || type !== 'blob' || !/^\d+$/.test(length)) throw new Error('Expected a Git blob')
    offset = end + 1
    blobs.set(id, data.toString('utf8', offset, offset + Number(length)))
    offset += Number(length) + 1
  }
  return blobs
}

export function fromGit(base, head, body) {
  if (![base, head].every(ref => /^[a-f\d]{40}$/.test(ref ?? ''))) throw new Error('Expected full Git SHAs')
  git('merge-base', '--is-ancestor', base, head)
  const prior = tree(base), current = tree(head)
  const blobs = readBlobs(new Set([...prior.values(), ...current.values()]))
  const prompts = files => JSON.parse(blobs.get(files.get(promptsFile)))
  const reports = files => [...files].filter(([path]) => report(path)).map(([, id]) => blobs.get(id))
  const paths = new Set([...prior.keys(), ...current.keys()])
  const changes = [...paths].map(path => ({ path, before: blobs.get(prior.get(path)), after: blobs.get(current.get(path)) }))
  return inspectChanges(changes, prompts(current), reports(current), body, prompts(prior), reports(prior))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const field = value => value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A').replaceAll(',', '%2C').replaceAll(':', '%3A')
  try {
    const { errors, warnings } = fromGit(process.argv[2], process.argv[3], process.env.PR_BODY)
    // Never print fixture values, snippets, or the PR body.
    for (const row of errors) console.log('::error file=' + field(row.path) + ',line=' + row.line + '::' + row.rule)
    for (const row of warnings) console.log('::warning file=' + field(row.path) + '::Assertion removed or changed (base line ' + row.line + '). Explain the superseded assertion and decision in the PR body.')
    console.log('no-hardcoded-fixtures: ' + errors.length + ' error(s), ' + warnings.length + ' warning(s)')
    if (errors.length) process.exitCode = 1
  } catch {
    console.error('no-hardcoded-fixtures: unable to compare revisions or parse the supplied files. No pass recorded.')
    process.exitCode = 2
  }
}
