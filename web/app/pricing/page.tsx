import Link from 'next/link'

// Proper pricing page - Pancake-style with clear tiers
export default function Pricing() {
  return (
    <div className="min-h-screen bg-white">
      {/* Header */}
      <header className="border-b border-gray-100">
        <div className="max-w-6xl mx-auto px-6 py-4 flex items-center justify-between">
          <Link href="/" className="text-xl font-extrabold tracking-tight">
            dazl<span className="text-pink-500">.</span>
          </Link>
          <nav className="flex items-center gap-6">
            <Link href="/#product" className="text-sm text-gray-600 hover:text-black">Product</Link>
            <Link href="/#how" className="text-sm text-gray-600 hover:text-black">How it works</Link>
            <Link href="/pricing" className="text-sm font-medium">Pricing</Link>
            <Link href="/sign-in" className="text-sm text-gray-600 hover:text-black">Sign in</Link>
            <Link href="/sign-up" className="px-4 py-2 bg-black text-white text-sm font-medium rounded-full hover:bg-gray-800">
              Start free
            </Link>
          </nav>
        </div>
      </header>

      {/* Hero */}
      <section className="pt-20 pb-12 text-center">
        <h1 className="text-5xl font-bold tracking-tight mb-4">
          Simple pricing. Start free.
        </h1>
        <p className="text-xl text-gray-600 max-w-2xl mx-auto">
          Find your first leads without paying anything. Upgrade when you&apos;re ready to scale.
        </p>
      </section>

      {/* Pricing cards */}
      <section className="max-w-5xl mx-auto px-6 pb-24">
        <div className="grid md:grid-cols-2 gap-8">
          {/* Free tier */}
          <div className="border border-gray-200 rounded-2xl p-8">
            <div className="mb-6">
              <span className="inline-block px-3 py-1 bg-gray-100 text-gray-700 text-xs font-medium rounded-full mb-4">
                Free forever
              </span>
              <h2 className="text-2xl font-bold mb-2">Starter</h2>
              <p className="text-gray-600">Perfect for trying Dazl and finding your first leads.</p>
            </div>
            
            <div className="mb-8">
              <span className="text-4xl font-bold">$0</span>
              <span className="text-gray-500">/month</span>
            </div>

            <ul className="space-y-3 mb-8">
              <li className="flex items-start gap-3">
                <svg className="w-5 h-5 text-green-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span>5 searches per month</span>
              </li>
              <li className="flex items-start gap-3">
                <svg className="w-5 h-5 text-green-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span>Up to 20 leads per search</span>
              </li>
              <li className="flex items-start gap-3">
                <svg className="w-5 h-5 text-green-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span>Company research & signals</span>
              </li>
              <li className="flex items-start gap-3">
                <svg className="w-5 h-5 text-green-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span>Contact info lookup</span>
              </li>
              <li className="flex items-start gap-3">
                <svg className="w-5 h-5 text-green-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span>CSV export</span>
              </li>
            </ul>

            <Link href="/sign-up" className="block w-full text-center px-6 py-3 border-2 border-black text-black font-medium rounded-full hover:bg-gray-50">
              Start free
            </Link>
          </div>

          {/* Pro tier */}
          <div className="border-2 border-black rounded-2xl p-8 relative">
            <div className="absolute -top-3 left-8">
              <span className="inline-block px-3 py-1 bg-black text-white text-xs font-medium rounded-full">
                Most popular
              </span>
            </div>
            
            <div className="mb-6">
              <h2 className="text-2xl font-bold mb-2">Pro</h2>
              <p className="text-gray-600">For businesses ready to find customers at scale.</p>
            </div>
            
            <div className="mb-8">
              <span className="text-4xl font-bold">$49</span>
              <span className="text-gray-500">/month</span>
            </div>

            <ul className="space-y-3 mb-8">
              <li className="flex items-start gap-3">
                <svg className="w-5 h-5 text-green-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span><strong>Unlimited</strong> searches</span>
              </li>
              <li className="flex items-start gap-3">
                <svg className="w-5 h-5 text-green-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span><strong>Unlimited</strong> leads</span>
              </li>
              <li className="flex items-start gap-3">
                <svg className="w-5 h-5 text-green-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span>Scheduled searches (daily/weekly)</span>
              </li>
              <li className="flex items-start gap-3">
                <svg className="w-5 h-5 text-green-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span>Gmail integration for outreach</span>
              </li>
              <li className="flex items-start gap-3">
                <svg className="w-5 h-5 text-green-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span>LinkedIn extension</span>
              </li>
              <li className="flex items-start gap-3">
                <svg className="w-5 h-5 text-green-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span>Reply tracking</span>
              </li>
              <li className="flex items-start gap-3">
                <svg className="w-5 h-5 text-green-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span>Priority support</span>
              </li>
            </ul>

            <Link href="/sign-up?plan=pro" className="block w-full text-center px-6 py-3 bg-black text-white font-medium rounded-full hover:bg-gray-800">
              Start 14-day free trial
            </Link>
            <p className="text-center text-sm text-gray-500 mt-3">No credit card required</p>
          </div>
        </div>

        {/* FAQ */}
        <div className="mt-24 max-w-2xl mx-auto">
          <h2 className="text-2xl font-bold text-center mb-12">Questions?</h2>
          <div className="space-y-6">
            <details className="group">
              <summary className="flex justify-between items-center cursor-pointer py-4 border-b border-gray-200">
                <span className="font-medium">What counts as a search?</span>
                <span className="text-gray-400 group-open:rotate-180 transition-transform">↓</span>
              </summary>
              <p className="py-4 text-gray-600">
                A search is when you describe what you&apos;re looking for and Dazl finds matching companies. Each search can return multiple leads. Viewing, filtering, or exporting leads doesn&apos;t count as additional searches.
              </p>
            </details>
            <details className="group">
              <summary className="flex justify-between items-center cursor-pointer py-4 border-b border-gray-200">
                <span className="font-medium">Can I cancel anytime?</span>
                <span className="text-gray-400 group-open:rotate-180 transition-transform">↓</span>
              </summary>
              <p className="py-4 text-gray-600">
                Yes. Cancel your Pro subscription at any time. You&apos;ll keep access until the end of your billing period, then you&apos;ll move to the free Starter plan.
              </p>
            </details>
            <details className="group">
              <summary className="flex justify-between items-center cursor-pointer py-4 border-b border-gray-200">
                <span className="font-medium">Do you offer refunds?</span>
                <span className="text-gray-400 group-open:rotate-180 transition-transform">↓</span>
              </summary>
              <p className="py-4 text-gray-600">
                If you&apos;re not satisfied within the first 14 days of your Pro subscription, we&apos;ll refund your payment in full. No questions asked.
              </p>
            </details>
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-gray-100 py-12">
        <div className="max-w-6xl mx-auto px-6 flex items-center justify-between">
          <Link href="/" className="text-lg font-extrabold tracking-tight">
            dazl<span className="text-pink-500">.</span>
          </Link>
          <div className="flex items-center gap-6 text-sm text-gray-600">
            <Link href="/privacy" className="hover:text-black">Privacy</Link>
            <Link href="/terms" className="hover:text-black">Terms</Link>
            <Link href="/contact" className="hover:text-black">Contact</Link>
          </div>
        </div>
      </footer>
    </div>
  )
}
