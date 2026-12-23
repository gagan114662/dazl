import { createHash } from 'node:crypto'

// Captured at the provider boundary with the #1792 buyer rule and no event-specific instructions.
export const BASE_DISCOVERY_FINGERPRINT = { length: 7535, sha256: '29ba9123aedb2f970839d5b6365541e0d6ba44b167d494cb421ddfbd4ea7c366' }
export const fingerprint = (text: string) => ({ length: text.length, sha256: createHash('sha256').update(text).digest('hex') })
