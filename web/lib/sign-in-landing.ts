import type { Db } from './db/client.ts'
import { getSessionUser } from './auth-db.ts'
import { homeFormPresent, signInLanding, type Landing } from './search-entry.ts'

// The landing for the session just made (lib/search-entry.ts signInLanding). A lookup that fails lands on the app.
export async function landingAfterSignIn(db: Db, token: string, fromHome: boolean): Promise<Landing> {
  const homeForm = homeFormPresent()
  if (!homeForm) return '/app'
  if (fromHome) return signInLanding({ homeForm, fromHome, hasSearches: false })
  try {
    const me = await getSessionUser(token, db)
    const row = me ? await db.get<{ n: number }>('SELECT 1 AS n FROM scan_jobs WHERE user_id = ? LIMIT 1', [me.tenantId]) : null
    return signInLanding({ homeForm, fromHome, hasSearches: !!row })
  } catch { return '/app' }
}
