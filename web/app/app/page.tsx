import { connection } from 'next/server'
import HomeResultsPanel from './home-results'
import HomeSearch from './home-search'
import Conversation from './talk/conversation'
import { talkEnabled } from '@/lib/talk/enabled'

// Signed-in Home (owner decision 2026-12-12): one question, one field, one button. What you sell is set at sign-up and
// in Settings, not here. The last 30 days appear underneath only once there is something to show. With
// DAZL_TALK_ENABLED=1 (#2552, #2591 row 4) the field is a conversation with dazl instead (talk/conversation.tsx), where a
// new account also says what it sells.
export default async function AppHome() {
  // The flag is read at request time, never frozen into the prerendered shell.
  await connection()
  return (
    <div className="search-home">
      {talkEnabled() ? <Conversation /> : <HomeSearch />}
      <HomeResultsPanel />
    </div>
  )
}
