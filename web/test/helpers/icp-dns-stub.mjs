// Test-only DNS stub for the icp-from-url route harness. Every host resolves to a public IP so the SSRF
// guard passes; 'private.example' resolves to a private range so the not_public refusal runs through the real guard.
export async function lookup(hostname, options) {
  const addr = hostname === 'private.example' ? '10.0.0.9' : '93.184.216.34'
  if (options && options.all) return [{ address: addr, family: 4 }]
  return { address: addr, family: 4 }
}
// The module the loader replaces also exports Resolver (lib/search/hermes-search.ts imports it, since f86d1d78). The harness
// never resolves through it; any query is refused as no answer, so nothing reaches the network.
export class Resolver {
  constructor() {}
  setServers() {}
  async resolve() { throw Object.assign(new Error('queryNone (test stub)'), { code: 'ENODATA' }) }
  async resolveMx() { throw Object.assign(new Error('queryMx (test stub)'), { code: 'ENODATA' }) }
  async resolve4() { throw Object.assign(new Error('queryA (test stub)'), { code: 'ENODATA' }) }
  async resolve6() { throw Object.assign(new Error('queryAaaa (test stub)'), { code: 'ENODATA' }) }
  async resolveTxt() { throw Object.assign(new Error('queryTxt (test stub)'), { code: 'ENODATA' }) }
}
