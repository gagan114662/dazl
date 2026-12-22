import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import * as plans from '../lib/plans.ts'
import { proOfferLines, type ProSearchOffer } from '../lib/billing/pro-offer-copy.ts'
import * as trialCopy from '../lib/trial-copy.ts'
import { usageLine } from '../lib/plan-usage-copy.ts'
import * as planInterestCopy from '../lib/plan-interest-copy.ts'

const require = createRequire(import.meta.url)
const source = readFileSync(new URL('../app/app/settings/plan-panel.tsx', import.meta.url), 'utf8')
const panel = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText

const qa: trialCopy.TrialBlock = { funded: true, remaining: 3, cap: 3, used: 29, exempt: true }

function renderPlan(trial: trialCopy.TrialBlock | null, billingAvailable = false, plan = 'free', status: string | null = null, canManageBilling = true, hasKey = !trial, searchOffer: ProSearchOffer = { includedSearches: 0, ready: true }) {
  const exports = {} as { default: (props: object) => React.ReactElement }
  const usage = { plan, has_key: hasKey, scans_used: 0, scan_limit: plan === 'pro' ? null : 50, billing_status: status, can_manage_billing: canManageBilling, trial }
  vm.runInNewContext(panel, {
    exports,
    require(id: string) {
      if (id === 'react') return { useState: (value: unknown) => [value === null ? usage : value], useEffect: () => {} }
      if (id === '@/lib/plans') return plans
      if (id === '@/lib/billing/pro-offer-copy') return { proOfferLines }
      if (id === '@/lib/trial-copy') return trialCopy
      if (id === '@/lib/plan-usage-copy') return { usageLine }
      if (id === '@/lib/beta') return { BILLING_BETA_TEXT: '' }
      if (id === './panel-error') return {}
      // the "Tell me when plans open" box (GetFoolish/dazl-qa#2) is rendered by test/plan-interest-render.test.ts; here it is left out
      if (id === '@/lib/plan-interest-copy') return planInterestCopy
      if (id === '../plan-interest-box') return { __esModule: true, default: () => null }
      return require(id)
    },
  })
  return renderToStaticMarkup(exports.default({ billingAvailable, searchOffer }))
}

test('#1780 Settings Plan shows the shared daily limit while QA searches are unlimited', () => {
  const html = renderPlan(qa)
  assert.match(html, /unlimited free searches \(29 used\)/)
  assert.match(html, /data-testid="trial-daily-cap"[^>]*>A shared daily limit still applies\. It resets at midnight Toronto time\./)
})

test('#1780 the QA explanation does not appear for regular accounts or duplicate the daily refusal', () => {
  assert.doesNotMatch(renderPlan({ ...qa, exempt: false }), /trial-daily-cap/)
  assert.doesNotMatch(renderPlan(null), /trial-daily-cap/)
  const blocked = renderPlan({ ...qa, funded: false, blocked: 'global_daily_cap' })
  assert.match(blocked, /free searches are fully booked/)
  assert.doesNotMatch(blocked, /trial-daily-cap/)
})

test('#2252 Settings discloses renewal and preserves management while access is restricted', () => {
  const free = renderPlan(null, true)
  assert.match(free, /US\$49 per month\. Renews monthly until canceled\./)
  assert.match(free, /Review the total in Stripe.*Upgrade to Pro/)
  for (const status of ['active', 'unpaid', 'paused', 'incomplete', 'past_due']) {
    const panel = renderPlan(null, true, status === 'active' ? 'pro' : 'free', status)
    assert.match(panel, /Manage billing<\/button>/)
    assert.doesNotMatch(panel, /Upgrade to Pro|Renews monthly/)
  }
  assert.match(renderPlan(null, true, 'free', 'canceled'), /Upgrade to Pro/)
  assert.doesNotMatch(renderPlan(null, false), /Upgrade to Pro|Renews monthly/)
})

test('#2313 Settings and Plans only offer billing actions to the workspace owner', () => {
  for (const offer of [true, false]) {
    assert.match(renderPlan(null, offer, 'free', 'unpaid'), /Manage billing<\/button>/)
    for (const status of ['active', 'unpaid', 'past_due']) {
      const panel = renderPlan(null, offer, status === 'unpaid' ? 'free' : 'pro', status, false)
      assert.match(panel, /Ask a workspace owner to manage billing/)
      assert.doesNotMatch(panel, /Manage billing|Upgrade to Pro|Review the total in Stripe/)
    }
  }
  const freeMember = renderPlan(null, true, 'free', null, false)
  assert.match(freeMember, /Ask a workspace owner to manage billing/)
  assert.doesNotMatch(freeMember, /Upgrade to Pro|Review the total in Stripe/)
  assert.match(renderPlan(null, false, 'free', null, false), /data-testid="beta-free"/)
})

test('keyless owners see the search limitation before checkout and the right recovery on Pro', () => {
  const exhausted = { funded: false, remaining: 0, cap: 3, used: 3, blocked: 'account_cap' }
  const free = renderPlan(exhausted, true)
  assert.match(free, /Dazl still pays for your free searches\. Pro doesn’t add more\./)
  assert.match(free, /Upgrading will not unlock more searches or bulk domain imports\./)
  assert.match(free, /no saved provider.*Review the total in Stripe.*Upgrade to Pro/i)
  const pro = renderPlan(exhausted, true, 'pro', 'active')
  assert.doesNotMatch(pro, /unlimited|Upgrade to Pro/)
  assert.match(pro, /href="\/contact">Contact support/)
  assert.match(pro, /Manage billing/)
  const password = renderPlan({ ...exhausted, used: 1, remaining: 2, blocked: 'google_required' }, true, 'pro', 'active')
  assert.match(password, /href="\/api\/auth\/google\?link=1&amp;next=%2Fapp%2Fsettings">Link Google/)
  assert.doesNotMatch(password, /unlimited|Contact support/)
  assert.doesNotMatch(renderPlan(null, true, 'pro', 'active', false, false), /unlimited/)
  assert.doesNotMatch(renderPlan(null, true), /no saved provider/i)
})

test('Settings shows the configured Pro search allowance before checkout for a workspace without a provider', () => {
  const html = renderPlan(null, true, 'free', null, true, false, { includedSearches: 5, ready: true })
  assert.match(html, /Dazl pays for up to 5 searches a month/)
  assert.match(html, /Upgrading adds the 5 included searches a month and will not unlock bulk domain imports\./)
  assert.doesNotMatch(html, /Pro doesn’t add more/)
})

test('Settings says a configured Pro allowance cannot run before checkout while Dazl-funded searches are off', () => {
  const html = renderPlan(null, true, 'free', null, true, false, { includedSearches: 5, ready: false })
  assert.match(html, /Pro includes up to 5 searches a month paid for by Dazl, but Dazl isn’t paying for searches right now\. Upgrading adds none until it does\./)
  assert.match(html, /no saved provider connection\. Upgrading will not unlock more searches or bulk domain imports\./)
  assert.doesNotMatch(html, /Dazl pays for up to 5|Upgrading adds the 5/)
})
