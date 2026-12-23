# The company base (#1910)

A search returns every business of the kinds it asks for in its area, in one go, from Overture Maps open data. They are shown as
companies that fit. They are never leads on that alone: the data has no date and no buying signal, and its emails are as listed and
unchecked. Ready keeps its own rules (`web/lib/scan`). The research then works through the list, best first.

## How a search uses it

1. `web/lib/search/company-base.ts` asks the model one short question beside the search plan: which of the data's own categories are the
   buyers, which are the seller's rivals, which places, and whether chains are unwanted. The answer is held to the names in the data.
   No category is ever chosen by a table in the code.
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

A search waits 90 s for its list. A list that takes longer is still made and kept, so the same question asked again gets it at once,
but the first search goes on without it, and other searches' lists wait while it is made (one is made at a time).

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
`/companies` on) and `dazl-buyer-agent-gateway` (`ops/hermes_buyer_gateway.py`, which answers `buyer_company_kinds`). Until both are
moved, searches work as before without a list.

Production: only the normal release. Check the tunnel with `curl -s 127.0.0.1:18902/companies/categories | head -c 100`. To switch the
list off, set `DAZL_COMPANY_LIST=0` and restart.
