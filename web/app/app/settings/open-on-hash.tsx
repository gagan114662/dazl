'use client'
import { useEffect } from 'react'

// A link to a part of Settings that sits inside a closed group (/app/settings#team) opens that group and scrolls to it.
export default function OpenOnHash() {
  useEffect(() => {
    const show = () => {
      const id = window.location.hash.slice(1)
      const target = id ? document.getElementById(id) : null
      const group = target?.closest('details')
      if (!target || !group || group.open) return
      group.open = true
      target.scrollIntoView()
    }
    show()
    window.addEventListener('hashchange', show)
    return () => window.removeEventListener('hashchange', show)
  }, [])
  return null
}
