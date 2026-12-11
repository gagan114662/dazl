// P0-4: Standalone pricing page (no live payments)
import Link from "next/link"
import { SUPPORT_EMAIL } from "@/lib/site"

const FREE_BETA_TERMS = "No credit card required. Full access during beta."
const FREE_BETA = [
  "Unlimited lead searches",
  "AI-powered lead discovery",
  "Contact enrichment",
  "Email draft generation",
  "Priority support"
]

export const metadata = { title: "Pricing - dazl" }

export default function Pricing() {
  return (
    <main className="min-h-screen bg-[var(--bg)]">
      <header className="sticky top-0 z-10 bg-[var(--bg)] border-b border-[var(--line)]">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between">
          <Link href="/" className="text-xl font-semibold">dazl</Link>
          <nav className="flex items-center gap-4">
            <Link href="/sign-in" className="text-sm hover:opacity-70">Sign in</Link>
            <a href="/api/auth/google" className="btn-primary text-sm">Start free</a>
          </nav>
        </div>
      </header>

      <section className="px-4 sm:px-6 py-16 max-w-6xl mx-auto w-full">
        <h1 className="text-4xl font-bold text-center mb-4">Simple pricing</h1>
        <p className="text-center text-[var(--ink-2)] mb-10 max-w-xl mx-auto">Free during beta. No credit card required.</p>

        <div className="max-w-md mx-auto">
          <div className="border border-[var(--line)] rounded-lg p-7 bg-white shadow-sm">
            <div className="text-sm font-medium text-[var(--ink-2)] mb-1">Beta</div>
            <div className="text-4xl font-semibold mb-2">Free</div>
            <p className="text-[var(--ink-2)] text-sm mb-4">{FREE_BETA_TERMS}</p>
            <p className="text-[var(--ink-2)] text-sm mb-4">
              A dollar amount shown on a free run is the provider cost paid by dazl, not a charge to you.
            </p>
            <ul className="text-sm text-[var(--ink-2)] leading-relaxed mb-6 grid gap-2 list-disc pl-5">
              {FREE_BETA.map(x => <li key={x}>{x}</li>)}
            </ul>
            <a href="/api/auth/google" className="btn-primary w-full text-center block">Start free</a>
          </div>
        </div>

        <div className="mt-12 text-center text-sm text-[var(--ink-2)]">
          <p>Questions? <a href={`mailto:${SUPPORT_EMAIL}`} className="underline">{SUPPORT_EMAIL}</a></p>
        </div>
      </section>
    </main>
  )
}
