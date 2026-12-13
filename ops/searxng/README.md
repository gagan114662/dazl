# Free search engines behind the buyer-search bridge

The bridge (`ops/free_buyer_sources.py`, port 48903) asks a local SearXNG container (`dazl-buyer-searx`, port 48902) for one
engine at a time. No engine here needs a key or an account.

`settings.yml` is the proposed SearXNG settings file; `settings.diff` is the same change as a patch against the file that is
live today. Neither has been applied to the running container. The secret key is not in this repository: the patch leaves
the live key line untouched.

## Probe from the OVH server, 2026-12-13

One query per engine (`commercial cleaning companies Oakville Ontario`), four seconds apart, 23 engine queries in all.
"Related" is the bridge's own test (`related()`): do the results share the query's words.

| Engine | Result | In the rotation |
| --- | --- | --- |
| yandex | 15 results, related | yes (already) |
| duckduckgo | 10 results, related | yes (already) |
| seznam | 6 results, related | yes (already) |
| brave | suspended at probe time (`too many requests`) | yes (already) |
| google cse | suspended at probe time (`too many requests`) | yes (already) |
| naver | 12 and 17 results, related, on two general queries; 0 results for a `site:linkedin.com/in` query | **added** (`searxng-naver`) |
| mojeek | 10 results, related, on the first query; `access denied` on the second, four seconds later | known, off unless named in `DAZL_SEARCH_EXTRA_SOURCES` |
| bing | 11 results, unrelated (Microsoft support pages) | no |
| yahoo | 10 results, unrelated (dictionary pages) | no |
| mwmbl | 2 results, both spam blogs | no |
| qwant | `access denied` | no |
| yep | `access denied` | no |
| google (HTML) | `access denied` | no |
| duckduckgo web | 0 results | no |
| startpage | `CAPTCHA` | no |
| dogpile | `access denied` | no |
| swisscows | `access denied` | no |
| marginalia | will not load without an API key | no (keys are not allowed) |
| presearch | no such engine in this SearXNG build | no |

Naver is loaded by the live container already (switched off, not inactive), and SearXNG answers a request that names a
switched-off engine, so `searxng-naver` works before this file is applied. Mojeek is `inactive` by default and is not
loaded at all until the settings change is applied. Asking SearXNG for an engine it has not loaded makes it answer from
its whole default pool; the bridge treats such an answer as "not loaded" and rests the source for fifteen minutes.

## Applying it (operator; restarts the search container for a few seconds)

    cp /home/ubuntu/dazl-buyer-search-config/settings.yml /home/ubuntu/dazl-buyer-search-config/settings.yml.bak-$(date -u +%Y%m%dT%H%M%SZ)
    sudo patch /home/ubuntu/dazl-buyer-search-config/settings.yml < ops/searxng/settings.diff
    docker restart dazl-buyer-searx
    curl -s http://127.0.0.1:48902/config | python3 -c "import json,sys;print([(e['name'],e['enabled'],e['timeout']) for e in json.load(sys.stdin)['engines'] if e['name'] in ('naver','mojeek','seznam')])"

Expected: all three listed as enabled with a 6.0 second timeout. To let the bridge ask Mojeek afterwards, add
`DAZL_SEARCH_EXTRA_SOURCES=searxng-mojeek` to the bridge's environment and restart it.

The patched file was checked on a throwaway container of the same image on another port (patch applies, key line
unchanged, container starts, the three engines report enabled with the 6 second timeout); that container is gone.
