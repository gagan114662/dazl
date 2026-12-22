import { Suspense } from 'react'
import Link from 'next/link'
import { publicMeta, SITE_BASE, SUPPORT_EMAIL } from '@/lib/site'
import { FREE_BETA_TERMS } from '@/lib/legal/policy'
import { liveBillingAvailable } from '@/lib/beta'
import { PLAN_PRICE_USD_MONTHLY } from '@/lib/plans'
import { proOfferLines, proSearchesUnavailableLine } from '@/lib/billing/pro-offer-copy'
import { proSearchOffer } from '@/lib/billing/trial-budget'
import { connection } from 'next/server'
import { readPublicTrialAllowance } from '../trial-allowance'

export const metadata = {
  ...publicMeta('/pricing', 'Plans and pricing - dazl', 'Find leads and review the sources for free during beta. See search limits and how pricing will work.'),
  alternates: { canonical: SITE_BASE + '/pricing' },
}

async function PricingAllowance() {
  await connection()
  return readPublicTrialAllowance() || 'Free searches are currently unavailable.'
}

async function ProOffer({ compact = false }: { compact?: boolean }) {
  await connection()
  if (!liveBillingAvailable()) return compact ? 'Payments are not available. There is nothing to buy on this page. Check your plan in the app for your remaining allowance.' : null
  const offer = proSearchOffer()
  if (compact && offer.includedSearches && offer.ready) return <>Yes. Pro includes {offer.includedSearches} searches a month that you start yourself, in a workspace with no connected provider account. <a className="underline" href="/app/billing">Review the Pro plan</a></>
  if (compact && offer.includedSearches) return <>Not at the moment. {proSearchesUnavailableLine(offer.includedSearches)} <a className="underline" href="/app/billing">Review the optional Pro plan</a></>
  if (compact) return <>No. Pro does not increase your free search allowance. <a className="underline" href="/app/billing">Review the optional Pro plan</a></>
  return (
    <section className="mt-6 rounded-3xl bg-dazl-ink p-8 text-dazl-canvas" aria-label="Optional Pro plan">
      <h2 className="text-3xl font-semibold">Pro · US${PLAN_PRICE_USD_MONTHLY.pro} per month</h2>
      <div className="mt-3 space-y-2">
        {proOfferLines(offer).map(line => <p key={line}>{line}</p>)}
        <p>Renews monthly until canceled. You can stay on Free.</p>
      </div>
      <a className="mt-6 inline-flex min-h-12 items-center gap-3 rounded-full bg-dazl-canvas px-6 font-medium text-dazl-ink hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dazl-canvas" href="/app/billing" data-testid="pricing-pro-cta">Review Pro in Dazl <span aria-hidden="true">→</span></a>
    </section>
  )
}

const benefits = [
  ['Find companies', 'Describe who you want to reach and where. Look for changes like a hiring push or a new office.'],
  ['See why now', 'Read the source behind each lead and see the date when one is available.'],
  ['Start a conversation', 'Review contact details when available. Edit the email draft and decide whether to send it.'],
]

export default function Pricing() {
  return (
    <main className="min-h-screen bg-[var(--bg)] text-[var(--ink)]">
      <nav aria-label="Pricing" className="mx-auto flex max-w-6xl items-center justify-between px-5 py-4 sm:px-10">
        <Link href="/" className="text-3xl font-semibold tracking-tight">dazl<span aria-hidden="true" className="text-dazl-accent">✳</span></Link>
        <Link href="/app" className="inline-flex min-h-11 items-center gap-2 text-sm font-medium hover:underline">Open Dazl <span aria-hidden="true">↗</span></Link>
      </nav>
      <div className="mx-auto max-w-5xl px-5 pb-16 sm:px-10">
        <header className="py-9 text-center sm:py-14">
          <h1 className="text-5xl leading-none sm:text-7xl">Plans and pricing</h1>
          <p className="mt-4 text-dazl-muted sm:text-lg">Free during beta. No credit card required.</p>
        </header>
        <section aria-labelledby="beta-title" className="grid overflow-hidden rounded-3xl border border-dazl-line bg-white md:grid-cols-[5fr_6fr]">
          <div className="relative isolate flex flex-col items-start overflow-hidden bg-dazl-ink p-7 text-dazl-canvas sm:p-10">
            <svg aria-hidden="true" viewBox="0 0 200 200" className="absolute -right-16 -top-16 -z-10 w-40 lg:w-48 text-[#ff9866]">
              {Array.from({ length: 36 }, (_, i) => <path key={i} d="M100 14v45" transform={`rotate(${i * 10} 100 100)`} stroke="currentColor" strokeWidth="2" />)}
            </svg>
            <h2 id="beta-title" className="text-sm font-semibold uppercase tracking-widest">Beta access</h2>
            <p className="mt-6 font-[family-name:var(--font-dazl-display)] text-6xl leading-none md:text-7xl">Free</p>
            <p className="mb-7 mt-4 text-sm leading-relaxed" data-testid="pricing-allowance">
              <Suspense fallback="Checking search limits…"><PricingAllowance /></Suspense>
            </p>
            <Link href="/app" className="mt-auto flex min-h-12 w-full items-center justify-between rounded-full bg-dazl-canvas px-6 font-medium text-dazl-ink hover:underline">
              Get started <span aria-hidden="true">→</span>
            </Link>
          </div>
          <div className="p-7 sm:p-10">
            <h2 className="font-[family-name:var(--font-dazl-display)] text-3xl">What’s included</h2>
            <ul className="mt-6 space-y-5">
              {benefits.map(([title, detail]) => (
                <li key={title} className="flex gap-3">
                  <span aria-hidden="true" className="font-bold text-dazl-accent">✓</span>
                  <div><h3 className="font-semibold">{title}</h3><p className="mt-1 text-sm leading-relaxed text-dazl-muted">{detail}</p></div>
                </li>
              ))}
            </ul>
          </div>
        </section>
        <Suspense fallback={null}><ProOffer /></Suspense>
        <section aria-labelledby="questions" className="mx-auto mt-12 max-w-2xl">
          <h2 id="questions" className="mb-4 font-[family-name:var(--font-dazl-display)] text-3xl">Pricing questions</h2>
          {[
            ['Will I be charged when beta ends?', <p key="terms">{FREE_BETA_TERMS}</p>],
            ['Why does a search show a dollar amount?', 'Dazl covers the provider cost shown on free searches. Your search budgets and account limits still apply. If your workspace already uses a separate AI provider, that provider bills you directly.'],
            ['Can I buy more searches?', <Suspense key="pro" fallback={null}><ProOffer compact /></Suspense>],
          ].map(([question, answer]) => (
            <details key={String(question)} className="group border-t border-dazl-line">
              <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 py-3 font-medium">{question}<span aria-hidden="true" className="text-xl text-dazl-accent group-open:rotate-45">+</span></summary>
              <div className="pb-5 pr-5 text-sm leading-relaxed text-dazl-muted">{answer}</div>
            </details>
          ))}
          <p className="border-t border-dazl-line pt-6 text-sm text-dazl-muted">Still have questions? <a href={`mailto:${SUPPORT_EMAIL}`} className="underline underline-offset-4">{SUPPORT_EMAIL}</a></p>
        </section>
      </div>
    </main>
  )
}
