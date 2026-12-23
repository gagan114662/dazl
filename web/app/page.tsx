import { cache, Suspense } from 'react'
import { PublicTrialAllowance } from './trial-allowance'
import type { Metadata } from 'next'
import Link from 'next/link'
import { cookies } from 'next/headers'
import { connection } from 'next/server'
import LandingIntro from './landing-intro'
import Image from 'next/image'
import SourceStory from './source-story'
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
const LANDING_DESCRIPTION = 'Share your website or describe your business. dazl suggests who to reach, finds leads and shows you the sources.'

export const metadata: Metadata = {
  ...publicMeta('/', SITE_TITLE, LANDING_DESCRIPTION),
  alternates: { canonical: SITE_BASE },
}

// The public first step matches /app/welcome. The examples below show suggestions, not required input.
const STEPS = [
  { n: '1', title: 'Tell us about your business', desc: 'Enter your website or a short introduction. dazl works out who might need what you sell and suggests a search you can edit.' },
  { n: '2', title: 'Get leads with their proof', desc: 'dazl saves your first search as a Play you can run again whenever you want fresh leads. Open the source to see what changed.' },
  { n: '3', title: 'Approve and send', desc: 'Edit the draft or skip the lead. You approve every email before it sends. Email goes from your own mailbox.' },
]
// The one plan shown at launch (#1428): what the free beta gives, in plain words. No paid plan and no price is shown.
const FREE_BETA = [
  'Search for companies by location and what’s changing in their business.',
  'Proof for each lead: the page it came from, the line that shows the need, and its date when the page gives one.',
  'The person to contact, when dazl finds one: their name, title and own LinkedIn profile, plus their own work email when it is published. When no personal email is published, their LinkedIn profile is the way to reach them, and you send that message yourself. Shared inboxes such as info@ or sales@ never count.',
  'Email drafts for leads you can reach. You approve every one, and it goes from your own mailbox: Gmail, or another email account that allows app passwords.',
  'Made for any business, anywhere. What it finds depends on the public evidence available for your market.',
  'Optional: the dazl Connect Chrome extension, which reads LinkedIn in your own browser with your own account.',
]
const PROOF = [
  ['Quoted and linked', 'Each ready lead shows the exact line from its source page, with the link.'],
  ['Company and date checked', 'dazl checks that the proof page names the company and reads its date. Anything missing, such as a date or a person, is said on the lead. A lead whose proof could not be confirmed is set aside for you to check, with the reason.'],
  ['You approve every email', 'Every message is reviewed and sent by you, from your own mailbox. Autopilot is not available during the beta.'],
]

const signedIn = cache(async (): Promise<boolean> => {
  await connection()
  const token = (await cookies()).get('dazl_session')?.value
  try { return await checkSessionWithin(token, { getDb, stage: 'layout' }) }
  catch { return false }
})

async function NavSessionActions() {
  return await signedIn()
    ? <Link href="/app" className="front-start" data-testid="nav-app-cta">Go to app</Link>
    : <>
        <Link href="/sign-in" className="front-signin">Sign in</Link>
        <a href="/sign-up" className="front-start" data-testid="hero-cta">Start free</a>
      </>
}

async function IntroAction() {
  return await signedIn()
    ? <Link href="/app" className="front-start">Open your workspace</Link>
    : <LandingIntro />
}

async function HowLink() {
  return await signedIn()
    ? <Link href="/app" data-testid="hero-cta">Go to app</Link>
    : <a href="#how">See how it works</a>
}

async function FooterAccount() {
  const active = await signedIn()
  return <Link href={active ? '/app' : '/sign-in'} className="inline-flex items-center min-h-11 whitespace-nowrap hover:text-[var(--ink)]">{active ? 'Go to app' : 'Sign in'}</Link>
}

async function SessionCta({ className }: { className: string }) {
  return await signedIn()
    ? <Link href="/app" className={className}>Go to app</Link>
    : <a href="/sign-up" className={className}>Start free</a>
}

export default function Home() {
  return (
    <main id="main" className="app-ui lp min-h-screen flex flex-col front-landing">
      <nav className="front-wrap front-nav" aria-label="Main">
        <span className="front-brand">dazl<span aria-hidden="true">✳</span></span>
        <div className="hidden md:flex gap-8 text-sm font-medium">
          <a href="#examples">Examples</a>
          <a href="#how">How it works</a>
          <a href="#pricing">Pricing</a>
        </div>
        <div className="front-account">
          <Suspense fallback={<Link href="/sign-in" className="front-signin">Sign in</Link>}><NavSessionActions /></Suspense>
        </div>
        <LandingMenu />
      </nav>

      <section className="front-wrap front-hero">
        <h1>Find leads worth <span>writing to.</span></h1>
        <div className="front-stage front-compose">
          <Image className="front-shot" src="/stories/crossing.webp" alt="" fill unoptimized loading="eager" fetchPriority="high" />
          <Suspense fallback={<a className="front-start" href="/sign-up">Get started</a>}><IntroAction /></Suspense>
        </div>
        <div className="front-intro">
          <p>Share your website or describe your business. dazl suggests who to reach, finds leads and shows you the sources.</p>
          <Suspense fallback={<a href="#how">See how it works</a>}><HowLink /></Suspense>
        </div>
      </section>

      <div className="front-wrap front-evidence">
        <SourceStory />
      </div>

      <section id="how" className="front-wrap front-split">
        <div>
          <h2>What changed at their company?</h2>
          <p>An office opening gives a relocation firm a reason to write. A factory expansion might matter to a staffing agency. dazl looks for changes that matter to your business.</p>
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
        <div><h2>Read the source before you send.</h2><p>A public announcement is a reason to start a conversation. It doesn’t mean the company is ready to buy.</p></div>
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
          <Suspense fallback={<a href="/sign-up" className="front-start">Start free</a>}><SessionCta className="front-start" /></Suspense>
          <p><Link href="/pricing" className="underline underline-offset-4">See plan details and search limits</Link></p>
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
            <Suspense fallback={<Link href="/sign-in" className="inline-flex items-center min-h-11 whitespace-nowrap hover:text-[var(--ink)]">Sign in</Link>}>
              <FooterAccount />
            </Suspense>
          </nav>
        </div>
        {/* #1746: Google OAuth branding line, exact wording. */}
        <p data-testid="footer-google-apis" className="max-w-6xl mx-auto px-4 sm:px-6 pb-8 text-sm text-[var(--ink-2)]">dazl uses Google APIs only to sign you in and to send emails you approve from your own Gmail. It does not generate images or any intimate content.</p>
      </footer>
    </main>
  )
}
