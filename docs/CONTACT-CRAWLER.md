# The contact crawler (#2550, design step 2)

The company base (`docs/COMPANY-BASE.md`) lists businesses with a website, but its emails are as listed and unchecked, and it names
nobody. The crawler (`ops/contact_crawler.py`) keeps what each company publishes on its own website: email addresses, phone numbers,
and named people with a leading role, each with the page it came from and the time that page was read. It makes no model call and no
paid call, and it fetches nothing: `ops/company_pages.py` reads the sites and keeps their pages whole in a page cache on the search
host, and the crawler reads that cache. A search's list rows take their site contacts from the same cache (`docs/COMPANY-BASE.md`).

## How a site is read

`read_site` in `ops/company_pages.py` follows the rules of the search's own contact crawl (`web/lib/connectors/sitecrawl.ts`):

- Over https with the certificate verified, or over http where https fails and http answers; its robots.txt is asked the same way.
  A website listed as `http://` is asked over http.
- robots.txt is obeyed for the `dazl-contact-check` and `dazl` groups, else `*`, longest rule first (RFC 9309). A robots.txt that
  cannot be reached, answers with a server error or 429 (too many requests) or is sent as another type than text means the site is
  not read. A missing one (any other 4xx) means no rule. One asking for more than 60 seconds between requests is taken as asking not
  to be read.
- One request at a time to a site, 2 seconds apart, or the robots.txt `Crawl-delay` when it is longer. Sites of one registrable
  domain read at once (a chain's branches, each on its own host) share that: one request at a time to the domain, 2 seconds apart.
- The home page (the site's root when the listed page is gone) and up to three of the links on it to the same host whose last path
  part names a team, legal notice, about or contact page as a whole, in the crawler's languages (English, German, French, Spanish,
  Italian, Portuguese, Dutch and Arabic): `/contact-us/`, `/aboutus.html`, `/meet-the-team/`, `/impressum/`, `/mentions-legales/`;
  not `/services/contact-lenses/` or `/kontaktlinsen/`. Team pages and legal notices go first. Only a 200 answer is a page: a host's
  bot check can answer 202. A page that answers 429 ends the site's read: nothing more is asked.
- Public internet addresses only. A website whose name points at a private or local address is never asked: the search host runs
  private services.
- Up to ten redirects. A chain that reaches another owner's website at any hop (a domain for sale, a parked page, a spam page) is
  recorded as `moved` and nothing on it is kept. Another owner's website is one on another registrable domain by the public suffix
  list, its private part included (`a.github.io` and `b.github.io` are two owners): a move to the same name under another ending
  (`example.co.uk` to `example.com`) is not proof of one owner by itself, so it is `moved` too. On one search's list of 1,000 sites,
  7 moved so.

## What it keeps

- **Email addresses** as a visitor sees them: `mailto:` links, addresses in the visible text, Cloudflare-protected addresses and the
  bracketed `name [at] example [dot] com` form. None is guessed or built from a pattern, and markup a visitor is never shown (a
  `<template>`, a script) gives none. An address on the company's own registrable domain is marked `own`; another one (a free
  mailbox, a booking partner) is kept but not marked.
- **Phone numbers** from `tel:` links, structured data and lines labelled as a telephone. Fax lines are not read.
- **Named people** with a leading, ownership or management role (owner, founder, director, manager, `Geschäftsführer`, `gérant` and
  their equivalents): from structured data that names a person with such a job title or as founder; from a legal notice's
  `Role: Name` lines and the title-first `Inhaberin A B` form, until the notice moves on to another firm's credit; from team cards
  (a name, then its role within two lines); and from a mailbox named after a person printed on the page (`a.b@` the company's domain
  beside "A B"). A menu item, a heading, a sentence, another person's line or a customer's testimonial signed with a title at their
  own firm is not a role, and a card carrying the company's own name is not a person. Arabic and other scripts without capital
  letters are not read for names yet.

## The page cache and the contacts file

The page cache is one SQLite file on the search host (`Cache` in `ops/company_pages.py`): one row a website, keyed by its host, with
its `status` (`read`, or why not: `robots_disallow`, `robots_error`, `robots_delay`, `tls_error`, `not_public`, `moved`,
`redirects`, an HTTP status, and the fetch errors), when it was read, and each page's HTML as sent. It holds what companies publish,
people's names and addresses included, so it and everything read from it stay on that host and never go into this repository.

```sh
python contact_crawler.py contacts --cache PATH --out FILE   # each address at a company's own domain, one JSON line each
python contact_crawler.py report --cache PATH                # counts only
```

`contacts` writes, for each address at a company's own domain, `email`, `website`, `person` (whose named mailbox it is, else null),
`source` (the page that shows it) and `seen_at` (when it was read, Unix seconds): the contacts file `web/scripts/email-quality.mts`
reads. Another firm's address on a company's page is left out. The file is readable by its owner only. `report` prints how many sites
were read and how many have an email on their own domain, any email, a named person, a named person's own mailbox and a phone.

## Measured (23 December 2026)

Two random samples of 10,000 companies with a website of their own, 2,000 in each of the US, the UK, Canada, Germany and the UAE,
read at 64 sites at once on the search host by the crawler's own reader, before its rules moved into `ops/company_pages.py`; it read
over https only and followed at most five redirects. The first ran whole on the code before its review fixes. The second ran on the
final code and was stopped at 5,362 sites when the work moved to reading one search's list fast (below). Shares are of all companies
sampled (first run) or of the sites crawled (second run).

| | First run (10,000) | Second run (5,362) |
|---|---|---|
| Companies an hour | 28,459 | not recorded (stopped) |
| Read | 5,682 (57%) | 3,101 (58%) |
| Email on the company's own domain | 3,045 (30%) | 1,671 (31%) |
| ... whose domain has a mail (MX) record | 3,007 (30%) | |
| Any email | 4,085 (41%) | 2,232 (42%) |
| Named person with a leading role | 1,257 (13%) | 673 (13%) |
| Named person with their own mailbox | 182 (2%) | 101 (2%) |
| Phone | 3,833 (38%) | 2,104 (39%) |
| Own-domain email the company base did not list | 1,323 (13%) | |
| Store | 4.3 MB, so about 430 MB a million companies | |

- Why a site was not read (first run): unreachable 18%, an HTTP error 8% (mostly 401 or 403 from bot protection), no working https
  7%, a home page that moved to another owner 5%, robots.txt refused or unreadable 2%, timeout 2%. No site failed the reader.
- Named people, checked by hand against their pages, 40 at random from each run: 30 of the 37 still on their page were right in the
  first run, 32 of 39 in the second (a fresh sample after the fixes), about 82%. The rest: a customer's testimonial signed with
  their own firm, link text, a public office named in a legal notice, a two-word company name.
- The "checked email" here is only the MX lookup; whether an address takes mail is checked elsewhere.
- Memory: about 300 MB while crawling at 200 sites at once; the proof's sampling query peaked at 1.6 GB.

**One search's list.** On the 1,000 companies of one search's list (the list the batched-read speed test on #2550 used), at 200 sites
at once: 958 sites done in 80 seconds and all 1,000 in 393 (the last ones ask for up to 60 seconds between requests in robots.txt).
777 read, 523 with an own-domain email, 640 with any email, 225 with a named person, 609 with a phone, with no model call. These counts
were read with an earlier version of the page choice above; they are not yet measured for the current one.
