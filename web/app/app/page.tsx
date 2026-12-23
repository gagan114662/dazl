import HomeResultsPanel from './home-results'
import HomeSearch from './home-search'

// Signed-in Home (owner decision 2026-12-12): one question, one field, one button. Since #2552 that field is a conversation
// with dazl (home-search.tsx), where a new account also says what it sells. The last 30 days appear underneath only once
// there is something to show.
export default function AppHome() {
  return (
    <div className="search-home">
      <HomeSearch />
      <HomeResultsPanel />
    </div>
  )
}
