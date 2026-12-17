// The requests a website review sends, without a screen (GetFoolish/dazl-qa#6 removed the app's review editor; the routes
// stay). Each act below changes the draft exactly as the removed editor did (app/app/research-review.tsx before
// e832972): Add confirms a statement and puts its text in the visible field, Dismiss rejects it and takes the text out,
// an offer pick or a typed answer is stored in the research block. The gates that use this file send the result from a
// signed-in browser page, so the session cookie, the same-origin check and the real routes are all exercised.
const FIELD = { persona: 'who', industry: 'industries', size: 'sizes', location: 'where', disqualifier: 'exclude' }
const same = (a, b) => a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase()
const hyp = (icp, text) => { const h = icp.research.hyps.find(x => x.t === text && x.k !== 'offer'); if (!h) throw Error(`no statement "${text}" in the draft`); return h }
const decide = (icp, h, action) => [...(icp.research.decisions ?? []).filter(d => d.offer !== h.o || d.hypothesis !== h.i), { offer: h.o, hypothesis: h.i, action }]
const mark = (icp, h, s, action) => ({ ...icp.research, hyps: icp.research.hyps.map(x => x.i === h.i ? { ...x, s } : x), decisions: decide(icp, h, action) })

export function add(icp, text) {
  const h = hyp(icp, text), f = FIELD[h.k]
  return { ...icp, [f]: icp[f].some(x => same(x, h.t)) ? icp[f] : [...icp[f], h.t], research: mark(icp, h, 'reviewed', 'confirm') }
}
export function dismiss(icp, text) {
  const h = hyp(icp, text), f = FIELD[h.k]
  return { ...icp, [f]: icp[f].filter(x => !same(x, h.t)), research: mark(icp, h, 'rejected', 'reject') }
}
export const restore = add
export function pickOffer(icp, name) {
  const o = icp.research.offers.find(x => x.n === name)
  if (!o || !icp.research.q) throw Error(`the draft does not ask for the offer "${name}"`)
  return { ...icp, research: { ...icp.research, ans: { q: icp.research.q, o: o.i } } }
}
export function answerWho(icp, text) {
  if (!icp.research.q) throw Error('the draft asks no question')
  return { ...icp, who: [...icp.who, text], research: { ...icp.research, ans: { q: icp.research.q, o: icp.research.offers[0]?.i ?? '', t: text } } }
}

// The two bodies of a reviewed website run, as the removed editor sent them.
export const estimateBody = ({ query, offer, icp, receipt }) => ({ query, mode: 'website_profile_review_v1', website_draft_receipt: receipt, offer, icp, reviewed: true })
export const scanBody = ({ query, offer, icp, ack, approval }) => ({ estimate_ack: ack, mode: 'website_profile_review_v1', website_approval_receipt: approval, research_decisions: icp.research.decisions, query, icp, reviewed: true, offer })

// A JSON request made by the page itself (window.fetch): the browser's own cookie jar and Origin header.
export async function send(page, path, body, headers = {}, method = 'POST') {
  return page.evaluate(async ({ path, body, headers, method }) => {
    const r = await fetch(path, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: r.status, body: await r.json().catch(() => null) }
  }, { path, body, headers, method })
}
