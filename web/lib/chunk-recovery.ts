// Bounded recovery from JavaScript/CSS chunks that cannot be loaded (for example a tab from an older deploy, or a page
// whose chunk is missing on the server). Installed as an inline <head> script by the root layout, so it is already
// listening while the page's own chunks load: a failed <script> fires a non-bubbling error that only a capture-phase
// listener sees, and if a page chunk is missing React may never hydrate, so a React effect would never run.
//
// Policy: at most ONE automatic reload per build in this browser tab. The guard key is the build ID, written to
// sessionStorage (and read back) before reloading; nothing clears it - no timer, no clean-load reset. After that one
// reload, or when the guard cannot be stored, or when the user has typed on the page, a plain "dazl was updated"
// notice with a Reload button is shown instead. A reload is a GET of the current page: it never resubmits a send, scan,
// draft or other write, which only happen on an explicit button press.
//
// The function must stay self-contained (no imports, no outer references): its text is emitted as an inline script.
// After editing it, regenerate that text: node --experimental-strip-types --no-warnings scripts/gen-inline-scripts.mts
import { CHUNK_RECOVERY_FN } from './inline-scripts.generated.ts'
/* eslint-disable @typescript-eslint/no-explicit-any */
export function installChunkRecovery(w: any, buildId: string): void {
  const CHUNK = /ChunkLoadError|Loading chunk [^ ]+ failed|Failed to load chunk|Loading CSS chunk/i
  const key = 'dazl-chunk-reload:' + (buildId || 'unknown')
  let typed = false
  let done = false
  let lastFailure = ''
  let checkRoute: (() => void) | undefined
  function notify() {
    if (done) return
    done = true
    const show = () => {
      const d = w.document
      const box = d.createElement('div')
      box.setAttribute('role', 'alert')
      box.setAttribute('style', 'position:fixed;left:16px;right:16px;bottom:16px;max-width:420px;margin-left:auto;z-index:2147483647;background:#fff;color:#111;border:1px solid #111;padding:16px;font:14px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.15)')
      const title = d.createElement('p'); title.setAttribute('style', 'margin:0;font-weight:600'); title.textContent = 'dazl was updated'
      const body = d.createElement('p'); body.setAttribute('style', 'margin:4px 0 12px;color:#555'); body.textContent = 'Part of this page could not load. Copy anything you typed, then reload to get the current version.'
      const btn = d.createElement('button'); btn.type = 'button'; btn.textContent = 'Reload'
      btn.setAttribute('style', 'background:#111;color:#fff;border:0;padding:8px 14px;font:inherit;cursor:pointer')
      btn.addEventListener('click', () => w.location.reload())
      box.appendChild(title); box.appendChild(body); box.appendChild(btn); d.body.appendChild(box)
      // A missing route bundle can also prevent React's error boundary from
      // mounting. Give it time first. Never replace a page, form or draft.
      if (typeof w.setTimeout === 'function') {
        // Next keeps the previous route in a React Activity. Its root is hidden
        // with display:none!important, but its inputs still match DOM queries.
        // Ignore only that hidden subtree and the fallback's own controls.
        const hasControls = (main: HTMLElement, panel?: HTMLElement) => {
          const controls = main.querySelectorAll('form,input,textarea,select,button,[contenteditable],[role="alert"]')
          return Array.from(controls).some(control => {
            if (panel?.contains(control)) return false
            for (let parent = control.parentElement; parent && parent !== main; parent = parent.parentElement) {
              if (parent.style.display === 'none' && parent.style.getPropertyPriority('display') === 'important') return false
            }
            return true
          })
        }
        let generation = 0
        let queued = false
        checkRoute = () => {
          ++generation
          if (queued) return
          queued = true
          // The initial notice belongs to the failed page. Subsequent errors may precede
          // the router committing a destination, so read its path when the timer runs.
          let path: string | undefined = generation === 1 ? w.location.pathname : undefined
          let current = 0
          // A pending route can still show the previous screen at the first check,
          // then clear it. Re-read the current main for a bounded transition window.
          let remaining = 10
          const check = () => {
            if (!current) {
              queued = false
              lastFailure = ''
              current = generation
              if (current > 1) path = w.location.pathname
            }
            if (current !== generation || path !== w.location.pathname || !box.isConnected) return
            const main = d.querySelector('main')
            if (!main || main.innerText.trim() || hasControls(main)) {
              if (remaining-- > 0) w.setTimeout(check, 500)
              return
            }
            const panel = d.createElement('section')
            panel.setAttribute('role', 'alert')
            panel.setAttribute('style', 'margin:32px auto;padding:20px;max-width:480px;font:16px/1.5 system-ui,sans-serif')
            const message = d.createElement('p')
            message.textContent = 'dazl was updated. This page could not open. Copy any unsaved work before reloading.'
            const reload = d.createElement('button')
            reload.type = 'button'
            reload.textContent = 'Reload'
            reload.setAttribute('style', 'padding:10px 18px;border:1px solid currentColor;border-radius:8px;cursor:pointer')
            reload.addEventListener('click', () => w.location.reload())
            panel.appendChild(message)
            panel.appendChild(reload)
            main.appendChild(panel)
            // Remove only our fallback if a late render supplies the page.
            if (w.MutationObserver) {
              const observer = new w.MutationObserver(() => {
                if (panel.isConnected && path === w.location.pathname && main.innerText.trim() === panel.innerText.trim()
                  && !hasControls(main, panel)) return
                observer.disconnect()
                panel.remove()
              })
              observer.observe(main, { childList: true, subtree: true, characterData: true, attributeFilter: ['style'] })
            }
          }
          w.setTimeout(check, 1200)
        }
        checkRoute()
      }
      // #1116: the notice is fixed to the bottom of the window; on a phone it sat on top of the page's own submit button
      // (sign-up at 390px), which then could not be pressed. Leave room under the page so everything can scroll clear of it.
      try { d.body.style.paddingBottom = (box.offsetHeight + 32) + 'px' } catch { /* the notice still shows */ }
    }
    if (w.document.body) show(); else w.document.addEventListener('DOMContentLoaded', show)
  }
  function recover(failure: string) {
    const keyForRoute = w.location.pathname + '\n' + failure
    if (lastFailure === keyForRoute) return
    lastFailure = keyForRoute
    // A failed asset can show the notice before client navigation commits.
    // Only a fresh failure can arm a check on the destination. Never reload twice.
    if (done) { checkRoute?.(); return }
    if (typed) return notify()
    try {
      const s = w.sessionStorage
      if (!s || s.getItem(key)) return notify()
      s.setItem(key, JSON.stringify({ path: w.location.pathname, at: Date.now() }))
      if (!s.getItem(key)) return notify() // storage that drops writes must not allow a reload loop
    } catch {
      return notify()
    }
    done = true
    w.location.reload()
  }
  const isChunk = (r: any) => !!r && CHUNK.test(String(r.name || '') + ' ' + String(r.message || (typeof r === 'string' ? r : '')))
  w.document.addEventListener('input', () => { typed = true }, true)
  w.addEventListener('error', (e: any) => {
    const t = e.target
    if (t && t !== w && (t.tagName === 'SCRIPT' || t.tagName === 'LINK')) {
      const url = String(t.src || t.href || '')
      // Own build assets only; a failed prefetch of another page is not this page breaking.
      if (url.indexOf('/_next/static/') !== -1 && /\.(js|css)(\?|$)/.test(url) && t.rel !== 'prefetch') recover(url)
      return
    }
    if (isChunk(e.error) || isChunk(e.message)) recover(String(e.error?.message || e.message))
  }, true)
  w.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => { if (isChunk(e.reason)) recover(String(e.reason?.message || e.reason)) })
}

// The same test as the inline script's, for React error boundaries (app/app/error.tsx). Kept separate because the
// installed function must stay self-contained.
export function isChunkLoadError(e: unknown): boolean {
  const r = e as { name?: unknown; message?: unknown } | null | undefined
  return !!r && /ChunkLoadError|Loading chunk [^ ]+ failed|Failed to load chunk|Loading CSS chunk/i.test(`${String(r.name ?? '')} ${String(r.message ?? (typeof e === 'string' ? e : ''))}`)
}

// The script as emitted: the function's checked-in text (lib/inline-scripts.generated.ts, written from installChunkRecovery
// above by scripts/gen-inline-scripts.mts), never Function.toString() at run time (#1672: the Content-Security-Policy lists
// this text's sha256, so it must be the same in every bundle).
export const chunkRecoveryScript = (buildId: string) => `(${CHUNK_RECOVERY_FN})(window, ${JSON.stringify(buildId)});`
