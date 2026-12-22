// Preview-only capture of the Pro offer in three deployment states, at 1440 and 390 px:
//   none     no Pro allowance configured, no Dazl-funded searches
//   unready  a Pro allowance configured, but Dazl-funded searches unavailable (no operator key or trial ceilings)
//   ready    a Pro allowance configured and Dazl-funded searches available
// Usage: node pro-offer-preview.mjs <before|after> <proof dir>   (run from the app checkout's root)
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const dir = resolve('web')
const require = createRequire(join(dir, 'package.json'))
const { chromium } = require('playwright')
const { newContext, startServer } = await import(pathToFileURL(join(dir, 'test/smoke/harness.mjs')))
const operatorEnv = fileURLToPath(new URL('./trial-operator-env.mjs', import.meta.url))
const [version, proof] = process.argv.slice(2)
assert.ok(version === 'before' || version === 'after', 'version is before or after')

const PRO = { DAZL_PRO_INCLUDED_SEARCHES: '5', DAZL_PRO_SCAN_RESERVE_USD: '1' }
const FUNDED = { SMOKE_TRIAL_OPERATOR: 'sk-ant-preview-not-a-real-key-' + 'x'.repeat(20), DAZL_TRIAL_SCAN_RESERVE_USD: '0.3', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '1', DAZL_TRIAL_GLOBAL_DAILY_USD: '10' }
const STATES = { none: {}, unready: PRO, ready: { ...PRO, ...FUNDED } }

const COMMON = [
  'Import people who comment on posts.',
  'To search without a monthly count limit or import domains in bulk, you need an eligible AI provider already connected to your workspace.',
]
const after = {
  none: {
    lines: [COMMON[0], 'Dazl still pays for your free searches. Pro doesn’t add more.', COMMON[1], 'Your provider bills you separately. Spending limits still apply. You can’t add a new key.'],
    faq: 'No. Pro does not increase your free search allowance. Review the optional Pro plan',
    upgrade: 'This workspace has no saved provider connection. Upgrading will not unlock more searches or bulk domain imports.',
  },
  unready: {
    lines: [COMMON[0], 'Pro includes up to 5 searches a month paid for by Dazl, but Dazl isn’t paying for searches right now. Upgrading adds none until it does.', COMMON[1], 'Your provider bills you separately, from your first search. Spending limits still apply. You can’t add a new key.'],
    faq: 'Not at the moment. Pro includes up to 5 searches a month paid for by Dazl, but Dazl isn’t paying for searches right now. Upgrading adds none until it does. Review the optional Pro plan',
    upgrade: 'This workspace has no saved provider connection. Upgrading will not unlock more searches or bulk domain imports.',
  },
  ready: {
    lines: [COMMON[0], 'Dazl pays for up to 5 searches a month if your workspace has no connected AI provider. Only searches you start yourself are included. Searches Dazl already paid for this month count toward that limit.', COMMON[1], 'Your provider bills you separately, from your first search. Spending limits still apply. You can’t add a new key.'],
    faq: 'Yes. Pro includes 5 searches a month that you start yourself, in a workspace with no connected provider account. Review the Pro plan',
    upgrade: 'This workspace has no saved provider connection. Upgrading adds the 5 included searches a month and will not unlock bulk domain imports.',
  },
}

const browser = await chromium.launch()
try {
  for (const [state, extra] of Object.entries(STATES)) {
    const srv = await startServer({ env: {
      DAZL_ENV: 'production', BILLING_AVAILABLE: '1', PUBLIC_BASE_URL: 'https://dazl.ai',
      SMOKE_STRIPE_SK: 'sk_live_localfixture', SMOKE_STRIPE_WHSEC: 'whsec_localfixture', STRIPE_PRICE_PRO: 'price_localfixture',
      ...extra,
      NODE_OPTIONS: `--experimental-strip-types --import ${join(dir, 'test/helpers/net-fence.ts')} --import ${join(dir, 'test/smoke/stripe-test-env.mjs')} --import ${operatorEnv}`,
    } })
    try {
      for (const width of [1440, 390]) {
        const ctx = await newContext(browser, srv)
        await ctx.route('**/api/**', route => route.request().method() === 'GET' ? route.fallback() : route.abort())
        const page = await ctx.newPage()
        const height = 900
        await page.setViewportSize({ width, height })
        const shot = async (target, view) => {
          await target.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
          await page.evaluate(() => document.fonts.ready)
          const box = await target.boundingBox()
          assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height, `${view}: ${JSON.stringify(box)} must fit in ${width} × ${height}`)
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${view}: no sideways scroll`)
          await page.screenshot({ path: join(proof, `${version}-${state}-${view}-${width}.png`), animations: 'disabled' })
        }
        await page.goto(srv.base + '/pricing')
        const beta = (await page.getByTestId('pricing-allowance').innerText()).trim()
        const card = page.getByRole('region', { name: 'Optional Pro plan' })
        await card.getByRole('heading', { name: 'Pro · US$49 per month', exact: true }).waitFor()
        const paragraphs = (await card.locator('p').allInnerTexts()).slice(0, -1)
        await shot(card, 'pricing')
        const faq = page.locator('details', { hasText: 'Can I buy more searches?' })
        await faq.locator('summary').click()
        const faqText = (await faq.locator('div').innerText()).trim()
        await shot(faq, 'faq')
        console.log(`${version} ${state} /pricing (${width} px)\nFree card: ${beta}\n${paragraphs.join('\n')}\nFAQ: ${faqText}\n`)
        if (version === 'after') {
          assert.deepEqual(paragraphs, after[state].lines, `${state}: pricing card`)
          assert.equal(faqText, after[state].faq, `${state}: pricing FAQ`)
        } else if (state !== 'none') {
          assert.match(paragraphs.join(' '), /Dazl pays for up to 5 searches a month/, `${state}: main promises the included searches`)
        }
        assert.equal(beta === 'Free searches are currently unavailable.', state !== 'ready', `${state}: the free card's availability`)
        await page.getByRole('link', { name: 'Review Pro in Dazl', exact: true }).click()
        await page.waitForURL('**/app/billing')
        const panel = page.getByTestId('plan-panel')
        for (const view of ['review', 'settings']) {
          if (view === 'settings') await page.goto(srv.base + '/app/settings')
          await panel.getByRole('button', { name: 'Upgrade to Pro', exact: true }).waitFor()
          const text = await panel.innerText()
          for (const line of paragraphs) assert.ok(text.includes(line), `${state} ${view}: shows the pricing card's line "${line}"`)
          if (version === 'after') assert.ok(text.includes(after[state].upgrade), `${state} ${view}: upgrade line`)
          else if (state !== 'none') assert.match(text, /Upgrading adds the 5 included searches a month/, `${state} ${view}: main promises the included searches`)
          await shot(panel, view)
          console.log(`${version} ${state} ${view === 'review' ? '/app/billing' : '/app/settings'} (${width} px)\n${text}\n`)
        }
        await ctx.close()
      }
    } finally { srv.stop() }
  }
} finally { await browser.close() }
