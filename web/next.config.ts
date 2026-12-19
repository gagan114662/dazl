import type { NextConfig } from "next";
import { readFileSync } from "node:fs";
import path from "node:path";

// Version-skew protection: tag each build with its commit (written by `prebuild` into .build-commit) so a tab from
// an older deploy hard-reloads instead of requesting chunks the new build no longer has.
function buildCommit(): string | undefined {
  try { return readFileSync(path.join(process.cwd(), ".build-commit"), "utf8").trim().slice(0, 40) || undefined } catch { return undefined }
}

// A hashed font file name: <family>.<start of its sha256>.woff2 (path-to-regexp syntax, for headers() below).
const FONT_FILE_PATTERN = '[a-z0-9-]+\\.[0-9a-f]+\\.woff2'
const securityHeaders = [
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
]

// #1672. Two enforced policies, one per page.
// - Signed-in /app pages keep the policy every page had before (LEGACY). proxy.ts adds a per-request nonce policy for them as
//   Content-Security-Policy-Report-Only (lib/csp.ts); once its reports are clean it is enforced on top of this one, which
//   stays for the /app paths that are not page routes (the prerendered not-found document).
// - Every other page is prerendered, and a nonce needs a request, so scripts keep 'unsafe-inline': the framework's inline
//   scripts in a prerendered page differ per page and per build. Tightened without a nonce: an inline <style> element is refused
//   (style-src-elem; the app ships stylesheets only, and style attributes stay allowed), and so are plugins (object-src).
//   style-src stays as the fallback for a browser that does not know the -elem/-attr pair.
// `next dev` keeps LEGACY everywhere: its overlay writes inline <style> elements.
const LEGACY_CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
const PUBLIC_CONTENT_SECURITY_POLICY = process.env.NODE_ENV === 'development' ? LEGACY_CONTENT_SECURITY_POLICY
  : "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; style-src-elem 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
// Every path except /app and /app/... (path-to-regexp syntax, for headers() below).
const NOT_APP_PAGES = '/((?!app(?:/|$)).*)'

// The staging build alone registers route.staging.ts as an App Router handler.
const nextConfig: NextConfig = {
  pageExtensions: [...(process.env.DAZL_ENV === 'staging' ? ['staging.ts'] : []), 'tsx', 'ts', 'jsx', 'js'],
  poweredByHeader: false,
  deploymentId: process.env.NEXT_DEPLOYMENT_ID || buildCommit(),
  // The same ID for the chunk-load recovery guard, which is scoped to the build (lib/chunk-recovery.ts).
  env: { NEXT_PUBLIC_DAZL_BUILD: process.env.NEXT_DEPLOYMENT_ID || buildCommit() || '', NEXT_PUBLIC_DAZL_STAGING: process.env.DAZL_ENV === 'staging' ? '1' : '' },
  cacheComponents: true,
  partialPrefetching: true,
  // #1929: legacy auth aliases redirect at the routing layer (308). The page-level permanentRedirect
  // approach (#1763) serves HTTP 200 under cacheComponents even on dynamic renders (proof run
  // 45811853159), so these answer before any rendering. Next preserves the query string on them.
  async redirects() {
    return [
      { source: '/login', destination: '/sign-in', permanent: true },
      { source: '/signin', destination: '/sign-in', permanent: true },
      { source: '/signup', destination: '/sign-up', permanent: true },
      { source: '/register', destination: '/sign-up', permanent: true },
      { source: '/app/search', destination: '/app#new-search', permanent: false },
      { source: '/app/plays/new', destination: '/app#new-search', permanent: false },
    ]
  },
  async headers() {
    // staging (DAZL_ENV=staging, lib/staging.ts) is never indexed
    const staging = process.env.DAZL_ENV === 'staging' ? [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }] : []
    // The self-hosted font files (public/fonts) carry the start of their sha256 in the file name, so a changed font is a
    // new address and a year's immutable cache is safe. Only those names get it (FONT_FILE_PATTERN); the licence files
    // beside them have fixed names and are cached for an hour. Listed after the catch-all so these Cache-Control
    // values are the ones sent. test/one-look-tokens-qa46.test.ts holds every font file to the pattern.
    const fonts = [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }]
    const fontLicences = [{ key: 'Cache-Control', value: 'public, max-age=3600' }]
    return [
      { source: '/:path*', headers: [...securityHeaders, ...staging] },
      { source: NOT_APP_PAGES, headers: [{ key: 'Content-Security-Policy', value: PUBLIC_CONTENT_SECURITY_POLICY }] },
      { source: '/app/:path*', headers: [{ key: 'Content-Security-Policy', value: LEGACY_CONTENT_SECURITY_POLICY }] },
      { source: `/fonts/:file(${FONT_FILE_PATTERN})`, headers: fonts },
      { source: '/fonts/:file([A-Za-z-]+\\.txt)', headers: fontLicences },
    ]
  },
  turbopack: {
    rules: {
      '**/next/dist/client/react-client-callbacks/on-recoverable-error.js': {
        loaders: ['./scripts/next-recoverable-error-loader.cjs'],
        as: '*.js',
      },
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
