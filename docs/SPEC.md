# dazl: product spec and acceptance bar (v1, 2026-12-13)

Owner: Gagan. Builder: Ziggy. Checker: Quest. This file is the ONLY definition of "done".
Put it in the repo at docs/SPEC.md. Change it only when Gagan changes the goal.

## What dazl is
Any business, anywhere, types what it sells. dazl finds real companies that would buy it,
names the person who decides, finds a way to reach them, writes a personal email based on a
real, dated reason, lets the owner review, sends, follows up, and handles replies.

## Hard rules
1. Free sources only. No paid search APIs, no paid data credits (Apollo, Hunter, Serper, etc.). AI model usage is fine (Gagan's subscription, no caps).
2. No special cases. No city, country, industry, company, or example names in product code or prompts. Places resolve through one generic geocoder. Buyer roles are derived per search.
3. Fixed numeric caps scale with the number of companies found, or live in config. None silently drop leads.
4. Every commit pushed to GitHub (gagan114662/dazl) before deploy.
5. A lead marked "proof confirmed" must have a quote that was actually found on the fetched page.

## User journey (each step is a test)
1. After Google sign-in, a new seller gives **either** their website **or** a short introduction. No required buyer, geography, industry, role, size or signal questions. dazl infers likely customers and explains the fit. No search box before setup (owner update, Dec 15 2026).
2. Show one editable first search. The seller can start it as-is or change it. Never treat an inference as proof of purchase intent. Subsequent searches can be made in plain words.
3. Results: companies that BUY, never competitors. Each shows: company, website, named person + title, verified work email or LinkedIn, the reason with source link and date.
4. Draft: one click. Mentions the user's business (not dazl), the lead's real reason, the person's name. Signed by the user.
5. Review: approve, edit, or skip each draft.
6. Send from the user's connected Gmail. Two follow-ups on a schedule unless they reply.
7. Replies show in an inbox; the AI drafts an answer for review.
8. Look: Linear-clean (one font, white canvas, thin borders, no jargon, no raw codes). Flow: as smooth as Pancake.

## Acceptance suite (automated, runs on prod after every deploy)
Script: web/scripts/acceptance.mts. Output: a table posted to Telegram + saved to bench/acceptance/<date>-<commit>.json.

Searches (seller description, place):
1. Commercial cleaning company, Mississauga, Canada
2. Dental equipment supplier, Vancouver, Canada
3. Bookkeeping firm, Austin, Texas, USA
4. Web design agency, London, UK
5. IT support company, Dubai, UAE
6. HR software, Mumbai, India
7. Solar installer, Phoenix, Arizona, USA
8. Recruiting agency, Sydney, Australia
9. Wedding photographer, Toronto, Canada
10. Specialty coffee roaster, Berlin, Germany
Rotate in 2 NEW random seller/place pairs each run so nothing is tuned to a fixed list.

Pass bar per search:
- >= 30 real buyer companies, 0 competitors (same category as seller).
- >= 60% with a named person whose title fits the purchase.
- >= 60% with verified work email (MX/SMTP ok) or a matching LinkedIn profile.
- >= 80% with a dated reason (< 90 days) and a working source link.
- Draft check (AI grader + 5 spot checks by Quest): names the person, cites the reason, about the user's business, under 120 words.
- Finishes in < 15 min. No crashes, no blank screens.

Full send flow (test account, to Quest-controlled inboxes only):
- Connect Gmail, approve 3 drafts, send, confirm delivery, follow-up 1 queued, reply from test inbox shows in dazl inbox with an AI-drafted answer.

UI check: screenshots of home, results, lead detail, draft, inbox next to Linear and Pancake. Quest grades.

## Done = all 10 searches pass + send flow passes + UI graded clean, on two runs in a row.
