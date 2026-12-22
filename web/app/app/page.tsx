import HomeResultsPanel from './home-results'
import HomeSearch from './home-search'

// Signed-in Home (owner decision 2026-12-12): one question, one field, one button. What you sell is set at sign-up and
// in Settings, not here. The last 30 days appear underneath only once there is something to show.
export default function AppHome() {
  return (
    <div className="search-home">
      <HomeSearch />
      <HomeResultsPanel />
    </div>
  )
}
