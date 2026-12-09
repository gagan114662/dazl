import PlanPanel from './plan-panel'
import AdvancedPanel from './advanced-panel'
import LinkedInExtensionPanel from './linkedin-extension-panel'
import GmailPanel from './gmail-panel'
import AutopilotPanel from './autopilot-panel'
import RepliesPanel from './replies-panel'
import CrmPanel from './crm-panel'
import CalcomPanel from './calcom-panel'
import EnrichmentPanel from './enrichment-panel'
import CompetitorsPanel from './competitors-panel'
import MemoryPanel from './memory-panel'
import UsagePanel from './usage-panel'
import LifecyclePanel from './lifecycle-panel'
import TeamPanel from './team-panel'
import SessionsPanel from './sessions-panel'
import ReauthGate from './reauth-gate'
import AccountPanel from './account-panel'
import SearchMarketPanel from './search-market-panel'
import AuditPanel from './audit-panel'
import { Suspense } from 'react'
import { connection } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { can } from '@/lib/workspaces'
import { billingAvailable } from '@/lib/beta'
import { autopilotAvailable } from '@/lib/outreach/autopilot'

// Jobs-style: 3 tabs max. Everything else is accessible but not prominent.
const SECTIONS: [string, string][] = [
  ['plan', 'Plan'],
  ['account', 'Account'],
  ['connected', 'Connected apps'],
]

export default function Settings() {
  return <Suspense fallback={null}><SettingsBody /></Suspense>
}

async function SettingsBody() {
  await connection()
  const user = await requireUser()
  return (
    <div className="p-6 sm:p-8 max-w-2xl">
      <h1 className="text-2xl font-semibold tracking-tight mb-1">Settings</h1>
      <p className="text-[var(--ink-2)] text-sm mb-6">Your plan and connected apps.</p>
      
      <nav aria-label="Settings sections" className="flex gap-6 mb-8 border-b border-[var(--line)]">
        {SECTIONS.map(([id, label]) => (
          <a key={id} href={`#${id}`} className="pb-3 text-sm font-medium text-[var(--ink-2)] hover:text-[var(--ink)] border-b-2 border-transparent hover:border-[var(--ink)] -mb-px transition">
            {label}
          </a>
        ))}
      </nav>
      
      <ReauthGate />
      
      {/* Plan section */}
      <section id="plan" className="scroll-mt-6 mb-8">
        <PlanPanel billingAvailable={billingAvailable()} />
      </section>
      
      {/* Account section - combines account, team, devices */}
      <section id="account" className="scroll-mt-6 mb-8">
        <h2 className="text-lg font-semibold mb-4">Account</h2>
        <AccountPanel />
        <SearchMarketPanel />
        <details className="mt-4">
          <summary className="text-sm text-[var(--ink-2)] cursor-pointer hover:text-[var(--ink)]">Team & devices</summary>
          <div className="mt-4 pl-4 border-l-2 border-[var(--line)]">
            <TeamPanel />
            <SessionsPanel />
          </div>
        </details>
        <details className="mt-4">
          <summary className="text-sm text-[var(--ink-2)] cursor-pointer hover:text-[var(--ink)]">Business profile</summary>
          <div className="mt-4 pl-4 border-l-2 border-[var(--line)]">
            <div id="memory" className="scroll-mt-6"><MemoryPanel /></div>
            <CompetitorsPanel />
          </div>
        </details>
      </section>
      
      {/* Connected apps section - combines all connectors */}
      <section id="connected" className="scroll-mt-6 mb-8">
        <h2 className="text-lg font-semibold mb-4">Connected apps</h2>
        <GmailPanel />
        <LinkedInExtensionPanel />
        <div id="crm" className="scroll-mt-6"><CrmPanel /></div>
        {autopilotAvailable() && <AutopilotPanel />}
        <details className="mt-4">
          <summary className="text-sm text-[var(--ink-2)] cursor-pointer hover:text-[var(--ink)]">Advanced</summary>
          <div className="mt-4 pl-4 border-l-2 border-[var(--line)]">
            <RepliesPanel />
            <EnrichmentPanel />
            <CalcomPanel />
            <AdvancedPanel />
          </div>
        </details>
      </section>
      
      {/* Hidden sections - accessible but not in nav */}
      <UsagePanel />
      <LifecyclePanel />
      {user && can(user.role, 'members') && <AuditPanel />}
    </div>
  )
}
