const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const root = path.resolve(__dirname, '../..')
for (const ext of ['.ts', '.tsx']) require.extensions[ext] = (mod, filename) => {
  const source = fs.readFileSync(filename, 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, target: ts.ScriptTarget.ES2022 } })
  mod._compile(outputText, filename)
}
const resolve = Module._resolveFilename
Module._resolveFilename = function (id, parent, ...rest) {
  return resolve.call(this, id.startsWith('@/') ? path.join(root, id.slice(2)) : id, parent, ...rest)
}
const Table = require(path.join(root, 'app/app/leads/leads-table.tsx')).default
const lead = {
  id: 'a'.repeat(24), name: '', company: 'Example Practice', contact: null, company_domain: 'example.test',
  signal: 'To connect with the Human Resources Manager about potential opportunities with Example Practice, please email Jordan.Lee@example.test. Buyer: alex.morgan@example.test.',
  source_url: 'https://example.test/careers', evidence_excerpt: 'alex.morgan@example.test', score: 70,
  event_date: null, date_status: null, confidence: 80, review_reason: null, fit: 4, intent: 3, action: 3, why: null, source_kind: 'discover',
  enrichments: [
    { connector: 'discover', kind: 'person', value: 'Alex Morgan, Partner', label: 'named on a public page', source_url: 'https://example.test/team', source_date: '2026-10-20', confidence: null },
    { connector: 'discover', kind: 'email', value: 'alex.morgan@example.test', label: 'email verified on source page', source_url: 'https://example.test/team', source_date: '2026-10-20', confidence: null },
  ], events: [],
}
process.stdout.write(renderToStaticMarkup(React.createElement(Table, { leads: [lead], tab: 'review', icpWho: '', drafted: new Set(), approved: {} })))
