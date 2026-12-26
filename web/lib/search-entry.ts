// Signed-in customers always search inside the app. The separate root marketing
// site is not an authenticated composer, even when HOME_SEARCH_FORM is enabled.
export const SEARCH_WORKSPACE_HEADER = 'X-Dazl-Search-Workspace'
export const WORKSPACE_SWITCHED_KEY = 'dazl:workspace-switched'
export const APP_SEARCH_HREF = '/app#new-search'
export const SEARCH_FORM_HREF = APP_SEARCH_HREF
export const NEW_SEARCH_LABEL = 'New search'
export const homeFormPresent = (env: Record<string, string | undefined> = process.env): boolean => env.HOME_SEARCH_FORM === 'on'
export const searchFormHref = (homeForm: boolean): string => { void homeForm; return APP_SEARCH_HREF }
export type Landing = '/app' | typeof APP_SEARCH_HREF
export function signInLanding(o: { homeForm: boolean; fromHome: boolean; hasSearches: boolean }): Landing { void o; return '/app' }
export const isLanding = (v: unknown): v is Landing => v === '/app' || v === APP_SEARCH_HREF
