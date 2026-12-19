import Link from 'next/link'
import { Suspense } from 'react'
import { cookies } from 'next/headers'
import { connection } from 'next/server'
import { redirect } from 'next/navigation'
import { getDb } from '@/lib/db/client'
import { checkSessionWithin } from '@/lib/auth-gate'
import Nav from './nav'
import { NAV_TOGGLE_ID } from './nav-toggle'
import MainFocus from './main-focus'
import StallWatch from './stall-watch'
import WorkspaceStalls from './workspace-stalls'
import WorkspaceReloadHint from './workspace-reload-hint'
import { Icon } from './ui/icons'
import { OPENING_ID } from '@/lib/stall-recovery'
import { STALL_WATCH_INLINE } from '@/lib/inline-scripts'
import { homeFormPresent } from '@/lib/search-entry'
import { SearchEntryProvider } from './search-entry-context'

async function AuthGate({ children }: { children: React.ReactNode }) {
  // #988: the session check reads the clock (expiry). Opt this subtree into request time first, so the prerender never
  // sees Date.now() (blocking-prerender-current-time) and the static shell cannot disagree with the first client render.
  await connection()
  const token = (await cookies()).get('dazl_session')?.value
  // Bounded (lib/auth-gate.ts): a stalled store or lookup now reaches the error boundary (Reload / Try again) and the
  // server log, instead of leaving "Opening your workspace…" up forever (prod 2026-11-21).
  if (!(await checkSessionWithin(token, { getDb, stage: 'layout' }))) redirect('/sign-in')

  // #1090: the workspace's own stall notice streams in on its own; it never holds the page back
  return <SearchEntryProvider homeForm={homeFormPresent()}><Suspense fallback={null}><WorkspaceStalls /></Suspense>{children}</SearchEntryProvider>
}

export default function AppLayout({ children }: { children: React.ReactNode }) {
  // #1700: ONE scroller. The shell is exactly the visible height (h-dvh: on a phone 100vh is taller than what shows, which made the
  // page scroll too), and `relative overflow-hidden` makes it the containing block that clips absolutely positioned descendants,
  // which otherwise escape <main>'s overflow and stretch the page behind it (two vertical scrollbars at 390px).
  return (
    <div className="app-ui app-shell relative overflow-hidden flex flex-col md:flex-row h-dvh">
      {/* CSS-only collapsing nav: a checkbox toggles the menu below md; a slim sidebar from md up */}
      {/* #534: md:hidden keeps the invisible checkbox out of the desktop Tab order; its focus ring shows on the Menu label (globals.css) */}
      <input id={NAV_TOGGLE_ID} type="checkbox" className="peer sr-only md:hidden" aria-label="Menu" />
      <header className="md:hidden flex items-center justify-between border-b border-[var(--line)] bg-[var(--canvas)] px-4 py-2 shrink-0">
        <Link href="/app" className="workspace-brand inline-flex items-center justify-center min-h-11 min-w-11 text-lg font-extrabold tracking-[-0.085em]">dazl<span aria-hidden="true">✳</span></Link>
        <label htmlFor={NAV_TOGGLE_ID} className="cursor-pointer inline-flex items-center min-h-11 text-sm font-semibold border border-[var(--line-2)] rounded-full px-4">Menu</label>
      </header>
      <aside className="hidden peer-checked:flex md:flex md:w-60 shrink-0 max-md:flex-1 max-md:min-h-0 max-md:overflow-y-auto border-b md:border-b-0 md:border-r border-[var(--line)] bg-[var(--canvas)] flex-col py-4 md:py-6 px-3 md:overflow-auto">
        <Link href="/app" className="workspace-brand hidden md:block text-xl font-extrabold tracking-[-0.085em] mb-6 px-3">dazl<span aria-hidden="true">✳</span></Link>
        <Suspense fallback={null}><Nav /></Suspense>
        <div className="hidden md:block flex-1" />
        <form action="/api/auth/signout" method="POST" className="mt-4"><button className="flex items-center gap-2.5 text-sm text-[var(--ink-3)] hover:text-[var(--ink)] px-3 py-2 max-md:min-h-11 transition"><Icon name="signout" className="w-[18px] h-[18px]" />Sign out</button></form>
      </aside>
      {/* #673: tabIndex -1 makes <main> a programmatic focus target, so the root layout's "Skip to content" link
          (href="#main") moves focus here on every /app route (Home, Inbox, Settings, ...). Without it, focus only
          landed on <main> when the page was tall enough for Chromium to treat the scroller as focusable (Settings);
          Home and Inbox stayed on BODY. Its visible focus ring is #main:focus-visible in globals.css. MainFocus keeps
          that focus when the page swaps its loading view for the loaded one, or hydration re-creates the subtree. */}
      <main id="main" tabIndex={-1} className="flex-1 min-w-0 overflow-auto max-md:peer-checked:hidden">
        <Suspense fallback={
          <div id={OPENING_ID} className="p-4 sm:p-8" role="status">
            <p className="text-sm font-medium">Opening your workspace…</p>
            <WorkspaceReloadHint />
            {/* #1463: reloads once if the streamed page never arrives, then shows a Reload button (lib/stall-recovery.ts) */}
            <script dangerouslySetInnerHTML={{ __html: STALL_WATCH_INLINE }} />
          </div>
        }>
          <AuthGate>{children}</AuthGate>
        </Suspense>
      </main>
      <MainFocus />
      {/* #1463: client-side waits (a held soft navigation, a client-rendered fallback): same one-recovery-then-Reload rule */}
      <StallWatch />
    </div>
  )
}
