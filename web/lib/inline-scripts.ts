// #1672: the two inline scripts the layouts write, each as ONE string. The layout emits the string verbatim and lib/csp.ts takes
// its sha256 for the /app Content-Security-Policy, so what is emitted and what is listed cannot differ. Server only (the layouts
// and the proxy); the functions' text comes from lib/inline-scripts.generated.ts.
import { chunkRecoveryScript } from './chunk-recovery.ts'
import { stallWatchScript } from './stall-recovery.ts'

// In <head> on every page (app/layout.tsx). The build ID is fixed at build time (next.config.ts env).
export const CHUNK_RECOVERY_INLINE: string = chunkRecoveryScript(process.env.NEXT_PUBLIC_DAZL_BUILD || '')
// Inside "Opening your workspace…" on /app pages (app/app/layout.tsx).
export const STALL_WATCH_INLINE: string = stallWatchScript()
