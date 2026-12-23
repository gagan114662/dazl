# The company base (#1910)

A search returns every business of the kinds it asks for in its area, in one go, from Overture Maps open data. They are shown as
companies that fit. They are never leads on that alone: the data has no date and no buying signal, and its emails are as listed and
unchecked. Ready keeps its own rules (`web/lib/scan`). The research then works through the list, best first.

## How a search uses it

1. `web/lib/search/company-base.ts` asks the model one short question beside the search plan: which of the data's own categories are the
   buyers, which are the seller's rivals, which places, and whether chains are unwanted. The answer is held to the names in the data.
   No category is ever chosen by a table in the code.
2. Each place is resolved by the existing OpenStreetMap lookup (`resolvePlace`, `free-buyer-lanes.ts`) to its real boundary and country.
3. `ops/company_base.py` on the search host reads the businesses inside that boundary, merges duplicates, leaves out the seller, its
   rivals, known companies and permanently closed places, sorts them and keeps the list as one file.
4. The list's id and counts are saved in `scan_jobs.live_progress` at once, so they outlive research that fails. No schema change.
5. With 40 or more companies that have their own website, the web is not searched for companies. With fewer it is, as well. A request
   about an event or named people still starts on the web. At most 40 listed companies are researched, fewer once the search has its
   ready leads.
6. `GET /api/scan/companies` gives one page of 50. The page never holds more than that.

## The people on each company's own pages (#2550)

Beside the research, every listed company with a website of its own has its pages read for the people they print.

1. The search service on the search host (`ops/list_pages.py`, in `ops/transport_launcher.py`) reads the list's websites, in the
   list's order and 40 at once, through `ops/company_pages.py`: the home page and up to three team, about or contact pages, with TLS
   checked. It sends each site on as soon as it is read, one JSON line a site, without its scripts, styles and comments. A website
   listed for two companies is read and sent once. On 167 saved
   pages that left the text the search reads unchanged and cut 30.4 MB to 12.9 MB.
2. The search asks the team read (`web/lib/search/team-read.ts`) about four companies at a time and three questions at once, on the
   small model, through the gateway's subscription call. The gateway answers eight questions at a time for all searches, and a
   search's research asks three at a time, so a search uses six and two searches still fit. The answer is a line per person and per shared address, so a line the model breaks
   costs only that line. A person is kept when a page prints the name, a title when the page prints it beside the name, and an address
   only when that page prints it whole, on the company's own domain, in that person's own entry. No address is built from a name.
3. Each company's checked people go back to the search host (`POST /companies/{list}/people`), which keeps them only for a site it
   sent that list, and the company list shows them under each company whose website is its own as "On its website".
4. The read may spend 40% of the search's spending limit, priced at the model's list price: a question is asked only when its worst
   cost fits beside what is spent and what the questions still out may cost. It stops after 15 minutes or three minutes before the
   search's own time ends. A refused budget, an unknown charge or a stopped search stops it; a stopped read still waits for the
   questions it has out. The research does not wait for it; the search ends once the last answer is saved.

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
| United States, hotels (timing only) | 67,226 | 35,512 | 25,471 | 14.6 | not measured | not read |

The weak spot is the UK: the data files holiday cottages and serviced flats under `hotel`. The research's own fit check is what sorts
those out; the list does not.

## Licence and attribution

Overture's own page: https://docs.overturemaps.org/attribution/ . Places data is under CDLA Permissive 2.0 (Meta, Microsoft and others),
Apache 2.0 (Foursquare, with a notice to keep: https://opensource.foursquare.com/places-notice-txt/) and CC0 (AllThePlaces). It holds no
OpenStreetMap data. Boundaries come from OpenStreetMap (ODbL). The credit is under every list, and the notice is in `web/NOTICE`.

## Install

Search host (dazl-box), as the user that runs `dazl-buyer-gateway`, from a checkout of the release:

```sh
python3 -m venv ~/.local/share/dazl-company-base/venv
~/.local/share/dazl-company-base/venv/bin/pip install duckdb==2.0.1 aiohttp
install -m 644 ops/company_base.py ~/.local/share/dazl-company-base/company_base.py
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

Production: only the normal release. Check the tunnel with `curl -s 127.0.0.1:18902/companies/categories | head -c 100`. To switch the
list off, set `DAZL_COMPANY_LIST=0` and restart; to keep the list but not read its websites, set `DAZL_TEAM_READ=0`.
