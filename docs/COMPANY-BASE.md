# The company base (#1910)

A search returns every business of the kinds it asks for in its area, in one go, from Overture Maps open data. They are shown as
companies that fit. They are never leads on that alone: the data has no date and no buying signal, and its emails are as listed and
unchecked. Ready keeps its own rules (`web/lib/scan`). The research then works through the list, best first.

## How a search uses it

1. `web/lib/search/company-base.ts` asks the model one short question beside the search plan: which of the data's own categories are the
   buyers, which are the seller's rivals, which places, and whether chains are unwanted. The answer is held to the names in the data.
   No category is ever chosen by a table in the code. Once the list is made, the model is asked once more, in the same answer shape,
   with the first eight businesses of the list under each chosen kind (#2672). A kind whose businesses shown are mostly not the
   customer the request names is dropped and the list is made again without it; with no kind left there is no list. A kind with no
   business among the list's first 400 stays as chosen, and so does every kind when the check fails or its answer is unreadable.
2. Each place is resolved by the existing OpenStreetMap lookup (`resolvePlace`, `free-buyer-lanes.ts`) to its real boundary and country.
3. `ops/company_base.py` on the search host reads every business inside that boundary, however many, merges duplicates, leaves out the
   seller, its rivals, known companies and permanently closed places, sorts them and keeps the list as one file. The list is made in
   DuckDB under a 1.5 GB memory limit, which keeps what does not fit on disk meanwhile, so a list of millions takes the same memory as
   one of thousands.
4. The list's id and counts are saved in `scan_jobs.live_progress` at once, so they outlive research that fails. No schema change.
5. With 40 or more companies that have their own website, the web is not searched for companies. With fewer it is, as well. A request
   about an event or named people still starts on the web. At most 40 listed companies are researched, fewer once the search has its
   ready leads.
6. `GET /api/scan/companies` gives one page of 50. The page never holds more than that.
7. `GET /api/scan/companies/export` downloads every company the list keeps as one CSV file (#2550), with the email and phone as listed
   and unchecked. It reads the whole list in one answer (`GET /companies/{id}/rows`: the kept file as it is, still compressed). A page
   re-reads the list from its start, so reading a whole list in pages takes time that grows with its square: 92,122 companies took
   33 s in pages and 2.8 s in one answer, on the search host (2026-12-23). A service with a page cache (item 8) sends each row joined
   with its website contacts instead, compressed again as it is read and sent at least once a second. A search host without that
   answer is read in pages of 400.
   An answer that fails part-way breaks the download instead of leaving it shorter than the list.
8. Each company of a page and of the download carries what its own website publishes (#2550): the emails at its own domain and the
   phones its pages show, each with the page it is on, and the day the site was read (UTC). `ops/company_base.py` reads them from a page
   cache of raw HTML through `site_contacts` in `ops/contact_crawler.py` and fetches nothing itself. The service opens the cache at
   `DAZL_COMPANY_PAGES`, by default `~/.local/share/dazl-company-base/pages.sqlite`; its folder needs `company_pages.py` and
   `contact_crawler.py` beside `company_base.py`, and the host needs the `publicsuffix` package. Until something fills that cache
   (`company_pages.read_site`, then `Cache.put`) a company shows none. A company listed by a page further into a site than its
   front page shows none unless the site carries its name or listed email. A row carries at most 20 emails and 20 phones. The web keeps an email only at the company's own registrable
   domain and anything only from a page on that domain (over https, or http where only http answers); a same name under another ending
   is another owner. Reading takes about 14 ms a page; the answer for each site is kept in memory for the last 100,000 sites read.

## The people on each company's own pages (#2550)

Beside the research, every listed company with a website of its own has its pages read for the people they print.

1. The search service on the search host (`ops/list_pages.py`, in `ops/transport_launcher.py`) reads the list's websites, in the
   list's order and 40 at once, through `ops/company_pages.py`: the home page and up to three team, about or contact pages, with TLS
   checked. It sends each site on as soon as it is read, one JSON line a site, without its scripts, styles and comments. A website
   listed for two companies is read and sent once. On 167 saved
   pages that left the text the search reads unchanged and cut 30.4 MB to 12.9 MB.
2. The search asks the team read (`web/lib/search/team-read.ts`) about four companies at a time and three questions at once, on the
   small model, through the gateway's subscription call, with the model's thinking turned off: the answer is copied, not reasoned. The gateway answers eight questions at a time for all searches, and a
   search's research asks three at a time, so a search uses six and two searches still fit. The answer is a line per person and per shared address, so a line the model breaks
   costs only that line, and an answer with no such line (prose or a refusal) is asked once more, within the read's share of the spending limit. A person is kept when a page prints the name, a title when the page prints it beside the name, and an address
   only when that page prints it whole, on the company's own domain, in that person's own entry. No address is built from a name.
3. Each company's checked people go back to the search host (`POST /companies/{list}/people`), which keeps them only for a site it
   sent that list, and the company list shows them under each company whose website is its own as "On its website".
   A lead whose research named one of them and found no address of theirs takes the address the read kept for them, cited to the
   page that prints it, when it is on the company's own domain and carries their name (`withTeamEmail`, #2606).
4. The read may spend 40% of the search's spending limit, priced at the model's list price: a question is asked only when its worst
   cost fits beside what is spent and what the questions still out may cost. It stops after 15 minutes or three minutes before the
   search's own time ends. A refused budget, an unknown charge or a stopped search stops it; a stopped read still waits for the
   questions it has out. The research does not wait for it; the search ends once the last answer is saved. While it runs it renews
   the search's lease every 30 seconds, since a search whose research is done waits for it alone and the host may send no site for
   minutes; a renewal that fails stops it as a stopped search.

The pages and the checked reads stay on the search host in one SQLite file (`DAZL_COMPANY_PAGES`, by default
`~/.local/share/dazl-company-base/pages.sqlite`), each page's HTML whole, under the website's host without `www.`. A site read in the
last 7 days, or the last day after a failed read, is not fetched again. The file holds what companies publish, people's names and
addresses included, and no account's data; only a search's own companies are sent to it.

Measured on the search host, 2026-12-23, on the operator's plan through a private copy of the gateway and the search service (Toronto,
15 kinds of local business, 7,237 with a website):

| Companies | Sites read | With a named person | With an address | Questions | Tokens in / out | List price | First answer (s) | All (s) |
|---|---|---|---|---|---|---|---|---|
| 60 | 53 | 28 | 27 | 16 | 95,080 / 4,566 | US$0.12 | 5.1 | 13.7 |

## Where it runs, and why

On the search host (dazl-box), as its own service with its own memory limit. Production has 3.8 GB of memory and 5 GB of free disk, and
the gateway's service is limited to 512 MB, so neither can hold it. Production reaches it through the search service's existing tunnel
(127.0.0.1:18902, `/companies`), so production needs no new port, package or setting. If it is away, a search works as it did before.

The service copies the needed columns of a release to local disk. Reading the public bucket directly took 32 s for Germany and did not
finish in about 3 minutes for hotels in the whole US. Overture also removes old releases, so a copy keeps working.

## Storage

- Production: under 1 KB a search.
- Search host: the copy of the data, and one compressed file a list (77 KB for 940 companies, 3.5 MB for 43,483). Lists are removed,
  longest unopened first, above 2 GB. A removed list says so on the page and its counts stay.
- While a list is made, its working files are in `building/` beside the lists and are removed when it is done, or when the service
  starts after a stop. A list is not made, and stops, when it would leave less than 3 GB of disk free; the search then has no list.
- A new copy is complete before the old one is removed, so both need room for a while; `refresh` refuses to start under 8 GB free.

## Confidence cut: 0.6

Overture's score says only whether a place exists. Random rows were read in six bands for Hamilton and Dubai (12 a band). Below 0.6 most
rows were single practitioners and agents, event tents and entries with no website or address. From 0.6 up most were ordinary
businesses. The cut keeps 84% of the rows read in Hamilton and 70% in Dubai. Whether the businesses still exist was not checked.

## Measured

2026-12-23, release 2026-12-16.0 (64,085,957 places copied, 4.0 GB, about 20 minutes), on the busy build box. The model's choice of kinds
was asked once a case on the operator's plan and replayed for the timings; "list ready" is that answer's own time plus the rest. "Fit"
is 25 random rows judged from their name, category and address only; no website was opened.

| Search | Companies | Own website | Listed email | Read (s) | List ready (s) | Fit of 25 |
|---|---|---|---|---|---|---|
| Hamilton, window cleaning | 10,368 | 6,327 | 3,750 | 1.9 | 12.9 | 21 |
| Toronto, restaurants | 9,209 | 4,684 | 2,643 | 1.4 | 4.7 | 23 |
| Texas, physio clinics | 2,274 | 1,488 | 833 | 2.0 | 5.4 | 19 |
| UK, independent hotels | 29,185 | 17,895 | 10,613 | 5.6 | 8.9 | 13 |
| Dubai, offices | 940 | 634 | 414 | 0.5 | 3.8 | 22 |
| Germany, manufacturers | 43,479 | 33,718 | 10,210 | 6.6 | 10.4 | 19 |

Large areas, 2026-12-23, the same release, one list at a time under the service's own memory limit (2.5 GB) on the busy build box,
run at low priority. Every listing is read and every company kept; a page deep in the list reads in about 3 s.

| Search | Listings | Companies | Made in (s) | Peak memory | Working disk | List file |
|---|---|---|---|---|---|---|
| United States, hotels | 103,609 | 66,039 | 10.5 | 388 MB | 26 MB | 5.8 MB |
| United States, restaurants | 1,059,404 | 799,872 | 49.9 | 1,554 MB | 351 MB | 66.9 MB |
| United States, food and drink | 1,861,476 | 1,290,752 | 88.0 | 1,618 MB | 972 MB | 109.6 MB |
| Germany, services and business | 1,531,547 | 1,289,462 | 101.9 | 1,625 MB | 645 MB | 116.1 MB |

Far past that, on the same box and limit (2026-12-23): 9,633,530 listings (US food, shops, services and business) made 6,612,593
companies in 983 s, peak memory 1.9 GB and 11 GB of working disk. Every kind in the whole US (about 16 million listings) ran out of
the 16 GB of working disk after 565 s and stopped with no list and no memory kill: memory stays bounded, disk and time do not.

A search waits 90 s for its list. A list that takes longer is still made and kept, so the same question asked again gets it at once,
but the first search goes on without it, and other searches' lists wait while it is made (one is made at a time).

The whole-list answer (item 7) sends a kept file of 1.29 million companies at once as it is. Joined with website contacts, as the
service sends it, the same list took 182 s, a part every second, at 71 MB of memory (2026-12-24, with an empty page cache).

The weak spot is the UK: the data files holiday cottages and serviced flats under `hotel`. The research's own fit check is what sorts
those out; the list does not.

## Email quality (#2550 step 3)

`web/scripts/email-quality.mts` gives every address in a contacts file (the base's listed emails, or the contact crawler's) what free
checks can say about it, from `web/lib/people/email-quality.ts`:

- **kind:** `person` when the address carries the name of the person its source names beside it, `role` for a shared or function desk
  (the lead card's and the draft check's own rules), `unnamed` otherwise. A listing names nobody, so its addresses are never `person`.
- **own_domain:** the address is on the company's own website domain.
- **mx:** the DNS mail-server reading of its domain (`mx_found` or `no_mx`, the words a recorded deliverability check uses) and when it
  was taken. A lookup that did not finish records nothing and is asked again on the next run. Nothing opens a mail server or sends mail.
- **source** and **seen_at:** the page or listing that printed it, and when that was read. A line without them is refused.

The address is the one its source printed; nothing builds or alters one. Each domain is asked once. Finished readings are appended to a
domains file as they are taken, so a stopped run asks again only what it did not finish, and a reading older than 30 days is retaken. The
files hold addresses and stay on the search host.

Measured 2026-12-23 on 10,000 companies with a listed email (2,000 each, a fixed random pick), release 2026-12-16.0, 32 lookups at once
through the host's own resolver: 6,196 domains in 24 s (259 a second, 135 MB peak); a second run asked only the 36 unfinished ones.
Readings take about 89 MB a million domains; the annotated file about 514 MB a million addresses, or 66 MB written as `.gz`.

| Country | Addresses | `mx_found` | `no_mx` | Not finished | `role` | On own domain |
|---|---|---|---|---|---|---|
| AE | 1,999 | 1,846 | 144 | 9 | 804 | 797 |
| CA | 2,000 | 1,945 | 49 | 6 | 716 | 862 |
| DE | 1,995 | 1,854 | 136 | 5 | 1,057 | 1,095 |
| GB | 1,999 | 1,903 | 84 | 12 | 779 | 850 |
| US | 2,000 | 1,914 | 82 | 4 | 431 | 688 |
| All | 9,993 | 9,462 (94.7%) | 495 | 36 | 3,787 (37.9%) | 4,292 (43.0%) |

Seven listed values were not one whole address and were refused. A mail server for the domain says nothing about the mailbox itself.

## Held-out quality measure (#2550 step 5)

`web/scripts/held-out.mts` judges a held-out sample of the base on each company's own website, with the crawl's own site reader (robots,
the home page, contact and team pages, two seconds between pages of one site), from `web/lib/people/held-out.ts`:

- **Right company:** the home page names the company, by the crawl's own name rule.
- **Working contact:** a contact the base holds is printed on the site now: an email whose domain has a mail server, or the phone.
- **Named person:** the base holds a person's own address for it, and the site prints both that address and the person's name.

A site that cannot be read is unknown on all three and records the crawl's reason. A rate is passes over sites read. Only each company's
own site is opened, and nothing is sent to anybody. The sample, its seed and the judged file stay in
`~/.local/share/dazl-company-base/held-out` on the search host. Nobody tuning the base sees the seed, and the published table holds counts
only.

Draw N companies with a website for each top-level category and country (here 8, in five countries):

```sh
H=~/.local/share/dazl-company-base/held-out; mkdir -p -m 700 $H; [ -f $H/seed ] || (umask 077; openssl rand -hex 8 > $H/seed)
~/.local/share/dazl-company-base/venv/bin/python -I - ~/.cache/dazl-company-base/places-2026-12-16.0 $H/seed 8 CA,US,GB,DE,AE \
  $H/sample-2026-12-16.0.jsonl <<'EOF'
import duckdb, json, sys
base, seed, n, countries, out = sys.argv[1], open(sys.argv[2]).read().strip(), int(sys.argv[3]), sys.argv[4].split(','), sys.argv[5]
c = duckdb.connect(); c.execute("set memory_limit='1200MB'; set threads=2")
rows = c.execute(f"""select id, name, website, country, kinds[1], email, phone from (select *, row_number() over
  (partition by kinds[1], country order by hash(id || ?)) k from read_parquet('{base}/*.parquet') where website is not null
  and len(kinds) > 0 and country in (select unnest(?::varchar[]))) where k <= ? order by kinds[1], country, k""", [seed, countries, n]).fetchall()
listing = {'source': 'overture 2026-12-16.0 listing', 'seen_at': 1797379200}
with open(out, 'w') as f:
  for id, name, website, country, segment, email, phone in rows:
    f.write(json.dumps({'company_id': id, 'name': name, 'website': website, 'country': country, 'segment': segment,
      'contacts': [dict(listing, email=email)] * bool(email) + [dict(listing, phone=phone)] * bool(phone)}) + '\n')
EOF
cd web && node --experimental-strip-types --no-warnings scripts/held-out.mts judge $H/sample-2026-12-16.0.jsonl $H/judged-2026-12-16.0.jsonl 16
node --experimental-strip-types --no-warnings scripts/held-out.mts rates $H/judged-2026-12-16.0.jsonl
```

The draw takes about 8 minutes under `~/bin/heavy`. Judging 523 companies, 16 at once, takes about 6 minutes. A stopped run judges only
what it has no line for.

Measured 2026-12-23 on release 2026-12-16.0: 523 companies, 8 for each of 13 categories in each country, plus three rare categories with
one each. The rates are passes over the 271 sites read. Repeat runs of the same sample agreed on 511 and 512 of 523 verdicts.

| Country | Companies | Site read | Right company | Working contact | Named person |
|---|---|---|---|---|---|
| AE | 104 | 57 | 36 (63%) | 31 (54%) | 0 (0%) |
| CA | 104 | 55 | 43 (78%) | 30 (55%) | 0 (0%) |
| DE | 104 | 61 | 34 (56%) | 35 (57%) | 0 (0%) |
| GB | 104 | 49 | 29 (59%) | 27 (55%) | 0 (0%) |
| US | 107 | 49 | 30 (61%) | 27 (55%) | 0 (0%) |
| All | 523 | 271 | 172 (63%) | 150 (55%) | 0 (0%) |

| Category | Companies | Site read | Right company | Working contact |
|---|---|---|---|---|
| arts_and_entertainment | 40 | 19 | 14 (74%) | 12 (63%) |
| community_and_government | 40 | 20 | 12 (60%) | 10 (50%) |
| cultural_and_historic | 40 | 18 | 10 (56%) | 10 (56%) |
| education | 40 | 20 | 14 (70%) | 11 (55%) |
| food_and_drink | 40 | 18 | 10 (56%) | 6 (33%) |
| geographic_entities | 40 | 24 | 12 (50%) | 10 (42%) |
| health_care | 40 | 18 | 8 (44%) | 11 (61%) |
| lifestyle_services | 40 | 23 | 14 (61%) | 11 (48%) |
| lodging | 40 | 26 | 18 (69%) | 17 (65%) |
| services_and_business | 40 | 22 | 18 (82%) | 16 (73%) |
| shopping | 40 | 18 | 13 (72%) | 10 (56%) |
| sports_and_recreation | 40 | 24 | 17 (71%) | 16 (67%) |
| travel_and_transportation | 40 | 21 | 12 (57%) | 10 (48%) |

The `rates` command also prints each category in each country. Eight companies a cell are too few to compare one cell with another.

- **Named person** is 0% because the base names nobody. A contact file that names people, such as the contact crawler's, is judged the
  same way.
- **Right company** is a lower bound. A hand check of 8 fails found 4 were the right company: the name in another word order, one more word,
  or extra words in the listing name. The other 4 were other pages, such as an encyclopedia article, a parent site or another club.
- **Sites not read** were 252: robots file unreachable 142, home page unreachable 87, robots refused 11, robots error 8, no usable website 4.
  A hand check of 30 of them found 6 down or with no domain. Of the other 24, 6 answered only over `http`, 7 redirected, 7 refused
  automatic readers (403 or 401), and 4 answered with another error or did not answer the crawl in time. The crawl's reader opens only
  `https` pages and follows at most two redirects, so the site-read rate also measures that reader.

## Reading a listed company's own pages: the accuracy set (#2550)

A fixed set of companies from the base whose own pages were saved once and labelled, so any reader of those pages is scored on the
same pages: the product's site reader (`crawlSite` in `web/lib/connectors/sitecrawl.ts`, run as crawlJob runs it, with a search's buyer
roles when given, the strict own-card rule for a person's address and the shared-mailbox rule) and the fast read of #2550 (branch `spike/fast-company-read`: the home page and up to three team, about or contact
pages, one small-model call for eight companies).

- **Drawn:** `set-2026-12-23` holds 90 companies: three a cell, six categories by five places in five countries, chosen by a seeded
  order among the companies with their own website in the first 400 of each list (lists are sorted best first). The held-out email quality sample is left out, so it stays unseen.
- **Saved:** every answer the site reader asked for, robots.txt included, and every page the fast read asks for, once. 66 companies had
  at least one readable page (366 pages); the other 24 did not answer or showed no readable page.
- **Labelled:** from plain-text copies of the saved pages only, before any reader ran, by six Claude labellers. A label lists the
  company's current staff the pages name (title and own address as printed), every address that reaches the company, and other
  addresses printed there (a web designer, a platform). `check` fails if a labelled name or whole address is not printed on a saved page; it passes on this set.
  After both readers ran, every disagreement was read against the pages. One label changed: a short first name the page also prints
  for the same person is now an alias.
- **Where:** on the search host, under `~/.local/share/dazl-company-base/read-accuracy/` (mode 0700). Pages, labels and rows hold names
  and addresses, so they are never committed, attached to CI or posted. Only counts are published.

```sh
cd web
node --experimental-strip-types --no-warnings scripts/read-accuracy.mts save <draw.json> <set-dir>     # fetches; once
node --experimental-strip-types --no-warnings scripts/read-accuracy.mts sheets <set-dir>               # text copies to label
node --experimental-strip-types --no-warnings scripts/read-accuracy.mts check <set-dir> <labels.jsonl>
node --experimental-strip-types --no-warnings scripts/read-accuracy.mts old <set-dir> <rows.jsonl> [concurrency] ['role; role']
python3 ../ops/fast_read_replay.py <fast_company_read.py> <set-dir> <rows.jsonl>                        # no fetch; model calls
node --experimental-strip-types --no-warnings scripts/read-accuracy.mts score <set-dir> <labels.jsonl> old=<rows> fast=<rows>
```

A reader that is neither writes one JSON line a company (`company_id`, `people` [{`name`, `title`, `email`}], `emails`) and is scored by
`score`. Replays fetch nothing and make no model call except the fast read's own, so they measure what a reader finds, not how fast. A
replay that reports pages asked for but never saved read less than a live run would, so its scores are not comparable. The site
reader's rows are what it finds on the pages (three people and every company mailbox), before crawlJob keeps one buyer and one company
route for a lead.

Measured 2026-12-23 on the 66 companies (site reader as of #2559; the fast read made 8 model calls, 53,679 tokens in and 5,525 out, on
the operator's Claude plan). "Found" is the share of companies whose pages print one that the reader returned at least once; "right /
returned" is the share of what it returned that the label holds. A title counts only where the label has one. "Not on any page" counts
returned names and addresses no saved page prints.

| Reader | Right person found | Right people / returned | Right titles | Person email found | Right person emails / returned | Right email found | Right emails / returned | Not on any page |
|---|---|---|---|---|---|---|---|---|
| Site reader | 8 of 45 (18%) | 10 of 10 (100%) | 7 of 8 (88%) | 0 of 9 (0%) | 0 of 0 | 42 of 53 (79%) | 46 of 46 (100%) | 0 |
| Fast read | 33 of 45 (73%) | 57 of 58 (98%) | 40 of 47 (85%) | 3 of 9 (33%) | 5 of 6 (83%) | 37 of 53 (70%) | 40 of 41 (98%) | 0 |

The fast read finds people at four times the site reader's rate, with one wrong person (a firm's name read as a person). It finds a
company address slightly less often. Of the 12 companies where it found nobody, 8 name their people only on pages it does not open
(mostly a legal notice page), 3 on its pages but outside its 3,500-character excerpt, and 1 by a first name only. Of the 16 where it
found no company address, 14 print it only on pages it does not open or behind Cloudflare's address hiding, which it does not decode
(8 of those 14 sites use it), and 2 show no text. It also reads pages without asking robots.txt; the site reader asks.

## Licence and attribution

Overture's own page: https://docs.overturemaps.org/attribution/ . Places data is under CDLA Permissive 2.0 (Meta, Microsoft and others),
Apache 2.0 (Foursquare, with a notice to keep: https://opensource.foursquare.com/places-notice-txt/) and CC0 (AllThePlaces). It holds no
OpenStreetMap data. Boundaries come from OpenStreetMap (ODbL). The credit is under every list, and the notice is in `web/NOTICE`.

## Install

Search host (dazl-box), as the user that runs `dazl-buyer-gateway`, from a checkout of the release. The service opens its page cache
through `company_pages.py` and reads it through `contact_crawler.py`, so all three files go in its folder; without them it stops at
start. The host also needs Ubuntu's `publicsuffix` package, which `company_pages.py` reads to tell who owns a site.

```sh
python3 -m venv ~/.local/share/dazl-company-base/venv
~/.local/share/dazl-company-base/venv/bin/pip install duckdb==2.0.1 aiohttp
install -m 644 ops/company_base.py ~/.local/share/dazl-company-base/company_base.py
install -m 644 ops/company_pages.py ~/.local/share/dazl-company-base/company_pages.py
install -m 644 ops/contact_crawler.py ~/.local/share/dazl-company-base/contact_crawler.py
install -m 644 ops/dazl-company-base*.service ops/dazl-company-base-refresh.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user start --no-block dazl-company-base-refresh.service   # about 20 minutes, once
systemctl --user enable --now dazl-company-base.service dazl-company-base-refresh.timer
curl -s 127.0.0.1:48904/companies/categories | head -c 100            # a release and its categories
```

Then move both gateway services to this release, with no search running: `dazl-buyer-gateway` (`ops/transport_launcher.py`, which passes
`/companies` on and reads the list's websites; it imports `ops/list_pages.py`, `ops/company_pages.py` and `ops/company_base.py`, which
go into its folder beside it, or it does not start) and `dazl-buyer-agent-gateway` (`ops/hermes_buyer_gateway.py`, which answers
`buyer_company_kinds` and `buyer_team_read`). Until both are moved, searches work as before without a list or without its team pages.

A release that changes `ops/company_base.py`, `ops/company_pages.py`, `ops/contact_crawler.py` or `ops/transport_launcher.py` needs
them installed and restarted the same way: `install` the three company base files as above and
`systemctl --user restart dazl-company-base.service`, then move `dazl-buyer-gateway` with no search
running. `curl -s 127.0.0.1:48903/companies/000000000000000000000000/rows` answers `{"error": "list_not_kept"}` once both have the
whole-list answer, and `404: Not Found` before; until then a download is read in pages.

Production: only the normal release. Check the tunnel with `curl -s 127.0.0.1:18902/companies/categories | head -c 100`. To switch the
list off, set `DAZL_COMPANY_LIST=0` and restart; to keep the list but not read its websites, set `DAZL_TEAM_READ=0`.

## Dated signals (#2550, step 4)

`ops/company_signals.py` reads public, dated events in bulk, ahead of any search, and joins each one to a company of the base. It
uses no key, no model and no paid call. A signal keeps the date its source states for it and the public page that shows it. A
date the source does not clearly state is left out, never guessed.

A signal joins a company only when both carry the same name (legal form, punctuation and a leading "the" aside) and the same
phone number, or the same town when only one company there has that name. Rows there count as one company only when they share
a website that carries that name; pages on a site of many businesses count as separate companies. A name alone never joins: many
companies share one, and a signal on the wrong company would give it a false date.

The first source is SEC's quarterly Form D data sets (US companies). Each original Form D a company files is one signal: `funding`
when money was raised, `offering` when nothing is sold yet, or `acquisition` when the shares were issued to buy another company. It
is dated by SEC's filing date and carries the date of first sale when the form states one no later than the filing, the amount sold,
and the filing's page on sec.gov. Investment funds and amendments are left out. A data set whose columns changed, or that gives no
signal at all, is refused whole and not marked read. Searches do not read the signals yet; showing them on the list is a later change.

SEC publishes a quarter's data set weeks after the quarter ends, so the filings made since the newest data set are read day by day
from EDGAR's daily index: each finished day's list of filings, then each original Form D's own document, read into the same signal
and dated by the filing day the index states. A day counts as finished once it is over in New York. A day is stored whole or not at
all: an answer that is not the day's index or a Form D document, or any error other than a missing filing, stops the run, and the
next run reads that day again. A day missing a filing waits a week for it, after which that filing is taken as withdrawn and left out.
A day whose documents all answer as missing is left unread and tried again.

Measured on 2026-12-23 with the four newest data sets (2025 Q4 to 2026 Q3) and the copy of release 2026-12-16.0, on the busy build box:

| Filings kept | Read (s) | Join (s) | Companies given a signal | By phone | By town | Name shared in one town (left out) | No match | Outside the US | Store |
|---|---|---|---|---|---|---|---|---|---|
| 17,796 (13,946 funding, 3,194 offering, 656 acquisition) | 5.8 | 192 (650 MB) | 1,098 | 604 | 527 | 33 | 15,575 | 1,057 | 10 MB |

Twenty joins were drawn at random, ten by phone and ten by town. In all 20, the filing's page on sec.gov names the filer and states
the stored date, and the company of the base has the filer's name and town. Of the 18 with a website, 15 home pages name the company,
1 is the practice group the filer belongs to, 1 has no title and 1 refused the request. Only 273 of the signals were under 90 days
old on that day, because the newest data set ends on 30 September.

Measured the same day with every finished day since (56 days, 1 October to 22 December) and a join of all signals:

| Filings kept from the days | Read (min) | Join (s) | Companies given a signal | By phone | By town | Name shared in one town (left out) | Store |
|---|---|---|---|---|---|---|---|
| 4,152 (3,241 funding, 749 offering, 162 acquisition) | 61 (30 MB) | 285 (690 MB) | 1,218 | 708 | 620 | 38 | 13 MB |

Two filings were missing at SEC and no document was unreadable. Signals under 90 days old went from 273 to 4,425, and companies
with one from 13 to 192. The first read of twelve weeks of days takes about an hour; after that a run reads each new day in about
a minute. Twenty joins of the new filings were drawn at random, ten by phone and ten by town. In all 20, the filing's page on
sec.gov names the filer and states the stored date. The company of the base has the filer's name in all 20 and its town in 18; the
other 2 share its phone and are listed in a nearby town. Of the 17 with a website, 12 home pages name the company, 1 names only a
product, 3 have no title and 1 refused the request.

Run it as the user that runs `dazl-company-base`, one heavy job at a time (the join reads every US row of the copy):

```sh
install -m 644 ops/company_signals.py ~/.local/share/dazl-company-base/company_signals.py
~/.local/share/dazl-company-base/venv/bin/python ~/.local/share/dazl-company-base/company_signals.py ingest 4   # newest 4 quarters not read yet, then each finished day since
~/.local/share/dazl-company-base/venv/bin/python ~/.local/share/dazl-company-base/company_signals.py join       # for the copy in use
~/.local/share/dazl-company-base/venv/bin/python ~/.local/share/dazl-company-base/company_signals.py report     # counts only
```
