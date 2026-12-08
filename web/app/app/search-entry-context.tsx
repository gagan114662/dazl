'use client'
import { createContext, useContext } from 'react'
import { searchFormHref } from '@/lib/search-entry'

// Whether the home page site is in front of this app (lib/search-entry.ts homeFormPresent), read on the server by the
// app layout and handed down, so every "New search" entry goes to the form that exists here.
const HomeForm = createContext(true)
export function SearchEntryProvider({ homeForm, children }: { homeForm: boolean; children: React.ReactNode }) {
  return <HomeForm.Provider value={homeForm}>{children}</HomeForm.Provider>
}
export const useHomeForm = (): boolean => useContext(HomeForm)
export const useSearchFormHref = (): string => searchFormHref(useContext(HomeForm))
