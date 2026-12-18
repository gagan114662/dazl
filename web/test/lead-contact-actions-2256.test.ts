import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire, register } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { Children, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { domainReviewFor, REVIEW_PREFIX } from '../lib/outreach/domain-review-view.ts'
import { publishedEmail } from '../lib/outreach/published-email.ts'
import { isDiscoverLead } from '../lib/discover/card.ts'
import { approveState } from '../lib/scan/lead-card.ts'
import { findContactOffered } from '../lib/scan/find-contact-eligible.ts'

register('./helpers/tsx-loader.mjs', import.meta.url)
const { FieldSource } = await import('../app/app/leads/field-provenance.tsx')
const client = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')
const component = client.slice(client.indexOf('function LeadContactActions('), client.indexOf('function ReviewCompanyWebsite('))
const compiled = ts.transpileModule(component, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } })
const draw = runInNewContext(compiled.outputText + '\nLeadContactActions', {
  exports: {}, require: createRequire(import.meta.url), FieldSource, domainReviewFor, publishedEmail, isDiscoverLead, approveState, findContactOffered,
}) as (props: object) => ReactNode
const site = { connector: 'sitecrawl', kind: 'domain', value: 'pine.example|name_probe', source_url: 'https://pine.example/', label: 'domain-basis-v1:name_probe' }
const mail = { ...site, kind: 'email', value: 'hello@pine.example', source_url: 'https://pine.example/team' }
const lead = { id: 'abc', source_kind: 'query', company: 'Pine', contact: mail.value, confidence: 81, evidence_excerpt: 'Pine expanded', enrichments: [site, mail] }

function render(over = {}, visibleRecipient: string | null = mail.value, companyFirst = false) {
  const calls: unknown[][] = []
  const track = (action: string) => (...args: unknown[]) => calls.push([action, ...args])
  const action = draw({ lead: { ...lead, ...over }, visibleRecipient, companyFirst,
    domainReview: track('website'), confirmReview: track('source'), withdrawConfirm: track('withdraw'), findContact: track('find') })
  const buttons = new Map<string, () => void>()
  const visit = (nodes: ReactNode) => Children.forEach(nodes, node => {
    if (!isValidElement<{ children: ReactNode; onClick: () => void }>(node)) return
    if (node.type === 'button') buttons.set(String(node.props.children), node.props.onClick)
    else visit(node.props.children)
  })
  const html = renderToStaticMarkup(action)
  visit(action)
  assert.deepEqual(calls, [], 'opening the panel performs no actions')
  return { html, buttons, calls }
}

test('#2256 the open panel shows cited website review and submits exactly the displayed binding', () => {
  const card = client.slice(client.indexOf('data-testid="lead-card"'), client.indexOf('<summary className="text-xs text-[#555] cursor-pointer'))
  assert.match(card, /<LeadContactActions lead=\{l\}/)
  const check = domainReviewFor(lead, lead.enrichments)
  const panel = render()
  assert.match(panel.html, /pine\.example\/team/)
  assert.deepEqual([...panel.buttons.keys()], ['Confirm company website'])
  panel.buttons.get('Confirm company website')!()
  assert.deepEqual(panel.calls, [['website', lead.id, 'confirm', check.binding]])
  const confirmed = render({ enrichments: [...lead.enrichments, { connector: 'user', kind: 'domain_review', value: check.domain, label: REVIEW_PREFIX + check.binding }] })
  assert.deepEqual([...confirmed.buttons.keys()], ['Withdraw website confirmation'])
  confirmed.buttons.get('Withdraw website confirmation')!()
  assert.deepEqual(confirmed.calls, [['website', lead.id, 'withdraw']])
})

test('#2256 multiple covered addresses have citations, hidden or unsafe recipients cannot unlock confirmation', () => {
  const second = { ...mail, value: 'office@pine.example', source_url: 'https://pine.example/contact' }
  const panel = render({ enrichments: [site, mail, second] })
  assert.match(panel.html, /hello@pine\.example/)
  assert.match(panel.html, /office@pine\.example/)
  assert.match(panel.html, /pine\.example\/contact/)
  assert.equal(panel.buttons.has('Confirm all listed websites and addresses'), true)
  assert.equal(render({}, null).html, '')
  assert.equal(render({ enrichments: [site, { ...mail, source_url: 'javascript:bad()' }] }).html, '')
  assert.equal(render({ enrichments: [{ ...site, source_url: 'javascript:bad()' }, mail] }).html.includes('javascript:'), false)
  for (const over of [{ quarantined_at: 1 }, { gate_held: true }, { window_held: true }, { review_reason: 'wrong' }, { source_kind: 'discover' }]) {
    assert.equal(render(over).html, '')
  }
})

test('#2256 contact search is explicit and works with a named buyer, while source review remains a separate decision', () => {
  const confirmed = { human_confirmed_at: 10, contact: null, enrichments: [{ ...mail, kind: 'person', value: 'Dana Kay, Founder' }] }
  const panel = render(confirmed, null)
  panel.buttons.get('Find contact')!()
  assert.deepEqual(panel.calls, [['find', lead.id]])
  panel.buttons.get('Withdraw source confirmation')!()
  assert.deepEqual(panel.calls[1], ['withdraw', lead.id])
  for (const over of [{ human_confirmed_at: null }, { source_kind: 'discover' }, { human_confirmed_from: 'author_post' }, { quarantined_at: 1 }, { gate_held: true }]) {
    assert.equal(render({ ...confirmed, ...over }, null).buttons.has('Find contact'), false)
  }
  const timing = { currentness_held: true, enrichments: [] }
  assert.match(render(timing).html, /I reviewed the source/)
  assert.equal(render(timing, null).html, '')
  assert.equal(render(timing, mail.value, true).html, '')
  assert.equal(render({ ...timing, gate_held: true }).html, '')
})
