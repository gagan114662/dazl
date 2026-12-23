# The contact crawler (#2550, design step 2)

The company base (`docs/COMPANY-BASE.md`) lists businesses with a website, but its emails are as listed and unchecked, and it names
nobody. The crawler reads each company's own website once, ahead of any search, and keeps what the company publishes there: email
addresses, phone numbers, and named people with a leading role. Each contact carries the page it came from, and the site row
carries the time it was read. It makes no model call and no paid call. It runs on the search host beside the company base
(`ops/contact_crawler.py`), which gives it the websites.

## How it reads a site

The rules are those of the search's own contact crawl (`web/lib/connectors/sitecrawl.ts`):

- https only. A listed `http://` website is read over https, or not at all.
- robots.txt is obeyed for the `dazl-contact-check` and `dazl` groups, else `*`, longest rule first (RFC 9309). A robots.txt that
  cannot be reached, answers with a server error or is sent as another type than text means the site is not read. A missing one (any 4xx) means no rule.
- One request every 2 seconds to a site, or the robots.txt `Crawl-delay` when it is longer. Sites of one domain are read one at a time.
- At most 5 pages: the home page and, of the links on it to the same site, the legal notice, the contact page, the team page and the
  about page, one of each.
- Public internet addresses only. A website whose name points at a private or local address is never asked: the search host runs
  private services.
- A home page that redirects to another owner's website (a domain for sale, a parked page, a web agency) is recorded as `moved` and
  nothing on it is kept. A move to the same name under another ending (`example.co.uk` to `example.com`) is the same company.

## What it keeps

- **Email addresses** as a visitor sees them: `mailto:` links, addresses in the visible text, Cloudflare-protected addresses and the
  bracketed `name [at] example [dot] com` form. None is guessed or built from a pattern. An address on the company's own domain is
  marked `own`; another one (a free mailbox, a booking partner) is kept but not marked.
- **Phone numbers** from `tel:` links, structured data and lines labelled as a telephone. Fax lines are not read.
- **Named people** with a leading, ownership or management role (owner, founder, director, manager, `Geschäftsführer`, `gérant` and
  their equivalents): from structured data that names a person with such a job title or as founder; from a legal notice's
  `Role: Name` lines and the title-first `Inhaberin A B` form, until the notice moves on to another firm's credit; from team cards
  (a name, then its role within two lines); and from a mailbox named after a person printed on the page (`a.b@` the company's domain
  beside "A B"). A menu item, a heading, a sentence, another person's line or a customer's testimonial signed with a title at their
  own firm is not a role, and a card carrying the company's own name is not a person. Arabic and other scripts without capital
  letters are not read for names yet.

## The store

One SQLite file on the search host, under the company base's folder. It holds people's names and addresses, so it stays on that
host and its rows never go into this repository.

- `sites`: one row a website, keyed by its host without `www.`: `status`, `checked_at` (Unix seconds), `final_host` (where the home
  page landed, when another host), `pages` read, and `contacts`, JSON
  `{"emails": [{address, own, page}], "phones": [{number, dial, page}], "people": [{name, role, email, page}]}`, null when nothing was
  read.
- `status` is `read`, or why not: `robots_disallow`, `robots_error`, `robots_delay`, `unreachable`, `timeout`, `tls_error`,
  `not_public`, `not_https`, `http_error`, `not_html`, `moved`, `redirects` or `failed`.
- A site's row is written whole once the site is read, so a stopped crawl goes on where it stopped and reads no site twice.
- The crawl does not start, and stops, when free disk is under the 8 GB the company base needs to copy its next release.

## The proof

```sh
python contact_crawler.py proof --countries US,GB,CA,DE,AE --per-country 2000 --db PATH   # sample, crawl, then report
python contact_crawler.py report --db PATH                                                # the counts again
```

`proof` takes companies with a website of their own at random in each country (a host listed under more than three names, such as a
social network, or in more than one country is left out), reads them, and prints counts only: companies, how many were read, how many
have an email on their own domain, any email, a named person, a phone, and how many the company base already listed with an email;
companies an hour; and disk a million sites.

## Measured (23 December 2026)

Two random samples of 10,000 companies with a website of their own, 2,000 in each of the US, the UK, Canada, Germany and the UAE,
read at 64 sites at once on the search host. The first ran whole on the code before its review fixes. The second ran on the final
code and was stopped at 5,362 sites when the work moved to reading one search's list fast (below). Shares are of all companies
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
- Memory: about 300 MB while crawling at 200 sites at once; the proof's sampling query peaks at 1.6 GB.

**One search's list.** On the 1,000 companies of one search's list (the list the batched-read speed test on #2550 used), at 200 sites
at once: 958 sites done in 80 seconds and all 1,000 in 393 (the last ones ask for up to 60 seconds between requests in robots.txt).
777 read, 523 with an own-domain email, 640 with any email, 225 with a named person, 609 with a phone, with no model call.
