import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as jsx from 'react/jsx-runtime'
import ts from 'typescript'
import * as company from '../lib/scan/displayed-company-phones.ts'
import { extractContacts } from '../lib/connectors/sitecrawl.ts'

const host = 'company.example'
const url = 'https://' + host + '/contact'
const number = '+1 555 555 0123'
const anchor = '<a href="tel:' + number + '">Call</a>'
const lines = (body: string, page = url) => extractContacts(body, page, host)
  .filter(x => x.kind === 'phone' && x.label === 'Company main line')

test('#1640 a business contact link is distinct from a mobile, a personal number and a recruitment desk', () => {
  assert.deepEqual(lines(anchor).map(x => x.value), [number])
  assert.deepEqual(lines('<p>Office phone: ' + number + '</p>').map(x => x.value), [number])
  for (const text of ['Mobile', 'Personal', 'Cell', 'Direct', 'Recruiting', 'Fax', 'Press', 'Careers', 'Text us']) {
    assert.deepEqual(lines('<b>' + text + '</b> ' + anchor), [], text)
    assert.deepEqual(lines(anchor + ' (' + text + ')'), [], text)
    assert.deepEqual(lines(text + ' phone: ' + number), [], text)
    assert.deepEqual(lines(anchor.replace('href=', 'aria-label="' + text + '" href=')), [], text)
  }
  assert.deepEqual(lines(anchor, 'https://' + host + '/team/alex'), [])
  assert.deepEqual(lines(anchor, 'https://unrelated.example/contact'), [])
  assert.deepEqual(lines('<p>Mobile: +1 555 555 0145</p><p>Reception ' + anchor + '</p>').map(x => x.value), [number])
})

test('#1640 the visible number has the confirmed company, public source, retrieval date and reminder with no dial action', () => {
  const source = readFileSync(new URL('../app/app/leads/company-phones.tsx', import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: 'company-phones.tsx',
  })
  const exports = {} as Record<string, ComponentType<Record<string, unknown>>>
  runInNewContext(outputText, { exports, require: (key: string) => key === 'react/jsx-runtime' ? jsx : company })
  const identity = { connector: 'sitecrawl', kind: 'domain_check', value: host + '|identity_checked' }
  const phone = { connector: 'sitecrawl', kind: 'company_phone', value: number, source_url: url,
    label: 'Company main line', retrieved_at: Date.UTC(2026, 6, 2, 23, 59) / 1000 }
  const render = (change = {}, extra = {}) => renderToStaticMarkup(createElement(exports.CompanyPhones, {
    lead: { company_domain: host, enrichments: [identity, { ...phone, ...change }], ...extra },
  }))
  const html = render()
  assert.ok(html.includes(number) && html.includes('href="' + url + '"'))
  assert.match(html, /Company main line.*Seen .*2026-07-02.*consent.*do-not-call/)
  assert.doesNotMatch(html, /href="(?:tel|sms):/)
  for (const change of [{ source_url: '' }, { source_url: 'https://unrelated.example/contact' }, { retrieved_at: 0 },
    { label: 'Company phone' }, { connector: 'other' }]) assert.equal(render(change), '')
  assert.equal(render({}, { quarantined_at: 1 }), '')
  assert.equal(render({}, { enrichments: [phone] }), '')
})
