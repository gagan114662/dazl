'use client'
import { useEffect } from 'react'
import type { SearchPhase } from '@/lib/analytics/search-view'

// Only the rendered list in a visible page counts. pagehide can mean closing,
// refreshing or navigating away. It never cancels a job. A missing beacon is
// not a cancellation either. All timestamps come from the receiving server.
export function useSearchView(job: string | null | undefined, phase: Exclude<SearchPhase, 'left'> | null) {
  useEffect(() => {
    if (!job || !phase || !/^[a-f0-9]{24}$/.test(job)) return
    const send = (event: SearchPhase) => {
      void fetch('/api/track', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
        body: JSON.stringify({ event: 'search_view', job_id: job, phase: event }),
      }).catch(() => {})
    }
    const visible = () => {
      if (document.visibilityState !== 'visible') return
      document.removeEventListener('visibilitychange', visible)
      send(phase)
    }
    const leave = (event: PageTransitionEvent) => { if (!event.persisted) send('left') }
    document.addEventListener('visibilitychange', visible)
    if (phase === 'view') window.addEventListener('pagehide', leave)
    visible()
    return () => {
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('pagehide', leave)
    }
  }, [job, phase])
}
