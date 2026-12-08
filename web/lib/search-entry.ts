// The one place a search is typed is the home page's form (owner decision 2026-12-08, GetFoolish/dazl-qa#6). The home
// page is a separate site served at the root of this origin: its form sits in the section with id "app", which is
// shown only when the address ends in #app, and on load it puts back the offer the person wrote there before signing in
// (kept in their own browser). So this exact address shows the form with the offer restored. It is another site, so the
// browser must load it: a plain link or window.location, never the router or next/link.
export const SEARCH_FORM_HREF = '/#app'
export const NEW_SEARCH_LABEL = 'New search'

// Whether the home page site is in front of this app is a setting, never a guess from the hostname: HOME_SEARCH_FORM=on
// where it is (production). Anywhere else (staging, previews, a local run) "/" is this app's own landing page, which has
// no form, so the app keeps one minimal search box on Leads and sign-in lands on /app.
export const homeFormPresent = (env: Record<string, string | undefined> = process.env): boolean => env.HOME_SEARCH_FORM === 'on'
export const APP_SEARCH_HREF = '/app/leads#new-search'
export const searchFormHref = (homeForm: boolean): string => homeForm ? SEARCH_FORM_HREF : APP_SEARCH_HREF

// Where signing in lands. Without the home page site: the app. With it: the form for a customer who came from the home
// page (the from=home marker carried through sign-in) or who has no search yet; the app (activity and results) for a
// customer who has searches, so their sign-in does not depend on the home page site being up.
export type Landing = '/app' | typeof SEARCH_FORM_HREF
export function signInLanding(o: { homeForm: boolean; fromHome: boolean; hasSearches: boolean }): Landing {
  if (!o.homeForm) return '/app'
  return o.fromHome || !o.hasSearches ? SEARCH_FORM_HREF : '/app'
}
export const isLanding = (v: unknown): v is Landing => v === '/app' || v === SEARCH_FORM_HREF
