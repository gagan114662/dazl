import PlanPanel from './plan-panel'
import SearchesPanel from './searches-panel'
import { proSearchOffer } from '@/lib/billing/trial-budget'
import AdvancedPanel from './advanced-panel'
import LinkedInExtensionPanel from './linkedin-extension-panel'
import GmailPanel from './gmail-panel'
import SmtpForm from './email/smtp-form'
import AutopilotPanel from './autopilot-panel'
import RepliesPanel from './replies-panel'
import CrmPanel from './crm-panel'
import CalcomPanel from './calcom-panel'
import EnrichmentPanel from './enrichment-panel'
import CompetitorsPanel from './competitors-panel'
import MemoryPanel from './memory-panel'
import SearchMemoryPanel from './search-memory-panel'
import UsagePanel from './usage-panel'
import LifecyclePanel from './lifecycle-panel'
import TeamPanel from './team-panel'
import SessionsPanel from './sessions-panel'
import ReauthGate from './reauth-gate'
import AccountPanel from './account-panel'
import SearchMarketPanel from './search-market-panel'
import AuditPanel from './audit-panel'
import SellsPanel from './sells-panel'
import ConnectionsPanel from './connections-panel'
import OpenOnHash from './open-on-hash'
import { Suspense } from 'react'
import { connection } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { can } from '@/lib/workspaces'
import { billingAvailable } from '@/lib/beta'
import { hermesMemoryEnabled } from '@/lib/hermes/memory'

// cacheComponents: the session read is request-time data, so it sits inside its own Suspense boundary (same pattern as
// the claimed preview page).
export default function Settings() {
  return <Suspense fallback={null}><SettingsBody /></Suspense>
}

async function SettingsBody() {
  // the audit trail is for owners and admins; nobody else's page load asks for it (a refused read is a recorded event)
  await connection() // #988: the session check reads the clock; request time first, so the prerender never sees Date.now()
  const user = await requireUser()
  const canConfigure = user ? can(user.role, 'configure') : false
  // Three sections and nothing else on the surface (owner decision 2026-12-12): Plan, Account, Connect your email. Everything
  // that used to be its own tab is still here, inside the closed group of the section it belongs to.
  return (
    <div className="p-4 sm:p-8 max-w-2xl [overflow-wrap:anywhere]" data-testid="settings-page">
      <h1 className="text-3xl font-bold tracking-tight mb-6">Settings</h1>
      <OpenOnHash />
      <ReauthGate />
      <section id="plan" className="scroll-mt-6 mb-10" aria-labelledby="h-plan">
        <h2 id="h-plan" className="text-xl font-bold mb-3">Plan</h2>
        <PlanPanel billingAvailable={billingAvailable()} searchOffer={proSearchOffer()} />
        <details className="drawer card mb-4" data-testid="settings-more-plan">
          <summary>What used your searches this month</summary>
          <div className="px-5 pb-5 pt-4 border-t border-[var(--line)]">
            <div id="searches" className="scroll-mt-6"><SearchesPanel /></div>
          </div>
        </details>
        <p className="text-sm"><a className="underline underline-offset-4 inline-flex items-center min-h-11" href="/app/billing" data-testid="plans-link">See plans and pricing</a></p>
      </section>
      <section id="account" className="scroll-mt-6 mb-10" aria-labelledby="h-account">
        <h2 id="h-account" className="text-xl font-bold mb-3">Account</h2>
        <SellsPanel />
        <AccountPanel />
        <details className="drawer card mb-4" data-testid="settings-more-account">
          <summary>Team, devices, search region and data</summary>
          <div className="px-5 pb-5 pt-4 border-t border-[var(--line)]">
            <div id="team" className="scroll-mt-6"><TeamPanel /></div>
            <div id="devices" className="scroll-mt-6"><SessionsPanel /></div>
            <SearchMarketPanel />
            <LifecyclePanel />
            {user && can(user.role, 'members') && <AuditPanel />}
          </div>
        </details>
        <details className="drawer card mb-4" data-testid="settings-more-tools">
          <summary>Business profile, recurring searches and integrations</summary>
          <div className="px-5 pb-5 pt-4 border-t border-[var(--line)]">
            <p className="text-sm" data-testid="business-link"><a className="underline underline-offset-4 inline-flex items-center min-h-11" href="/app/business">Edit your business profile</a></p>
            <p className="text-sm mb-4" data-testid="plays-link"><a className="underline underline-offset-4 inline-flex items-center min-h-11" href="/app/plays">Pause, resume or delete recurring searches</a></p>
            <div id="memory" className="scroll-mt-6"><MemoryPanel /></div>
            {hermesMemoryEnabled() && <div id="search-memory" className="scroll-mt-6"><SearchMemoryPanel /></div>}
            <CompetitorsPanel />
            <UsagePanel />
            <LinkedInExtensionPanel />
            <div id="social" className="scroll-mt-6"><AdvancedPanel /></div>
            {user && <ConnectionsPanel tenantId={user.tenantId} canReconnect={canConfigure} />}
            <div id="crm" className="scroll-mt-6"><CrmPanel key={user?.tenantId} canReconnect={canConfigure} /></div>
            <div id="calendar" className="scroll-mt-6"><CalcomPanel /></div>
            <div id="enrichment" className="scroll-mt-6"><EnrichmentPanel /></div>
          </div>
        </details>
      </section>
      <section id="gmail" className="scroll-mt-6 mb-10" aria-labelledby="h-email">
        <h2 id="h-email" className="text-xl font-bold mb-3">Connect your email</h2>
        {canConfigure && <SmtpForm />}
        <GmailPanel />
        <details className="drawer card mb-4" data-testid="settings-more-email">
          <summary>Replies and follow-ups</summary>
          <div className="px-5 pb-5 pt-4 border-t border-[var(--line)]">
            <div id="replies" className="scroll-mt-6"><RepliesPanel /></div>
            {/* the panel decides for itself: hidden while autopilot is unavailable, unless it is on and needs an off switch */}
            <div id="autopilot" className="scroll-mt-6"><AutopilotPanel /></div>
          </div>
        </details>
      </section>
    </div>
  )
}
