import HomeResultsPanel from './home-results'
import Readiness from './readiness'
import NewSearchLink from './new-search-link'
import Journey from './journey'
import ReadyCard from './ready-card'
import FeatureDiscovery from './feature-discovery'

// Jobs-style home: Focus on ONE action. The search is the product.
// Stats and details only appear when there's something worth showing.
// New users see: "Find your next customer" with a big, inviting CTA.
export default function AppHome() {
  return (
    <div className="p-4 sm:p-8 max-w-4xl mx-auto">
      {/* Hero section - the ONE thing you can do */}
      <div className="text-center mb-8">
        <h1 className="text-4xl font-bold tracking-tight mb-3">Find your next customer</h1>
        <p className="text-[var(--ink-2)] text-lg mb-6 max-w-xl mx-auto">
          Tell us what you sell. We&apos;ll find businesses with a dated, public reason to buy — and the person to contact.
        </p>
        <NewSearchLink className="inline-flex items-center gap-2 px-6 py-3 bg-black text-white rounded-full font-semibold text-lg hover:bg-black/80 transition" />
      </div>
      
      {/* Results section - only meaningful content */}
      <HomeResultsPanel />
      
      {/* Ready leads get prominence */}
      <ReadyCard />
      
      {/* Journey context - keep this for returning users */}
      <Journey />
      
      {/* Setup details stay collapsed - power users can expand */}
      <details className="drawer card mt-4" data-testid="setup-details">
        <summary>
          <span className="flex items-center gap-2">Setup details</span>
          <span className="ml-auto text-xs font-normal text-[var(--ink-3)] hidden sm:inline">AI key, sources, Gmail, sender</span>
        </summary>
        <div className="px-5 pb-5 pt-4 border-t border-[var(--line)]">
          <Readiness />
          <FeatureDiscovery />
        </div>
      </details>
    </div>
  )
}
