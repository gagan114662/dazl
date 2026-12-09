import HomeResultsPanel from './home-results'
import NewSearchLink from './new-search-link'

// Jobs-style home: One action, one metric, done.
// No stats tiles, no setup details, no feature discovery.
// The search is the product.
export default function AppHome() {
  return (
    <div className="p-6 sm:p-10 max-w-2xl mx-auto">
      {/* Hero - one clear action */}
      <div className="text-center mb-10">
        <h1 className="text-3xl sm:text-4xl font-bold tracking-tight mb-3">Find your next customer</h1>
        <p className="text-[var(--ink-2)] text-base sm:text-lg mb-6 max-w-md mx-auto">
          Describe what you sell. We&apos;ll find businesses ready to buy.
        </p>
        <NewSearchLink className="inline-flex items-center gap-2 px-6 py-3 bg-black text-white rounded-full font-semibold hover:bg-black/80 transition" />
      </div>
      
      {/* Results - only what matters */}
      <HomeResultsPanel />
    </div>
  )
}
