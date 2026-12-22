import assert from 'node:assert/strict'
import { test } from 'node:test'
import { proBuyMoreAnswer, proOfferLines } from '../lib/billing/pro-offer-copy.ts'
import { PRIVACY, TERMS } from '../lib/legal/policy.ts'

test('the published policies keep earlier provider billing distinct from Pro without offering new keys', () => {
  for (const sections of [PRIVACY, TERMS]) {
    const copy = sections.flatMap(section => [section.heading, ...section.paragraphs]).join(' ')
    assert.doesNotMatch(copy, /\bYour key\b|\byour (?:own )?(?:AI|Anthropic) key\b|on your own key|everything else runs on|key you saved/i)
    assert.match(copy, /dazl no longer accepts new AI credentials/)
    assert.match(copy, /previously connected/i)
  }
  const terms = TERMS.flatMap(section => section.paragraphs).join(' ')
  assert.match(terms, /Anthropic bills you directly/)
  assert.match(terms, /Pro is optional/)
  assert.match(terms, /US\$49 per month/)
})

test('the pricing card separates Pro benefits, free searches and provider charges into short paragraphs', () => {
  const disclosure = proOfferLines({ includedSearches: 0, ready: true })
  assert.equal(disclosure.length, 4)
  assert.match(disclosure[0], /Import people who comment on posts/)
  assert.match(disclosure[1], /Dazl still pays for your free searches\. Pro doesn’t add more\./)
  assert.match(disclosure[2], /without a monthly count limit or import domains in bulk, you need an eligible AI provider already connected to your workspace/)
  assert.match(disclosure[3], /provider bills you separately\. Spending limits still apply\. You can’t add a new key\./)
})

test('the Pro offer shows the configured count and says which searches count', () => {
  const [, funding, , billing] = proOfferLines({ includedSearches: 5, ready: true })
  assert.match(funding, /up to 5 searches a month if your workspace has no connected AI provider/)
  assert.match(funding, /Only searches you start yourself are included\. Searches Dazl already paid for this month count toward that limit\./)
  assert.match(billing, /provider bills you separately, from your first search/)
})

// The configured allowance runs only on Dazl-funded searches; with those off, the offer said "Dazl pays for up to 5" anyway.
test('a configured Pro allowance that cannot run says so instead of promising the searches', () => {
  const [, funding, , billing] = proOfferLines({ includedSearches: 5, ready: false })
  assert.equal(funding, 'Pro includes up to 5 searches a month paid for by Dazl, but Dazl isn’t paying for searches right now. Upgrading adds none until it does.')
  assert.match(billing, /provider bills you separately, from your first search/)
})

// The pricing question answered Yes with 5 included searches configured while Dazl-funded searches were off.
test('the pricing question says whether Pro adds searches in each readiness state', () => {
  assert.deepEqual(proBuyMoreAnswer({ includedSearches: 5, ready: false }), {
    text: 'Not at the moment. Pro includes up to 5 searches a month paid for by Dazl, but Dazl isn’t paying for searches right now. Upgrading adds none until it does.',
    link: 'Review the optional Pro plan',
  })
  assert.deepEqual(proBuyMoreAnswer({ includedSearches: 5, ready: true }), {
    text: 'Yes. Pro includes 5 searches a month that you start yourself, in a workspace with no connected provider account.',
    link: 'Review the Pro plan',
  })
  for (const ready of [true, false]) {
    assert.deepEqual(proBuyMoreAnswer({ includedSearches: 0, ready }), { text: 'No. Pro does not increase your free search allowance.', link: 'Review the optional Pro plan' })
  }
})

// With no allowance configured and Dazl-funded searches off, the offer said "Dazl still pays for your free searches"
// right under the free card's "Free searches are currently unavailable."
test('with no Pro allowance and free searches off, the offer does not say Dazl still pays for them', () => {
  const lines = proOfferLines({ includedSearches: 0, ready: false })
  assert.equal(lines[1], 'Dazl isn’t paying for free searches right now. Pro doesn’t add any.')
  assert.doesNotMatch(lines.join(' '), /Dazl (?:still )?pays/)
})
