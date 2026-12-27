'use client'
import type { ComponentProps } from 'react'

export function SearchPill({ field, children }: { field: ComponentProps<'textarea'>; children: React.ReactNode }) {
  return <div className="search-pill">
    <textarea rows={2} {...field} className="search-pill-input" onKeyDown={e => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
        e.preventDefault()
        e.currentTarget.form?.requestSubmit()
      }
    }} />
    <div className="search-pill-actions">{children}</div>
  </div>
}
