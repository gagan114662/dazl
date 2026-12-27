import HomeGoal from './home-goal'
import HomeResultsPanel from './home-results'
import HomeSearch from './home-search'

// Keep search first on signed-in Home; the workspace goal does not change the search brief.
export default function AppHome() {
  return (
    <div className="search-home">
      <HomeSearch />
      <HomeGoal />
      <HomeResultsPanel />
    </div>
  )
}
