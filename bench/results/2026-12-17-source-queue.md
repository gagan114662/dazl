# Public search retries · December 17, 2026 (Toronto)

Two overlapping requests for the same search used **four upstream calls across two cases**, down from six. Each first response still contained 12 distinct URLs.

| Measure across both cases | Deployed source code | Candidate |
|---|---:|---:|
| Upstream requests | 6 | 4 |
| HTTP 200 responses | 4/4 | 4/4 |
| Refusals / timeouts | 0 / 0 | 0 / 0 |
| Distinct URLs in first responses, summed by case | 24 | 24 |
| URLs repeated in the second response, summed by case | 21/24 | 24/24 |
| Pairs with identical result lists | 0/2 | 2/2 |

Both versions ran in isolated HTTP servers with the same launcher, real free sources, default pacing and fresh caches. Each case started a second request after the first upstream call began. The deployed module matched `d2451c48`. The candidate module's SHA-256 starts with `412a0d44d71e`. In a separate check outside the table, changing the locale triggered a new upstream request and returned 12 rows.

The initial responses shared 21 of 24 URLs across versions. Sources can change between calls. Neither run encountered a live outage, so cooldown and timeout behavior was checked separately in automated tests. This small comparison does not establish lead quality, launch benchmark performance or a production rollout. No model or paid service was used.
