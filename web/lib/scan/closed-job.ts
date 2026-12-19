import type { Candidate } from './evidence.ts'
import type { Page } from './fetch-page.ts'

// Some boards leave the whole job description up. Their status heading and
// age flatten into "Expired 6 years ago" immediately before the posting title.
// Require both an individual posting URL and that title, never an age alone.
export function expiredPostingMarker(url: URL | null, title: string | null, body: string): string | null {
  if (!url || !title || !/^https?:$/.test(url.protocol) ||
      !/\/(?:jobs?|careers|vacancies|openings|positions)\/(?:view\/)?[^/]+\/?$/i.test(url.pathname) ||
      /\/(?:articles?|blog|news|press|stories|search|listings?)(?:\/|$)/i.test(url.pathname)) return null
  const header = body.slice(0, 4000).replace(/\s+/g, ' ').trim().slice(0, 1500)
  const status = /\bExpired\s+\d{1,3}\s+(?:minutes?|hours?|days?|weeks?|months?|years?)\s+ago\b/i.exec(header)
  if (!status) return null
  const full = title.replace(/\s+/g, ' ').trim().toLowerCase()
  const role = full.split(/\s+[-–—|]\s+/, 1)[0]
  const after = header.slice(status.index + status[0].length).trimStart().toLowerCase()
  if (!role || !(after + ' ').startsWith(role + ' ')) return null
  // The document title can also be the first text returned by the reader.
  // A second occurrence or an earlier posting date means the main job has
  // already started. Do not take a later job's badge for its own.
  const before = header.slice(0, status.index).toLowerCase()
  const preceding = before.startsWith(full) ? before.slice(full.length) : before
  if (preceding.includes(role) || /\b(?:(?:related|similar|other|recommended|suggested|more)\s+(?:jobs?|roles?|positions?|openings?|vacancies)|posted|date posted|published)\b/i.test(preceding)) return null
  return status[0]
}

// Narrow source-level closure detection, not a claim that a job is active when
// no marker is found. Only job-posting URLs and hiring candidates are eligible.
// No model call. Keep the exact public marker and check time for review provenance.
export interface ClosedJobEvidence { marker: string; checkedAt: number; sourceUrl: string }
export function closedJobEvidence(candidate: Pick<Candidate, 'signal' | 'source_url'>, page: Page): ClosedJobEvidence | null {
  let url: URL
  try { url = new URL(candidate.source_url) } catch { return null }
  const host = url.hostname.toLowerCase()
  const isJob = (host.endsWith('linkedin.com') && url.pathname.startsWith('/jobs/view/')) ||
    (host === 'jobs.lever.co' && url.pathname.split('/').filter(Boolean).length >= 2) ||
    (host === 'jobs.ashbyhq.com' && url.pathname.split('/').filter(Boolean).length >= 2) ||
    (host === 'startup.jobs' && /^\/[a-z0-9]+(?:-[a-z0-9]+)*-\d+\/?$/.test(url.pathname)) ||
    (host === 'job-boards.greenhouse.io' && /\/jobs\/\d+/.test(url.pathname)) ||
    (/^www\.builtin[a-z]*\.com$/.test(host) && url.pathname.startsWith('/job/'))
  if (!/\b(hir(?:ing|e)|job|role|position|recruit(?:ing|ment))\b/i.test(candidate.signal)) return null
  const marker = expiredPostingMarker(url, page.title, page.text)
  if (marker) return { marker, checkedAt: page.retrievedAt, sourceUrl: candidate.source_url }
  if (!isJob) return null
  // Job title/header and first 2000 visible characters only. A closed position in
  // footer recommendations should not invalidate the main posting.
  const header = page.text.replace(/\s+/g, ' ').slice(0, 2000)
  const match = header.match(/\b(?:no longer accepting applications|this (?:job|position|role) is no longer (?:available|open)|this (?:job|position|role) has (?:closed|expired|been filled)|applications for this (?:job|position|role) are closed)\b/i)
  return match ? { marker: match[0], checkedAt: page.retrievedAt, sourceUrl: candidate.source_url } : null
}
