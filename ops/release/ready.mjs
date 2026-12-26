#!/usr/bin/env node
// Is this commit ready to deploy? Asked before the deploy touches a server (.github/workflows/prod-deploy.yml, job "ready").
// Of 42 failed deploys to Dec 26, nine sent the version that was already live and eight sent a commit with no finished build or no green
// main. Reads GitHub and https://dazl.ai/api/health only. usage: GH_TOKEN=.. REPO=owner/name SHA=.. MANIFEST=.. node ops/release/ready.mjs
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// go: deploy. done: nothing to do, not a failure. wait: ask again. stop: a person has to act.
export function decide({ sha, live, green, build, manifest, redeploy = false }) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) return { act: 'stop', why: `not a full commit: ${sha}` }
  if (live === sha && !redeploy) return { act: 'done', why: `${sha} is already live on dazl.ai` }
  if (manifest !== true) return { act: 'stop', why: 'the check list (manifest) is missing at this commit, empty, or not a JSON list' }
  if (green === 'failure' || green === 'error') return { act: 'stop', why: `${sha} is not green on main (${green})` }
  if (green !== 'success') return { act: 'wait', why: `main's checks on ${sha} have not finished (${green})` }
  if (!build) return { act: 'wait', why: `no production build is published for ${sha} yet` }
  return { act: 'go', why: `${sha} is green, built and not live` }
}

export async function untilReady(read, { sleep = ms => new Promise(r => setTimeout(r, ms)), tries = 40, everyMs = 30_000, log = console.log } = {}) {
  for (let i = 1; ; i++) {
    // One bad answer from GitHub is asked again like an unfinished build; it is never taken for a yes.
    const answer = await read().then(decide, e => ({ act: 'wait', why: e.message }))
    if (answer.act !== 'wait') return answer
    if (i >= tries) return { act: 'stop', why: `${answer.why}; stopped waiting` }
    log(answer.why); await sleep(everyMs)
  }
}

export function reader({ sha, repo, manifest, token, redeploy = false }, request = fetch) {
  const github = async (path, accept = 'application/vnd.github+json') => {
    const res = await request(`https://api.github.com/repos/${repo}/${path}`, { headers: { authorization: `Bearer ${token}`, accept }, signal: AbortSignal.timeout(15_000) })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${path}`)
    return res.json()
  }
  return async () => {
    // Only a healthy site is "already live, nothing to do". /api/health names its commit with a 503 too.
    const live = await request('https://dazl.ai/api/health', { cache: 'no-store', signal: AbortSignal.timeout(15_000) }).then(async r => r.ok ? (await r.json())?.commit : undefined).catch(() => undefined)
    if (!/^[0-9a-f]{40}$/.test(sha ?? '') || (live === sha && !redeploy)) return { sha, live }
    const list = /^[A-Za-z0-9._/-]+$/.test(manifest ?? '') ? await github(`contents/${manifest}?ref=${sha}`, 'application/vnd.github.raw+json').catch(e => {
      // Not JSON is a bad list, a person's to fix. GitHub not answering says nothing about the list, so that is asked again.
      if (e instanceof SyntaxError) return null
      throw e
    }) : null
    const statuses = await github(`commits/${sha}/statuses?per_page=100`)
    const release = await github('releases/tags/prod-prebuilt')
    let build = false
    for (let page = 1; release && !build; page++) {
      const assets = await github(`releases/${release.id}/assets?per_page=100&page=${page}`)
      build = assets.some(a => a.name === `prod-prebuilt-${sha}.json` && a.state === 'uploaded')
      if (assets.length < 100) break
    }
    return { sha, live, redeploy, manifest: Array.isArray(list) && list.length > 0, green: statuses?.find(s => s.context === 'main-green')?.state ?? 'none', build }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { SHA: sha, REPO: repo, MANIFEST: manifest, GH_TOKEN: token } = process.env
  const redeploy = process.env.REDEPLOY === 'true'
  const { act, why } = await untilReady(reader({ sha, repo, manifest, token, redeploy }))
  console.log(act === 'stop' ? `::error::${why}. Nothing deployed.` : `::notice::${why}`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `go=${act === 'go'}\n`)
  process.exitCode = act === 'stop' ? 1 : 0
}
