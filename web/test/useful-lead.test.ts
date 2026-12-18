import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import vm from 'node:vm'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const compiled = ts.transpileModule(readFileSync(new URL('../app/app/leads/useful-lead.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText

test('#2254 the card saves one explicit decision, offers undo and keeps the mark after a failed request', async () => {
  let feedbackId: string | null = null
  let state = 'idle'
  const calls: unknown[] = []
  const responses = [Response.json({ feedback: { id: 'saved' } }), new Response(null, { status: 500 }), Response.json({ reset: true })]
  type Button = ReactElement<{ onClick: () => Promise<void> }>
  const exports = {} as { default: (props: object) => ReactElement<{ children: [Button] }> }
  vm.runInNewContext(compiled, {
    exports,
    require: (id: string) => id === 'react' ? {
      useState: () => [state, (value: string) => { state = value }],
      useRef: (current: boolean) => ({ current }),
    } : require(id),
    fetch: async (url: string, opts: { method: string; body: string }) => {
      calls.push([url, opts.method, JSON.parse(opts.body)])
      return responses.shift()
    },
  })
  const draw = () => exports.default({ leadId: 'item', company: 'Bay', feedbackId, onChange: (id: string | null) => { feedbackId = id } })
  const html = () => renderToStaticMarkup(draw())
  const click = () => draw().props.children[0].props.onClick
  assert.match(html(), /aria-label="Mark useful for Bay"/)
  const save = click()
  const first = save()
  assert.match(html(), /disabled=/)
  await Promise.all([first, save()])
  assert.deepEqual(calls, [['/api/leads/item/feedback', 'POST', { useful: true, verdict: 'accept' }]])
  assert.match(html(), /aria-label="Undo useful mark for Bay"/)
  await click()()
  assert.match(html(), /role="alert"/)
  assert.equal(feedbackId, 'saved')
  await click()()
  assert.deepEqual(calls[2], ['/api/leads/item/feedback', 'DELETE', { useful: true, id: 'saved' }])
  assert.equal(feedbackId, null)
  assert.doesNotMatch(html(), /role="alert"/)
})
