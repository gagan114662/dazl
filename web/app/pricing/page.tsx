import Link from 'next/link'
import { SUPPORT_EMAIL } from '@/lib/site'

export const metadata = { title: 'Plans and pricing - dazl' }

export default function Pricing() {
  return (
    <main className="min-h-screen bg-[var(--bg)] text-[var(--ink)]">
      <header className="border-b border-[var(--line)]">
        <nav aria-label="Pricing" className="max-w-3xl mx-auto px-5 py-5 flex items-center justify-between gap-4">
          <Link href="/" className="text-xl font-semibold">dazl</Link>
          <Link href="/app" className="underline text-sm min-h-11 inline-flex items-center">Back to Dazl</Link>
        </nav>
      </header>
      <section className="max-w-3xl mx-auto px-5 py-12 sm:py-16">
        <h1 className="text-3xl sm:text-4xl font-semibold mb-4">Plans and pricing</h1>
        <p className="text-[var(--ink-2)] mb-8">Free during beta. No credit card required.</p>
        <div className="border-y border-[var(--line)] py-7 space-y-4">
          <h2 className="text-xl font-semibold">Free beta</h2>
          <p>Search for leads, find contacts, and write messages.</p>
          <p className="text-[var(--ink-2)]">Your search budgets and account limits still apply. If you connect your own AI provider, its usage charges are separate.</p>
          <p className="font-medium">Payments are not available. There is nothing to buy on this page.</p>
          <Link href="/app" className="btn-primary inline-flex items-center min-h-11">Open Dazl</Link>
        </div>
        <p className="text-sm text-[var(--ink-2)] mt-8">Questions? <a href={`mailto:${SUPPORT_EMAIL}`} className="underline">{SUPPORT_EMAIL}</a></p>
      </section>
    </main>
  )
}
