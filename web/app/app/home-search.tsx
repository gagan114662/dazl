'use client'
import { useEffect, useState } from 'react'
import AppSearchStart from './leads/app-search-start'
import { planInterestState, type PlanInterestState } from '@/lib/plan-interest-copy'

export default function HomeSearch() {
  const [billing, setBilling] = useState(false)
  const [interest, setInterest] = useState<PlanInterestState | null>(null)
  useEffect(() => {
    let live = true
    void fetch('/api/usage').then(r => r.ok ? r.json() : null).then(j => {
      if (live && j) { setBilling(j.billing_available === true); setInterest(planInterestState(j)) }
    }).catch(() => {})
    return () => { live = false }
  }, [])
  return (
    <section className="goal-entry mb-10" aria-labelledby="app-search-heading">
      <AppSearchStart billing={billing} planInterest={interest} onPlanInterest={setInterest} sendToSetup />
    </section>
  )
}
