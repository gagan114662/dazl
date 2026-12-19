// #1672: the Content-Security-Policy of a signed-in /app page, sent by proxy.ts. (Every other page gets the static policy in
// next.config.ts: those pages are prerendered, and a nonce needs a request.)
//
// An /app page is rendered per request, so its scripts can carry a nonce: proxy.ts makes one per request, puts this policy on the
// request it forwards (Next reads the nonce from there and writes it on every inline script it renders for that request) and on
// the response. No 'unsafe-inline' and no 'unsafe-eval' for scripts.
//
// The page still starts with a shell that was prerendered at build time, with no request and so no nonce. Its script FILES are
// the app's own ('self'; that is why there is no 'strict-dynamic', which would switch 'self' off). Its inline scripts are exactly
// three, each with fixed text, allowed by hash:
// - the chunk-load recovery script in <head> (app/layout.tsx, lib/chunk-recovery.ts),
// - the stall watch inside "Opening your workspace…" (app/app/layout.tsx, lib/stall-recovery.ts),
// - React's own one-line shell-time script, written whenever a shell still has parts to stream.
// The first two are serialized functions, so their text is whatever the build made of them; the hash is taken here from the same
// functions in the same build. test/smoke/csp.smoke.mjs holds the pages a build really serves to this list: an inline script
// with neither the nonce nor one of these hashes fails it.
import { createHash, randomBytes } from 'node:crypto'
import { chunkRecoveryScript } from './chunk-recovery.ts'
import { stallWatchScript } from './stall-recovery.ts'

// What React writes into a prerendered shell that has more to stream (react-dom-server shellTimeRuntimeScript).
const REACT_SHELL_TIME_SCRIPT = 'requestAnimationFrame(function(){$RT=performance.now()});'

let shellHashes: string | undefined
function shellScriptHashes(): string {
  shellHashes ??= [chunkRecoveryScript(process.env.NEXT_PUBLIC_DAZL_BUILD || ''), stallWatchScript(), REACT_SHELL_TIME_SCRIPT]
    .map(text => `'sha256-${createHash('sha256').update(text).digest('base64')}'`).join(' ')
  return shellHashes
}

// 128 random bits, base64: new for every request.
export const newCspNonce = (): string => randomBytes(16).toString('base64')

// Style attributes stay allowed (the app and its two recovery notices set them); an inline <style> element needs the nonce.
// Everything but the script and style lines is the same as the static policy in next.config.ts (test/csp-1672.test.ts).
export function appContentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' ${shellScriptHashes()}`,
    "style-src 'self' 'unsafe-inline'",
    `style-src-elem 'self' 'nonce-${nonce}'`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ')
}

// `next dev` only: React's development build evaluates code and the dev overlay writes its own inline scripts and styles, so
// development keeps the policy the app had before #1672. Never used by a production build.
export const DEV_CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"

// The proxy's own 503 retry page: plain HTML with style attributes and a link. Nothing loads and nothing runs.
export const STATIC_NOTICE_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
