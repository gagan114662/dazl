import type { NextRequest, NextResponse } from 'next/server'

// A confirmation email may open in another tab. Carry only a short-lived page
// choice through sign-in. Stripe and /api/usage still decide the actual plan.
const COOKIE = 'dazl_billing_return'
const options = { path: '/api/auth', httpOnly: true, secure: true, sameSite: 'lax' as const }
const pages = {
  billing: '/app/billing',
  billing_success: '/app/settings?billing=success',
  billing_cancelled: '/app/settings?billing=cancelled',
} as const
type Page = keyof typeof pages

export function billingPage(value: unknown): string | undefined {
  return typeof value === 'string' && Object.hasOwn(pages, value) ? pages[value as Page] : undefined
}

export function rememberBillingPage(req: NextRequest, response: NextResponse): void {
  // The pricing links and Stripe returns are full navigations. A speculative
  // fetch of a pricing link must never affect an unrelated sign-in.
  const dest = req.headers.get('sec-fetch-dest')
  if (req.method !== 'GET' || (dest && dest !== 'document') || req.headers.has('rsc') ||
      req.headers.has('next-router-prefetch') || /prefetch/i.test([req.headers.get('purpose'), req.headers.get('sec-purpose')].join(' '))) return
  const { pathname, searchParams } = req.nextUrl
  const status = searchParams.get('billing')
  const page = pathname === '/app/billing' ? 'billing'
    : pathname === '/app/settings' && (status === 'success' || status === 'cancelled') ? `billing_${status}` : null
  if (!page) return
  response.cookies.set(COOKIE, page, { ...options, maxAge: 600 })
  response.headers.set('cache-control', 'no-store')
}

export function billingIntent(req: NextRequest) {
  const resume = req.cookies.get(COOKIE)?.value
  return billingPage(resume) ? { resume } : {}
}

// Only a completed sign-in consumes the page. Retain it across an invalid
// password, pending email verification, or a failed Google attempt.
export function clearBillingIntent(req: NextRequest, response: NextResponse): NextResponse {
  if (req.cookies.has(COOKIE)) response.cookies.set(COOKIE, '', { ...options, maxAge: 0 })
  return response
}
