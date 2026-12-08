// The one place a search is typed is the home page's form (owner decision 2026-12-08, GetFoolish/dazl-qa#6). The home
// page is a separate app served at the site root on this origin: its form sits in the section with id "app", which is
// shown only when the address ends in #app, and on load it puts back the offer the person wrote there before signing in
// (kept in their own browser). So this exact address shows the form with the offer restored. It is another app, so the
// browser must load it: a plain link or window.location, never the router or next/link.
export const SEARCH_FORM_HREF = '/#app'
export const NEW_SEARCH_LABEL = 'New search'
