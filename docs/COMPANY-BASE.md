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
`/companies` on) and `dazl-buyer-agent-gateway` (`ops/hermes_buyer_gateway.py`, which answers `buyer_company_kinds`). Until both are
moved, searches work as before without a list.

Production: only the normal release. Check the tunnel with `curl -s 127.0.0.1:18902/companies/categories | head -c 100`. To switch the
list off, set `DAZL_COMPANY_LIST=0` and restart.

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

Measured on 2026-12-23 with the four newest data sets (2025 Q4 to 2026 Q3) and the copy of release 2026-12-16.0, on the busy build box:

| Filings kept | Read (s) | Join (s) | Companies given a signal | By phone | By town | Name shared in one town (left out) | No match | Outside the US | Store |
|---|---|---|---|---|---|---|---|---|---|
| 17,796 (13,946 funding, 3,194 offering, 656 acquisition) | 5.8 | 192 (650 MB) | 1,098 | 604 | 527 | 33 | 15,575 | 1,057 | 10 MB |

Twenty joins were drawn at random, ten by phone and ten by town. In all 20, the filing's page on sec.gov names the filer and states
the stored date, and the company of the base has the filer's name and town. Of the 18 with a website, 15 home pages name the company,
1 is the practice group the filer belongs to, 1 has no title and 1 refused the request. Only 273 of the signals were under 90 days
old on that day, because the newest data set ends on 30 September. Fresher filings need SEC's daily index, a later change.

Run it as the user that runs `dazl-company-base`, one heavy job at a time (the join reads every US row of the copy):

```sh
install -m 644 ops/company_signals.py ~/.local/share/dazl-company-base/company_signals.py
~/.local/share/dazl-company-base/venv/bin/python ~/.local/share/dazl-company-base/company_signals.py ingest 4   # newest 4 quarters not read yet
~/.local/share/dazl-company-base/venv/bin/python ~/.local/share/dazl-company-base/company_signals.py join       # for the copy in use
~/.local/share/dazl-company-base/venv/bin/python ~/.local/share/dazl-company-base/company_signals.py report     # counts only
```
