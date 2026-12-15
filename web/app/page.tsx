import { cache, Suspense } from 'react'
import { PublicTrialAllowance } from './trial-allowance'
import type { Metadata } from 'next'
import Link from 'next/link'
import { cookies } from 'next/headers'
import { connection } from 'next/server'
import example from '../content/landing-story.json'
import './landing.css'
import LandingMenu from './landing-menu'
import LandingDemo from './landing-demo'

import { SITE_BASE, SITE_TITLE, SUPPORT_EMAIL, publicMeta } from '@/lib/site'
import { FREE_BETA_TERMS } from '@/lib/legal/policy'
import { checkSessionWithin } from '@/lib/auth-gate'
import { getDb } from '@/lib/db/client'

// Self-referencing canonical (Indexing audit finding: the homepage had none, so the
// apex and www duplicates competed). Kept on the page, not the root layout, so child
// routes don't inherit a canonical pointing at the homepage.
// #1705: the meta/OG description is the same single first step as the hero, with honest proof wording:
// dazl does not open every source page (#1716), so it shows the dated public proof rather than claiming
// to verify each lead against its source. Passed explicitly because publicMeta's default (lib/site.ts)
// still carries the old wording and that file is outside this lane.
const LANDING_DESCRIPTION = 'Say who you want to reach. dazl finds buyers showing intent and shows the dated public proof for each lead.'

export const metadata: Metadata = {
  ...publicMeta('/', SITE_TITLE, LANDING_DESCRIPTION),
  alternates: { canonical: SITE_BASE },
}

// #1705: one first step everywhere. The app's first screen after Google sign-in asks "Who do you want to reach?"
// (app/app/leads/leads-client.tsx), so the hero, these steps and the meta/OG text (SITE_DESCRIPTION in lib/site.ts)
// all pitch that same step, and no repeat promise (#1713: plays run once until #1593).
const STEPS = [
  { n: '1', title: 'Say who you want to reach', desc: 'Describe your ideal customer in one sentence. Include the place and the change you care about, like a new office or a hiring push.' },
  { n: '2', title: 'Get leads with their proof', desc: 'dazl saves your first search as a Play you can run again whenever you want fresh leads. Open the source to see what changed.' },
  { n: '3', title: 'Approve and send', desc: 'Edit the draft or skip the lead. You approve every email before it sends. Email goes from your own Gmail.' },
]
// The one plan shown at launch (#1428): what the free beta gives, in plain words. No paid plan and no price is shown.
const FREE_BETA = [
  'Search for companies by location and what’s changing in their business.',
  'Proof for each lead: the page it came from, the line that shows the need, and its date when the page gives one.',
  'The person to contact, when dazl finds one: their name, title and own LinkedIn profile, plus their own work email when it is published. When no personal email is published, their LinkedIn profile is the way to reach them, and you send that message yourself. Shared inboxes such as info@ or sales@ never count.',
  'Email drafts for leads you can reach. You approve every one, and it goes from your own Gmail.',
  'Made for any business, anywhere. What it finds depends on the public evidence available for your market.',
  'Optional: the dazl Connect Chrome extension, which reads LinkedIn in your own browser with your own account.',
]
const PROOF = [
  ['Quoted and linked', 'Each ready lead shows the exact line from its source page, with the link.'],
  ['Company and date checked', 'dazl checks that the proof page names the company and reads its date. Anything missing, such as a date or a person, is said on the lead. A lead whose proof could not be confirmed is set aside for you to check, with the reason.'],
  ['You approve every email', 'Every message is reviewed and sent by you, from your own Gmail. Autopilot is not available during the beta.'],
]

const signedIn = cache(async (): Promise<boolean> => {
  await connection()
  const token = (await cookies()).get('dazl_session')?.value
  try { return await checkSessionWithin(token, { getDb, stage: 'layout' }) }
  catch { return false }
})

async function NavSessionActions() {
  return await signedIn()
    ? <Link href="/app" className="btn-primary" data-testid="nav-app-cta">Go to app</Link>
    : <Link href="/sign-in" className="front-signin">Sign in</Link>
}

async function SessionCta({ className, testid }: { className: string; testid?: string }) {
  return await signedIn()
    ? <Link href="/app" className={className} data-testid={testid}>Go to app</Link>
    : <a href="/api/auth/google" className={className} data-testid={testid}>Start free</a>
}

// A public editorial example, never a search result or an endorsement. It is not
// drawn from a tenant, and the sample email is separate from the source quote.
function SourceStory() {
  return (
    <div className="front-field">
      <figure className="front-paper">
        <figcaption className="front-caption">
          <span>Example · {example.service}</span>
          <time dateTime={example.date}>{example.published}</time>
        </figcaption>
        <div className="front-report">
          <blockquote cite={example.url}>“{example.lead} <mark>{example.highlight}</mark>…”</blockquote>
          <a href={example.url} target="_blank" rel="noopener noreferrer">
            {example.publisher} <span>View source</span>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M3 13 13 3M4 3h9v9" /></svg>
          </a>
        </div>
        <div className="front-letter">
          <div className="front-label">
            <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="1.75" y="3.5" width="16.5" height="13" rx="2.5"/><path d="m2 5 8 6 8-6"/></svg>
            Sample email
          </div>
          <p>{example.message}</p>
        </div>
      </figure>
    </div>
  )
}

export default function Home() {
  return (
    <main id="main" className="app-ui lp min-h-screen flex flex-col front-landing">
      <nav className="front-wrap front-nav" aria-label="Main">
        <span className="front-brand">
          <svg width="30" height="30" viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
            <path d="M3 21 15 3h7L10 21zM10 29 27 3h4L16 29zM20 29l10-15v10l-3.5 5z" />
          </svg>dazl
        </span>
        <div className="hidden md:flex gap-8 text-sm font-medium">
          <a href="#how">How it works</a>
          <a href="#pricing">Pricing</a>
        </div>
        <LandingMenu />
        <Suspense fallback={<Link href="/sign-in" className="front-signin">Sign in</Link>}><NavSessionActions /></Suspense>
      </nav>

      <section className="front-wrap front-hero">
        <div className="front-pitch">
          <h1>Find leads worth <span>writing to.</span></h1>
          <p>Say who you want to reach. dazl finds companies that fit, shows you the source, and drafts an email you can edit.</p>
          <div className="front-actions">
            <Suspense fallback={<a href="/api/auth/google" className="front-start" data-testid="hero-cta">Start free</a>}><SessionCta className="front-start" testid="hero-cta" /></Suspense>
            <a href="#how">See how it works</a>
          </div>
        </div>
        <SourceStory />
      </section>

      <section id="how" className="front-wrap front-split">
        <div>
          <h2>How it works</h2>
          <p>A list of names won’t tell you why to get in touch. Start with what changed.</p>
        </div>
        <div>
          {STEPS.map(s => (
            <div key={s.n} className="front-step" data-testid="step">
              <span aria-hidden="true">0{s.n}</span>
              <div><h3>{s.title}</h3><p>{s.desc}</p></div>
            </div>
          ))}
        </div>
      </section>
      <LandingDemo />

      <section className="front-wrap front-split" data-testid="proof">
        <div><h2>Before you send</h2><p>Bad leads waste time. Check the original source before you write to anyone.</p></div>
        <div className="lp-card front-notes">
          {PROOF.map(([t, d]) => (
            <div key={t} data-testid="proof-item"><h3>{t}</h3><p>{d}</p></div>
          ))}
        </div>
      </section>

      <section id="pricing" className="front-wrap front-split">
        <div>
          <h2>Free during the beta</h2>
          <p>{FREE_BETA_TERMS}</p>
          <p><span data-testid="landing-trial-allowance"><Suspense fallback={null}><PublicTrialAllowance /></Suspense></span> No card and no AI key needed to start. A dollar amount shown on a free run is the provider cost paid by dazl, not a charge to you.</p>
          <Suspense fallback={<a href="/api/auth/google" className="front-start">Start free</a>}><SessionCta className="front-start" /></Suspense>
        </div>
        <div className="lp-card front-notes" data-testid="free-beta-card">
          <h3>What’s included</h3>
          <ul>{FREE_BETA.map(x => <li key={x}>{x}</li>)}</ul>
        </div>
      </section>

      <footer className="mt-auto border-t border-[var(--line)]">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-8 flex flex-wrap items-center justify-between gap-3 text-sm text-[var(--ink-2)]">
          <span className="font-semibold text-[var(--ink)]">dazl</span>
          {/* #1644: each item stays whole and the row wraps between items, so no link is left alone mid-sentence. #1650: support address. */}
          <nav aria-label="Footer" className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="whitespace-nowrap">© 2026 dazl</span>
            <a href="/terms" className="hover:text-[var(--ink)]">Terms</a>
            <a href="/privacy" className="hover:text-[var(--ink)]">Privacy</a>
            <a href="/contact" className="hover:text-[var(--ink)]">Contact</a>
            <a href={`mailto:${SUPPORT_EMAIL}`} className="hover:text-[var(--ink)]">{SUPPORT_EMAIL}</a>
            <Link href="/sign-in" className="whitespace-nowrap hover:text-[var(--ink)]">Sign in</Link>
          </nav>
        </div>
        {/* #1746: Google OAuth branding line, exact wording. */}
        <p data-testid="footer-google-apis" className="max-w-6xl mx-auto px-4 sm:px-6 pb-8 text-sm text-[var(--ink-2)]">dazl uses Google APIs only to sign you in and to send emails you approve from your own Gmail. It does not generate images or any intimate content.</p>
      </footer>
    </main>
  )
}