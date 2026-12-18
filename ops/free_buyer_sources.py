"""Bounded free-source retrieval; no inference, credentials or paid API calls."""
import asyncio
import html
import json
import logging
import re
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from urllib.parse import urlsplit, parse_qs
# The Bing feed is no longer asked: from these servers it answers with unrelated foreign-language pages, which is worse than no answer.
# More than one engine must be able to answer: when only one does, every query lands on it and it starts refusing too.
SOURCES = ('searxng', 'searxng-google-cse', 'searxng-yandex', 'duckduckgo', 'searxng-duckduckgo', 'searxng-seznam')
# How many answers each source gave that had nothing to do with the question (see related): read by the operator, never by a search.
unrelated = {}
# A search locale is a language and a country, as `pl-PL`: the caller sends the place's own language, so the engines answer
# with that country's pages in that language. Without one, the engines are asked in English with no country, as before
# (2026-12-15: a search for plumbers in Kraków, asked in English, returned only US firms).
LOCALE = re.compile(r'[a-z]{2,3}-[A-Z]{2}')
# DuckDuckGo names its regions country first; a few of its codes are not the ISO ones.
DDG_REGION = {'en-GB': 'uk-en', 'ja-JP': 'jp-jp', 'ko-KR': 'kr-kr', 'nb-NO': 'no-no', 'zh-TW': 'tw-tzh', 'zh-HK': 'hk-tzh', 'sl-SI': 'sl-sl'}


def valid_locale(value):
    return isinstance(value, str) and bool(LOCALE.fullmatch(value))


def ddg_region(locale):
    if locale in DDG_REGION: return DDG_REGION[locale]
    language, country = locale.split('-')
    return country.lower() + '-' + language


def clean(rows):
    out = []
    for r in rows if isinstance(rows, list) else []:
        if not isinstance(r, dict): continue
        title, url, snippet = r.get('title'), r.get('url'), r.get('snippet')
        if not all(isinstance(v, str) for v in [title,url,snippet]): continue
        u = urlsplit(url)
        if u.scheme not in ['http','https'] or not u.hostname or u.username or u.password: continue
        out.append({'title': title[:300], 'url': url, 'snippet': snippet[:1000]})
        if len(out) == 12: break
    return out


def related(query, rows):
    """Whether a result set answers the query at all. A free engine that is being throttled sometimes answers with pages
    that have nothing to do with the question; such a set is not an answer, and the next source is asked instead.
    A row counts when it holds two of the query's own words (one, for a one-word query), compared by their first five
    letters so an ending does not matter; the set counts when a third of its rows do. Operators (site:, OR groups in
    brackets) are not words of the query. A query written without spaces between words is not judged."""
    if re.search('[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]', query): return True
    plain = re.sub(r'\([^)]*\)|\b\w+:\S+', ' ', query.lower())
    words = {w[:5] for w in re.findall(r'[^\W\d_]{4,}', plain) if w not in ('and', 'or')}
    if not words: return True
    need = min(2, len(words))
    def holds(row):
        text = ' '.join(str(row.get(k, '')) for k in ('title', 'url', 'snippet')).lower()
        return sum(1 for w in words if w in text) >= need
    return sum(1 for row in rows if holds(row)) * 3 >= len(rows)


def wanted_host(query):
    """The website a query asks about, when it names one: `site:host`, or the name of a network of personal profiles written
    as a word of the query. Engines differ in which websites they index; one that returns nothing from the website asked
    about has not answered that question, though it is not refusing."""
    m = re.search(r'\bsite:([a-z0-9.-]+\.[a-z]{2,})', query.lower())
    if m: return m.group(1).removeprefix('www.')
    return 'linkedin.com' if re.search(r'\blinkedin\b', query.lower()) else None


def on_host(rows, host):
    def of(row):
        try: return (urlsplit(str(row.get('url', ''))).hostname or '').lower()
        except ValueError: return ''
    return any(of(r) == host or of(r).endswith('.' + host) for r in rows)


class SearchState:
    """Shared between requests: remembers answers and leaves a refusing source alone for a while."""
    TTL = 1800.0
    BACKOFF = 60.0
    BACKOFF_MAX = 900.0
    MAX_ENTRIES = 2000
    GAP = 1.5  # seconds between two upstream searches: the free engines suspend a caller that sends bursts

    def __init__(self, clock=None, parallel=1, sleep=None, gap=None):
        import time
        self.clock = clock or time.monotonic
        self.cache = {}
        self.inflight = {}
        self.cooling = {}
        self.failures = {}
        self.barren = {}
        self.gate = asyncio.Semaphore(parallel)
        self.sleep = sleep or asyncio.sleep
        self.last = None
        self.gap = self.GAP if gap is None else gap
        self.started = 0
        self.probed = None

    async def turn(self):
        # Called inside the gate: wait out the rest of the pause since the previous upstream search began.
        if self.last is not None:
            wait = self.gap - (self.clock() - self.last)
            if wait > 0: await self.sleep(wait)
        self.last = self.clock()

    def order(self):
        # Each new query starts one source further along: a caller that sends every query to the same engine first gets
        # that engine suspended, while the others sit idle. The rest follow in their usual order as fallbacks.
        i = self.started % len(SOURCES); self.started += 1
        return SOURCES[i:] + SOURCES[:i]

    @staticmethod
    def key(query, locale=None):
        # The same words asked for another country are another question: the answer is kept apart.
        words = ' '.join(str(query).lower().split())
        return words + '|' + locale if locale else words

    def cached(self, query, locale=None):
        hit = self.cache.get(self.key(query, locale))
        if not hit: return None
        if hit[0] <= self.clock():
            self.cache.pop(self.key(query, locale), None); return None
        return hit[1]

    def remember(self, query, rows, locale=None):
        if len(self.cache) >= self.MAX_ENTRIES:
            now = self.clock()
            for k in [k for k, v in self.cache.items() if v[0] <= now]: self.cache.pop(k, None)
            if len(self.cache) >= self.MAX_ENTRIES: self.cache.pop(next(iter(self.cache)))
        self.cache[self.key(query, locale)] = (self.clock() + self.TTL, rows)

    def resting(self, source):
        return self.cooling.get(source, 0.0) > self.clock()

    def refused(self, source):
        n = self.failures.get(source, 0) + 1
        self.failures[source] = n
        self.cooling[source] = self.clock() + min(self.BACKOFF * (2 ** (n - 1)), self.BACKOFF_MAX)
        self.probed = self.clock()  # a source that just refused is not probed straight away

    def answered(self, source):
        self.failures.pop(source, None); self.cooling.pop(source, None)

    USELESS_LIMIT = 3

    def useless(self, source):
        # An answer with no results, or with results that have nothing to do with the question. Three in a row and the source
        # rests like one that refused: asking it for every query costs a request and a pause each time and gains nothing.
        n = self.barren.get(source, 0) + 1
        self.barren[source] = n
        if n >= self.USELESS_LIMIT:
            self.barren.pop(source, None); self.refused(source)

    def useful(self, source):
        self.barren.pop(source, None)

    PROBE_GAP = 15.0

    def probe(self):
        # With every source resting, a query would fail without anyone being asked. The source due back soonest is asked
        # anyway, at most once per PROBE_GAP: one answer brings it back; a refusal costs one request.
        now = self.clock()
        if not all(self.resting(s) for s in SOURCES): return None
        if self.probed is not None and now - self.probed < self.PROBE_GAP: return None
        self.probed = now
        return min(SOURCES, key=lambda s: self.cooling.get(s, 0.0))


async def search_queries(queries, fetcher, state=None, locale=None):
    """fetcher(source, query) asks one source; it is the caller's to ask it in `locale` (fetch_source does)."""
    state = state or SearchState(gap=0)  # a one-off call has nothing to pace against
    counts = dict(attempts=0, refusals=0, timeouts=0, other_errors=0)
    async def one(query):
        hit = state.cached(query, locale)
        if hit is not None: return hit, 'cache', False
        # A client may retry while the original request is still trying fallbacks.
        # Share that work only while it runs. A later miss or outage gets a fresh try.
        key = state.key(query, locale)
        while key in state.inflight:
            result = await asyncio.shield(state.inflight[key])
            if result is not None:
                rows, _, failed = result
                return rows, 'cache' if rows else None, failed
            # The original client disconnected. One waiter takes over using its own session.
        pending = state.inflight[key] = asyncio.get_running_loop().create_future()
        result = None
        try:
            result = await lookup(query)
            return result
        finally:
            del state.inflight[key]
            pending.set_result(result)

    async def lookup(query):
        answered = False
        host, spare = wanted_host(query), None
        order = state.order()
        candidates = [s for s in order if not state.resting(s)]
        for source in candidates or [None]:
            try:
                async with state.gate:
                    # The prior request may have finished while this retry waited. Reuse its
                    # public result only in the same locale and do not spend a pacing slot.
                    hit = state.cached(query, locale)
                    if hit is not None: return hit, 'cache', False
                    if source is None:
                        # A slow recovery probe can itself outlast the probe gap.
                        # Decide only after the previous fetch has answered or refused.
                        source = next((s for s in order if not state.resting(s)), None) or state.probe()
                        if source is None: break
                    elif state.resting(source):
                        continue
                    await state.turn()
                    counts['attempts'] += 1
                    rows = await fetcher(source, query)
                if not isinstance(rows, list): raise ValueError('invalid_source_response')
                answered = True
                state.answered(source)
                valid = clean(rows)
                if valid and not related(query, valid):
                    unrelated[source] = unrelated.get(source, 0) + 1
                    state.useless(source)
                    continue
                if valid and host and not on_host(valid, host):
                    # A real answer, with nothing from the website asked about: kept in case no other source has it either.
                    state.useful(source)
                    if spare is None:
                        spare = (valid, source)
                        continue
                    # One more source was asked and it has nothing from that website either: enough. Asking every source for
                    # every such query multiplies the load on engines that refuse quickly, and slows every other search.
                    break
                if valid:
                    state.useful(source)
                    state.remember(query, valid, locale)
                    return valid, source, False
                state.useless(source)
            except Exception as error:
                # Only a refusal (429/denied) or a dead connection rests the source; one slow or odd query does not.
                refusal = str(error) == 'source_unavailable' or (isinstance(error, OSError) and not isinstance(error, TimeoutError))
                if refusal:
                    counts['refusals'] += 1
                    state.refused(source)
                elif isinstance(error, (TimeoutError, asyncio.TimeoutError)):
                    counts['timeouts'] += 1
                else:
                    counts['other_errors'] += 1
                continue
        if spare is not None:
            state.remember(query, spare[0], locale)
            return spare[0], spare[1], False
        return [], None, not answered
    unique = {}
    for q in queries: unique.setdefault(state.key(q, locale), q)
    done = dict(zip(unique, await asyncio.gather(*(one(q) for q in unique.values()))))
    # A successful HTTP batch can hide failed queries. Count unique work only,
    # without disclosing search text, URLs, contact data or provider messages.
    unanswered = sum(failed for _, _, failed in done.values())
    # A later successful source can mask an earlier outage. In that case report
    # the failed attempts with zero unanswered queries, leaving the hits intact.
    if unanswered or counts["timeouts"] or counts["refusals"] or counts["other_errors"]:
        logging.getLogger(__name__).warning(json.dumps({
            'type': 'buyer_search_source_failures', 'queries': len(done),
            'unanswered': unanswered, **counts,
        }))
    rows = [(q, *done[state.key(q, locale)]) for q in queries]
    return {'results': {q:r for q,r,_,_ in rows}, 'sources': {q:s for q,_,s,_ in rows}, 'all_unavailable': bool(rows) and all(failed for _,_,_,failed in rows)}


class ResultLinks(HTMLParser):
    def __init__(self):
        super().__init__(); self.rows=[]; self.capture=None; self.parts=[]
    def handle_starttag(self, tag, attrs):
        a=dict(attrs)
        if tag=='a' and 'result__a' in a.get('class','').split():
            target=a.get('href',''); parsed=urlsplit(target)
            if parsed.hostname and parsed.hostname.endswith('duckduckgo.com'): target=parse_qs(parsed.query).get('uddg',[target])[0]
            self.capture=target;self.parts=[]
    def handle_data(self,data):
        if self.capture is not None:self.parts.append(data)
    def handle_endtag(self,tag):
        if tag=='a' and self.capture is not None:
            title=''.join(self.parts).strip();self.rows.append({'title':title,'url':self.capture,'snippet':title});self.capture=None


async def fetch_source(client, source, query, upstream, locale=None):
    # Yahoo is no longer asked: from these servers it answers with unrelated pages (as the Bing feed did).
    engines={'searxng':('brave',),'searxng-google-cse':('google cse',),'searxng-yandex':('yandex',),'searxng-duckduckgo':('duckduckgo',),'searxng-seznam':('seznam',)}.get(source)
    locale=locale if valid_locale(locale) else None
    # SearXNG passes the locale on to each engine as its language and country (Brave's country, DuckDuckGo's region).
    if engines: url=upstream+'/search';params={'q':query,'format':'json','engines':','.join(engines),'language':locale or 'en'}
    elif source=='bing-rss': url='https://www.bing.com/search';params={'q':query,'format':'rss'}
    else:
        url='https://html.duckduckgo.com/html/';params={'q':query}
        if locale: params['kl']=ddg_region(locale)
    async with client.get(url, params=params) as response:
        if response.status != 200: raise ValueError('source_unavailable')
        data=bytearray()
        async for chunk in response.content.iter_chunked(65536):
            data.extend(chunk)
            if len(data)>1048576: raise ValueError('source_response_too_large')
    if engines:
        result=json.loads(data)
        failed={row[0] for row in result.get('unresponsive_engines',[]) if isinstance(row,list) and row and isinstance(row[0],str)}
        if not result.get('results') and set(engines).issubset(failed): raise ValueError('source_unavailable')
        return [{'title':r.get('title',''),'url':r.get('url',''),'snippet':r.get('content','')} for r in result.get('results',[])[:12]]
    if source=='bing-rss':
        root=ET.fromstring(data)
        if root.tag!='rss':raise ValueError('invalid_feed')
        return [{'title':r.findtext('title',''),'url':r.findtext('link',''),'snippet':html.unescape(re.sub('<[^>]*>','',r.findtext('description','')))} for r in root.findall('./channel/item')[:12]]
    parser=ResultLinks();parser.feed(data.decode('utf-8',errors='replace'))
    if not parser.rows:raise ValueError('source_returned_no_parseable_results')
    return parser.rows
