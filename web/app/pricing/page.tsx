import { Suspense } from 'react'
import Link from 'next/link'
import { publicMeta, SITE_BASE, SUPPORT_EMAIL } from '@/lib/site'
import { FREE_BETA_TERMS } from '@/lib/legal/policy'
import { liveBillingAvailable } from '@/lib/beta'
import { PLAN_PRICE_USD_MONTHLY } from '@/lib/plans'
import { proBuyMoreAnswer, proOfferLines } from '@/lib/billing/pro-offer-copy'
import { proSearchOffer } from '@/lib/billing/trial-budget'
import { connection } from 'next/server'
import { limitedToEarlyAccounts } from '@/lib/scan/waiting-list'
import { readPublicTrialAllowance } from '../trial-allowance'

export const metadata = {
  ...publicMeta('/pricing', 'Plans and pricing - dazl', 'See what’s free during beta, who can search, and what the optional Pro plan adds when available.'),
  alternates: { canonical: SITE_BASE + '/pricing' },
}

async function PricingAllowance() {
  await connection()
  if (limitedToEarlyAccounts()) return 'You can create a free account now. New accounts join the waitlist for search access.'
  return readPublicTrialAllowance() || 'Free searches are currently unavailable.'
}

async function ProOffer({ compact = false }: { compact?: boolean }) {
  await connection()
  if (!liveBillingAvailable()) return compact ? 'Payments are not available. See your remaining free searches in Settings under Plan.' : null
  const offer = proSearchOffer()
  if (compact) { const answer = proBuyMoreAnswer(offer); return <>{answer.text} <a className="underline" href="/app/billing">{answer.link}</a></> }
  return (
    <section className="card flex flex-col items-start p-5 sm:p-8" aria-label="Optional Pro plan">
      <p className="text-sm font-semibold text-dazl-muted">Optional upgrade</p>
      <h2 className="mt-2 font-dazl-display text-2xl font-bold tracking-dazl-display sm:text-3xl">Pro · US${PLAN_PRICE_USD_MONTHLY.pro} per month</h2>
      <ul className="mt-4 list-disc space-y-2 pl-5 text-sm leading-relaxed text-dazl-muted">
        {proOfferLines(offer).map(line => <li key={line}>{line}</li>)}
      </ul>
      <p className="mt-4 text-sm leading-relaxed text-dazl-muted">Renews monthly until canceled. You can stay on Free.</p>
      <div className="mt-auto pt-5">
        <a className="btn-ghost pricing-action" href="/app/billing" data-testid="pricing-pro-cta">Review Pro in Dazl <span aria-hidden="true">→</span></a>
      </div>
    </section>
  )
}

const benefits = [
  'Find companies that match who you want to reach.',
  'Check each lead’s source and see the date when available.',
  'Review contact details when available. Edit drafts and decide what to send.',
]

export default function Pricing() {
  return (
    <main id="main" className="min-h-screen bg-dazl-canvas text-dazl-ink">
      <div className="mx-auto max-w-5xl px-4 pb-16 sm:px-8">
        <nav aria-label="Pricing" className="flex min-h-[68px] items-center justify-between sm:min-h-[86px]">
          <Link href="/" className="dazl-wordmark inline-flex min-h-11 items-center">dazl<span aria-hidden="true">✳</span></Link>
          <Link href="/app" className="inline-flex min-h-11 items-center gap-2 text-sm font-medium hover:underline">Open Dazl <span aria-hidden="true">↗</span></Link>
        </nav>
        <header className="pb-6 pt-5 sm:pb-9 sm:pt-8">
          <h1 className="text-4xl leading-none sm:text-6xl">Plans and pricing</h1>
          <p className="mt-3 text-dazl-muted sm:text-lg">Free during beta. No credit card required.</p>
        </header>
        <div className="grid gap-4 md:grid-cols-[repeat(auto-fit,minmax(19rem,1fr))]">
          <section aria-labelledby="beta-title" className="card flex flex-col items-start p-5 sm:p-8">
            <p className="text-sm font-semibold text-dazl-muted">No subscription</p>
            <h2 id="beta-title" className="mt-2 font-dazl-display text-2xl font-bold tracking-dazl-display sm:text-3xl">Free beta</h2>
            <ul className="mt-4 list-disc space-y-2 pl-5 text-sm leading-relaxed text-dazl-muted">
              {benefits.map(benefit => <li key={benefit}>{benefit}</li>)}
            </ul>
            <div className="mt-auto pt-5">
              <p id="pricing-allowance" className="mb-3 text-sm leading-relaxed text-dazl-muted" data-testid="pricing-allowance">
                <Suspense fallback="Checking search limits…"><PricingAllowance /></Suspense>
              </p>
              <Link href="/sign-up" className="btn-primary pricing-action" aria-describedby="pricing-allowance">Create a free account <span aria-hidden="true">→</span></Link>
            </div>
          </section>
          <Suspense fallback={null}><ProOffer /></Suspense>
        </div>
        <section aria-labelledby="questions" className="mx-auto mt-12 max-w-2xl">
          <h2 id="questions" className="mb-4 font-[family-name:var(--font-dazl-display)] text-3xl">Pricing questions</h2>
          {[
            ['Will I be charged automatically?', <p key="terms">{FREE_BETA_TERMS}</p>],
            ['Why does a free search show a cost?', 'Dazl covers the provider cost of free searches. The app can show a recorded cost or a spending limit. Neither is a charge to you. Search and spending limits still apply. If you use an AI provider already connected to your workspace, that provider bills you separately.'],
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
