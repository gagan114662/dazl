# Contact crawl (no key, no paid API)

After a scan finishes, dazl looks for business contacts published on each verified lead's own website.

Rules (hard):
- The crawl starts with evidence for the company and may also try a site guessed from its name. The homepage must name the company. For a guessed site whose homepage lacks a local match, the company's main About page can establish the place through a matching heading and postal-address pair in its own office directory. The heading can use a region's full name or its postal abbreviation, but the address must still agree. An address under a partner or client heading is not office proof.
- robots.txt is checked for every host, before any page (parsed with `robots-parser`). Unreachable or 5xx robots = no crawl. We obey the groups for `dazl-contact-check` and `dazl`, and Crawl-delay (cap 10 s). https only, same site only, one request per 2 s per host, at most 5 pages per site, 8 sites per scan.
- Only role mailboxes (info@, sales@, hello@, contact@ ...) on the company's own domain. Named personal mailboxes and addresses at other domains are ignored. No pattern-built addresses. No login, no cookies.
- If the company-first crawl has no main line it can show, it may use a visibly labelled main line from the lead's exact, checked first-party evidence page, even if the homepage does not link there. The final `/robots.txt` supplying the crawl's rules must be on that page's exact origin and allow the path. The crawl keeps the evidence page as the citation and does not use structured data for this fallback.
- Each contact is stored in `lead_enrichments` (connector `sitecrawl`) with the exact page URL and the date retrieved. Each site crawled has a row in `connector_audit`.
- The draft flow (Outreach) uses a lead's cited-page contact first, then a stored sitecrawl email.

Config (env): `SITECRAWL_ENABLED=0` turns it off; `SITECRAWL_MAX_SITES` (8); `SITECRAWL_GAP_MS` (2000); `CRAWL4AI_URL` (optional sidecar, e.g. http://127.0.0.1:11235) to render JavaScript pages; `SITECRAWL_SOCIAL=1` enables the social-bio adapter. LinkedIn, Facebook, Instagram and X all disallow our user agent in robots.txt (checked live), so the adapter fetches nothing from them.

Crawl4AI (https://github.com/unclecode/crawl4ai) is Apache-2.0 with an attribution clause, see NOTICE. Libraries used in-process: `@crawlee/utils` (Apache-2.0, email extraction) and `robots-parser` (MIT).
