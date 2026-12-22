import HomeResultsPanel from './home-results'
import HomeSearch from './home-search'

// What you sell is set at sign-up and in Settings; Home keeps the search focused on the audience.
export default function AppHome() {
  return (
    <div className="search-home">
      <HomeSearch />
      <HomeResultsPanel />
    </div>
  )
}
