// The posting a job-board address names on a board whose own record dazl reads: one posting, never a board's front page. Kept apart
// from ats-dates.ts because the lead card reads it in the browser (lib/scan/why-now.ts), and ats-dates.ts loads lib/scan/evidence.ts,
// which reads process.env when it loads.
export type AtsPlatform = 'greenhouse' | 'lever' | 'workable' | 'ashby' | 'smartrecruiters'

export interface AtsPosting {
  platform: AtsPlatform
  apiUrl: string
  // the field(s) that carry the published day, in order of preference, read from the API body
  read: (body: unknown) => unknown
  // the posting's own title, so a page that embeds the record can be shown to name that posting
  readTitle: (body: unknown) => unknown
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {})

// Workable serves the same page under an optional locale segment ("/en/<board>/j/<code>"); the board is the first segment after it.
const WO_LOCALE = /^[a-z]{2}(?:-[a-z]{2,4})?$/
export const withoutLocale = (seg: string[]): string[] => (seg.length > 1 && WO_LOCALE.test(seg[0]) ? seg.slice(1) : seg)

export function atsPosting(url: string | URL): AtsPosting | null {
  let u: URL
  try { u = typeof url === 'string' ? new URL(url) : url } catch { return null }
  const host = u.hostname.toLowerCase(), seg = u.pathname.split('/').filter(Boolean)
  const enc = encodeURIComponent

  if ((host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io') && seg.length >= 3 && seg[1] === 'jobs' && /^\d+$/.test(seg[2]))
    return {
      platform: 'greenhouse',
      apiUrl: `https://boards-api.greenhouse.io/v1/boards/${enc(seg[0])}/jobs/${seg[2]}`,
      read: j => obj(j).first_published, // an edit date (updated_at) is not a posting date
      readTitle: j => obj(j).title,
    }

  if (/^jobs\.(?:eu\.)?lever\.co$/.test(host) && seg.length >= 2 && /^[0-9a-f-]{36}$/i.test(seg[1]))
    return {
      platform: 'lever',
      apiUrl: `${host === 'jobs.eu.lever.co' ? 'https://api.eu.lever.co' : 'https://api.lever.co'}/v0/postings/${enc(seg[0])}/${seg[1]}`,
      read: j => obj(j).createdAt,
      readTitle: j => obj(j).text,
    }

  const wseg = withoutLocale(seg)
  if (host === 'apply.workable.com' && wseg.length >= 3 && wseg[1] === 'j')
    return {
      platform: 'workable',
      apiUrl: `https://apply.workable.com/api/v1/accounts/${enc(wseg[0])}/jobs/${enc(wseg[2])}`,
      read: j => { const r = obj(j); return r.published_on ?? r.published ?? r.created_at },
      readTitle: j => obj(j).title,
    }
  const wa = /^([a-z0-9-]+)\.workable\.com$/.exec(host)
  if (wa && seg.length >= 2 && seg[0] === 'j')
    return {
      platform: 'workable',
      apiUrl: `https://apply.workable.com/api/v1/accounts/${enc(wa[1])}/jobs/${enc(seg[1])}`,
      read: j => { const r = obj(j); return r.published_on ?? r.published ?? r.created_at },
      readTitle: j => obj(j).title,
    }

  if (host === 'jobs.ashbyhq.com' && seg.length >= 2 && /^[0-9a-f-]{36}$/i.test(seg[1]))
    return {
      platform: 'ashby',
      apiUrl: `https://api.ashbyhq.com/posting-api/job-board/${enc(seg[0])}`,
      read: j => {
        const jobs = obj(j).jobs
        const id = seg[1]
        const hit = Array.isArray(jobs) ? jobs.map(obj).find(x => x.id === id || String(x.jobUrl ?? '').includes(id)) : null
        return obj(hit).publishedAt
      },
      readTitle: j => {
        const jobs = obj(j).jobs
        const id = seg[1]
        const hit = Array.isArray(jobs) ? jobs.map(obj).find(x => x.id === id || String(x.jobUrl ?? '').includes(id)) : null
        return obj(hit).title
      },
    }

  if (host === 'jobs.smartrecruiters.com' && seg.length >= 2) {
    const m = /^(\d{6,})(?:-|$)/.exec(seg[1])
    if (m) return { platform: 'smartrecruiters', apiUrl: `https://api.smartrecruiters.com/v1/companies/${enc(seg[0])}/postings/${m[1]}`, read: j => obj(j).releasedDate, readTitle: j => obj(j).name }
  }

  return null
}

// Whether an address is on one of the job boards above, on any of its hosts, including one whose postings atsPosting does not read
// (an EU-hosted Greenhouse board). There only an address atsPosting names is one posting dazl can read: any other is a board's own
// page, which lists all its roles, or a posting whose record dazl does not read.
export function onAtsBoard(url: string): boolean {
  let host: string
  try { host = new URL(url).hostname.toLowerCase() } catch { return false }
  return /(?:^|\.)(?:greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|smartrecruiters\.com)$/.test(host)
}
