// #2550: what a company's own website publishes, on the company list: each email and phone beside the page that shows it.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as jsx from 'react/jsx-runtime'
import ts from 'typescript'

test('each website email and phone is shown beside its own page, with the day it was read, as not checked', () => {
  const source = readFileSync(new URL('../app/app/leads/company-list.tsx', import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: 'company-list.tsx' })
  const exports = {} as Record<string, React.ComponentType<Record<string, unknown>>>
  runInNewContext(outputText, { exports, URL, require: (key: string) => key === 'react/jsx-runtime' ? jsx : React })
  const html = renderToStaticMarkup(React.createElement(exports.OnItsWebsite, { site: { read: '2026-12-23',
    emails: [{ address: 'desk@clinic.example', page: 'https://clinic.example/contact' }],
    phones: [{ number: '+1 555 010 0200', page: 'https://clinic.example/about' }] } }))
  const text = html.replace(/<[^>]+>/g, '')
  assert.match(text, /desk@clinic\.example \(clinic\.example\/contact\).*\+1 555 010 0200 \(clinic\.example\/about\)/)
  assert.match(text, /not checked/)
  assert.match(text, /read 23 Dec 2026/)
})
