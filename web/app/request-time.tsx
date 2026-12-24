import { Suspense } from 'react'
import { connection } from 'next/server'

// #1672: a page rendered wholly ahead of time has inline scripts no nonce can reach. This empty per-request part makes Next
// write them when the request is served, with the request's nonce (lib/csp.ts).
async function Now() { await connection(); return null }
export default function RequestTime() { return <Suspense><Now /></Suspense> }
