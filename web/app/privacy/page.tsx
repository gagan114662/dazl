import type { Metadata } from 'next'
import Link from 'next/link'
import { SITE_BASE, publicMeta } from '@/lib/site'
import { PRIVACY } from '@/lib/legal/policy'
import SiteFooter from '../site-footer'
import RequestTime from '../request-time'
export const metadata: Metadata = { ...publicMeta('/privacy', 'Privacy Policy - dazl', 'What data dazl collects, how it is used and shared, and your rights.'), alternates: { canonical: `${SITE_BASE}/privacy` } }

// Text and facts live in lib/legal/policy.ts, held to the code by test/legal-policy.test.ts (#535).
export default function Privacy() {
  return (
    <main id="main" className="max-w-2xl mx-auto px-6 py-16 text-dazl-muted text-sm leading-relaxed">
      <nav aria-label="dazl" className="mb-6 flex gap-4 text-sm"><Link href="/" className="underline">dazl home</Link><Link href="/app" className="underline">Open the app</Link></nav>
      <h1 className="text-2xl font-semibold text-dazl-ink mb-4">Privacy Policy</h1>
      <p className="mb-2"><a href="#google-user-data" className="underline">Google user data and Limited Use</a></p>
      {PRIVACY.map(s => (
        <section key={s.heading} id={s.heading === 'Google user data and Limited Use' ? 'google-user-data' : undefined}>
          <h2 className="text-lg font-semibold text-dazl-ink mt-6 mb-2">{s.heading}</h2>
          {s.paragraphs.map((p, i) => <p key={i} className="mb-2">{p}</p>)}
        </section>
      ))}
      <SiteFooter />
      <RequestTime />
    </main>
  )
}
