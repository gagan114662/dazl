import { mock } from 'node:test'
import { Resolver } from 'node:dns/promises'
import { syncBuiltinESMExports } from 'node:module'

const PUBLIC_ADDRESS = '93.184.216.34'

// The proof check requests a cited page only once the page's host resolves to public addresses (lib/net/public-fetch.ts), also when a
// test serves that page from its own fetch. Call at the top of a test file whose invented hosts stand for public sites: every lookup
// in the file then answers one public address, and the test's fetch alone decides what each page says. A test that needs another
// answer mocks the resolver itself; its mock is restored to this one.
// net-fence.ts patches the node:http and node:https module objects, which the named imports the pinned transport uses do not see.
// Syncing them first keeps a read that skipped the test's fetch inside the fence instead of connecting to that address.
export function publicDns(): void {
  syncBuiltinESMExports()
  mock.method(Resolver.prototype, 'resolve4', async () => [PUBLIC_ADDRESS])
  mock.method(Resolver.prototype, 'resolve6', async () => [])
}
