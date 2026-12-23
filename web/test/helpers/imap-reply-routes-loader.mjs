import { resolve as tenantResolve } from './tenant-route-loader.mjs'

const monitor = new URL('../../lib/email/imap-monitor.ts', import.meta.url).href
const runtime = new URL('./imap-reply-routes-runtime.mts', import.meta.url).href
const withWire = `data:text/javascript,${encodeURIComponent(`export { syncWithWire as syncMailboxReplies } from ${JSON.stringify(runtime)}; export { syncImapReplies } from ${JSON.stringify(monitor)}`)}`

export async function resolve(specifier, context, nextResolve) {
  const resolved = await tenantResolve(specifier, context, nextResolve)
  if (resolved.url === monitor && context.parentURL !== runtime && context.parentURL !== withWire) return { url: withWire, shortCircuit: true }
  return resolved
}
