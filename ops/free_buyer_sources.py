"""Bounded free-source retrieval; no inference, credentials or paid API calls."""
import asyncio
import html
import re
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from urllib.parse import urlsplit, parse_qs
# The Bing feed is no longer asked: from these servers it answers with unrelated foreign-language pages, which is worse than no answer.
# More than one engine must be able to answer: when only one does, every query lands on it and it starts refusing too.
SOURCES = ('searxng', 'searxng-google-cse', 'searxng-yandex', 'duckduckgo', 'searxng-duckduckgo', 'searxng-seznam', 'searxng-naver')
# Known, but asked only when the operator names them (DAZL_SEARCH_EXTRA_SOURCES): the search service must have the engine
# switched on first (ops/searxng/settings.diff), and Mojeek refuses a caller quickly.
EXTRA_SOURCES = ('searxng-mojeek',)
# How many answers each source gave that had nothing to do with the question (see related): read by the operator, never by a search.
unrelated = {}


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


class SourceRefused(ValueError):
    """A source that would not answer. Reads as 'source_unavailable' wherever the message is compared; `reason` says why
    (captcha, rate, denied, timeout, not_loaded, http), so a captcha rests the source longer than one odd refusal."""
    def __init__(self, reason='http'):
        super().__init__('source_unavailable'); self.reason = reason


class ResultStore:
    """Answers kept in one small sqlite file, so a restart does not send yesterday's questions to the engines again.
    Wall-clock expiry, a fixed number of rows (the oldest go first), readable by the service user only. Never raises:
    a file that cannot be opened, read or written means the search goes on without it."""
    def __init__(self, path, max_entries=5000, wall=None):
        import time
        self.path, self.max_entries, self.wall, self.db, self.writes = str(path), max_entries, wall or time.time, None, 0
        try:
            import os, sqlite3
            folder = os.path.dirname(self.path)
            if folder: os.makedirs(folder, mode=0o700, exist_ok=True)
            fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600); os.close(fd); os.chmod(self.path, 0o600)
            db = sqlite3.connect(self.path, timeout=1.0)
            db.execute('CREATE TABLE IF NOT EXISTS answers (query TEXT PRIMARY KEY, expires REAL NOT NULL, saved REAL NOT NULL, found TEXT NOT NULL)')
            db.execute('DELETE FROM answers WHERE expires <= ?', (self.wall(),)); db.commit()
            self.db = db
        except Exception:
            self.db = None

    def get(self, key):
        if self.db is None: return None
        try:
            import json
            row = self.db.execute('SELECT expires, found FROM answers WHERE query = ?', (key,)).fetchone()
            if not row or row[0] <= self.wall(): return None
            rows = clean(json.loads(row[1]))
            return (row[0] - self.wall(), rows) if rows else None
        except Exception:
            return None

    def put(self, key, rows, ttl):
        if self.db is None or not rows: return
        try:
            import json
            now = self.wall()
            self.db.execute('INSERT OR REPLACE INTO answers (query, expires, saved, found) VALUES (?, ?, ?, ?)', (key, now + ttl, now, json.dumps(rows)))
            self.writes += 1
            if self.count() > self.max_entries:
                self.db.execute('DELETE FROM answers WHERE expires <= ?', (now,))
                self.db.execute('DELETE FROM answers WHERE query IN (SELECT query FROM answers ORDER BY saved DESC, rowid DESC LIMIT -1 OFFSET ?)', (self.max_entries,))
            self.db.commit()
        except Exception:
            try: self.db.rollback()
            except Exception: self.db = None

    def count(self):
        try: return self.db.execute('SELECT COUNT(*) FROM answers').fetchone()[0] if self.db is not None else 0
        except Exception: return 0

    def close(self):
        try:
            if self.db is not None: self.db.close()
        except Exception: pass
        self.db = None

    __del__ = close


class SearchState:
    """Shared between requests: remembers answers, spreads queries over the sources that are answering, paces each source
    and leaves a refusing one alone for a while."""
    TTL = 86400.0  # an answered query is not sent to an engine again for a day
    BACKOFF = 60.0
    BACKOFF_MAX = 900.0
    MAX_ENTRIES = 2000
    GAP = 1.5  # seconds between two upstream searches: the free engines suspend a caller that sends bursts
    # The least a source rests after each kind of refusal. The search service itself suspends an engine for three minutes
    # after "too many requests" or "access denied", so asking sooner cannot be answered; a captcha clears more slowly.
    REST_FLOOR = {'captcha': 300.0, 'rate': 180.0, 'denied': 180.0, 'not_loaded': 900.0}

    def __init__(self, clock=None, parallel=1, sleep=None, gap=None, source_gap=0.0, jitter=0.0, wait=0.0, spread=0.0, rng=None, store=None, sources=None):
        import time, random
        self.clock = clock or time.monotonic
        self.cache = {}
        self.cooling = {}
        self.failures = {}
        self.barren = {}
        self.gate = asyncio.Semaphore(parallel)
        self.sleep = sleep or asyncio.sleep
        self.last = None
        self.gap = self.GAP if gap is None else gap
        self.probed = None
        # Off unless asked for (the running service asks: see live): a one-off call has nothing to pace against or wait for.
        self.source_gap = source_gap  # the least time between two requests to the same source
        self.jitter = jitter          # up to this much more, drawn per request, so the requests have no fixed rhythm
        self.wait = wait              # how long a query waits for a source to come back when every one is resting
        self.spread = spread          # a rest is lengthened by up to this share, so sources do not all return together
        self.rng = rng or random.random
        self.store = store
        self.sources = tuple(sources) if sources else SOURCES
        self.due = {}       # per source: not before this time
        self.score = {}     # per source: recent share of asks that gave a usable answer (1.0 until known otherwise)
        self.credit = {}    # per source: its turn in the weighted rotation
        self.why = {}       # per source: the last refusal's reason, for the operator
        self.counts = {}    # per source: asked / answered, for the operator
        self.hits = 0; self.misses = 0

    @classmethod
    def live(cls, env=None):
        """The state the running service uses. DAZL_SEARCH_CACHE_PATH names the cache file ('off' for none),
        DAZL_SEARCH_CACHE_TTL_S its lifetime, DAZL_SEARCH_EXTRA_SOURCES a comma list of known extra sources to ask too."""
        import os
        env = os.environ if env is None else env
        path = env.get('DAZL_SEARCH_CACHE_PATH', '~/.cache/dazl-buyer/search-cache.sqlite3').strip()
        extra = tuple(s for s in (part.strip() for part in env.get('DAZL_SEARCH_EXTRA_SOURCES', '').split(',')) if s in EXTRA_SOURCES and s not in SOURCES)
        state = cls(source_gap=3.0, jitter=1.5, wait=8.0, spread=0.2, sources=SOURCES + extra,
                    store=None if path.lower() in ('', 'off', '0') else ResultStore(os.path.expanduser(path)))
        try:
            ttl = float(env.get('DAZL_SEARCH_CACHE_TTL_S', ''))
            if 60 <= ttl <= 7 * 86400: state.TTL = ttl
        except ValueError: pass
        return state

    async def turn(self, source=None):
        # Called inside the gate: wait out the rest of the pause since the previous upstream search began, and the rest of
        # this source's own gap.
        now = self.clock(); wait = 0.0
        if self.last is not None: wait = self.gap - (now - self.last)
        if source is not None: wait = max(wait, self.due.get(source, 0.0) - now)
        if wait > 0: await self.sleep(wait)
        self.last = self.clock()
        if source is not None:
            c = self.counts.setdefault(source, [0, 0]); c[0] += 1
            if self.source_gap or self.jitter: self.due[source] = self.last + self.source_gap + self.jitter * self.rng()

    def weight(self, source):
        return max(0.1, self.score.get(source, 1.0))

    def mark(self, source, good):
        self.score[source] = 0.7 * self.score.get(source, 1.0) + (0.3 if good else 0.0)
        if good: self.counts.setdefault(source, [0, 0])[1] += 1

    def order(self):
        """The sources to ask for one query: those not resting, the first chosen in turn. A caller that sends every query
        to the same engine first gets it suspended while the others sit idle, so the turns go round; a source that has been
        answering gets more turns than one that has not (its weight is its recent share of usable answers). A source still
        inside its own gap is passed over while another is free. The rest follow in their usual order as fallbacks."""
        now = self.clock()
        healthy = [s for s in self.sources if not self.resting(s)]
        if not healthy: return []
        free = [s for s in healthy if self.due.get(s, 0.0) <= now] or healthy
        for s in free: self.credit[s] = self.credit.get(s, 0.0) + self.weight(s)
        first = max(free, key=lambda s: self.credit[s])
        self.credit[first] -= sum(self.weight(s) for s in free)
        i = self.sources.index(first)
        rest = [s for s in self.sources[i + 1:] + self.sources[:i] if s in healthy]
        rest.sort(key=lambda s: self.due.get(s, 0.0) > now)
        return [first] + rest

    @staticmethod
    def key(query):
        return ' '.join(str(query).lower().split())

    def cached(self, query):
        key = self.key(query)
        hit = self.cache.get(key)
        if hit and hit[0] <= self.clock():
            self.cache.pop(key, None); hit = None
        if not hit and self.store is not None:
            kept = self.store.get(key)
            if kept:
                hit = (self.clock() + kept[0], kept[1]); self.hold(key, hit)
        if not hit:
            self.misses += 1; return None
        self.hits += 1
        return hit[1]

    def hold(self, key, entry):
        if len(self.cache) >= self.MAX_ENTRIES:
            now = self.clock()
            for k in [k for k, v in self.cache.items() if v[0] <= now]: self.cache.pop(k, None)
            if len(self.cache) >= self.MAX_ENTRIES: self.cache.pop(next(iter(self.cache)))
        self.cache[key] = entry

    def remember(self, query, rows):
        if not rows: return
        self.hold(self.key(query), (self.clock() + self.TTL, rows))
        if self.store is not None: self.store.put(self.key(query), rows, self.TTL)

    def resting(self, source):
        return self.cooling.get(source, 0.0) > self.clock()

    def refused(self, source, reason=None):
        n = self.failures.get(source, 0) + 1
        self.failures[source] = n
        rest = min(max(self.BACKOFF * (2 ** min(n - 1, 16)), self.REST_FLOOR.get(reason, 0.0)), self.BACKOFF_MAX)
        if self.spread: rest *= 1 + self.spread * self.rng()
        self.cooling[source] = self.clock() + rest
        self.why[source] = reason or 'refused'
        self.mark(source, False)
        self.probed = self.clock()  # a source that just refused is not probed straight away

    def answered(self, source):
        self.failures.pop(source, None); self.cooling.pop(source, None)

    USELESS_LIMIT = 3

    def useless(self, source, reason='nothing_useful'):
        # An answer with no results, with results that have nothing to do with the question, or none in time. Three in a
        # row and the source rests like one that refused: asking it for every query costs a request and a pause each time
        # and gains nothing.
        n = self.barren.get(source, 0) + 1
        self.barren[source] = n
        if n >= self.USELESS_LIMIT:
            self.barren.pop(source, None); self.refused(source, reason)
        else: self.mark(source, False)

    def useful(self, source):
        self.barren.pop(source, None); self.mark(source, True)

    PROBE_GAP = 15.0

    def probe(self):
        # With every source resting, a query would fail without anyone being asked. The source due back soonest is asked
        # anyway, at most once per PROBE_GAP: one answer brings it back; a refusal costs one request.
        now = self.clock()
        if not all(self.resting(s) for s in self.sources): return None
        if self.probed is not None and now - self.probed < self.PROBE_GAP: return None
        self.probed = now
        return min(self.sources, key=lambda s: self.cooling.get(s, 0.0))

    def soonest(self):
        """Seconds until the first resting source is due back (0 when one is not resting)."""
        return max(0.0, min(self.cooling.get(s, 0.0) for s in self.sources) - self.clock())

    WAIT_STEP = 0.5

    async def until_healthy(self):
        """With every source resting: wait, at most `wait` seconds, until one is back (its rest ran out, or another query's
        probe was answered). Whether one is."""
        waited = 0.0
        while self.soonest() > 0 and waited < self.wait:
            step = min(self.soonest(), self.wait - waited, self.WAIT_STEP)
            await self.sleep(step); waited += step
        return self.soonest() <= 0

    def snapshot(self):
        """What the operator reads: no query text, nothing that asks an engine."""
        now = self.clock()
        return {'sources': {s: {'resting_for': round(max(0.0, self.cooling.get(s, 0.0) - now), 1), 'refusals_in_a_row': self.failures.get(s, 0),
                                'last_refusal': self.why.get(s), 'score': round(self.score.get(s, 1.0), 3),
                                'asked': self.counts.get(s, [0, 0])[0], 'useful': self.counts.get(s, [0, 0])[1], 'unrelated': unrelated.get(s, 0)} for s in self.sources},
                'cache': {'hits': self.hits, 'misses': self.misses, 'in_memory': len(self.cache), 'on_disk': self.store.count() if self.store is not None else None, 'ttl_s': self.TTL}}


async def search_queries(queries, fetcher, state=None):
    state = state or SearchState(gap=0)  # a one-off call has nothing to pace against
    async def one(query):
        hit = state.cached(query)
        if hit is not None: return hit, 'cache', False
        answered = False
        host, spare = wanted_host(query), None
        candidates = state.order()
        if not candidates:
            # Every source is resting. One due back within the wait is waited for; otherwise the soonest is asked anyway
            # (at most once in a while), and the queries that did not get that turn wait to see whether it was answered.
            if state.soonest() > state.wait:
                probe = state.probe()
                candidates = [probe] if probe else []
            if not candidates and state.wait > 0 and await state.until_healthy(): candidates = state.order()
        for source in candidates:
            if state.resting(source) and len(candidates) > 1: continue
            try:
                async with state.gate:
                    if state.resting(source) and len(candidates) > 1: continue
                    await state.turn(source)
                    rows = await fetcher(source, query)
                if not isinstance(rows, list): raise ValueError('invalid_source_response')
                answered = True
                state.answered(source)
                valid = clean(rows)
                if valid and not related(query, valid):
                    unrelated[source] = unrelated.get(source, 0) + 1
                    state.useless(source, 'unrelated')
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
                    state.remember(query, valid)
                    return valid, source, False
                state.useless(source)
            except Exception as error:
                # A refusal (captcha, 429, denied, suspended) or a dead connection rests the source at once; one slow or odd
                # query does not, but three slow answers in a row do. Whatever it was, the next source is asked.
                refusal = str(error) == 'source_unavailable' or (isinstance(error, OSError) and not isinstance(error, TimeoutError))
                if refusal: state.refused(source, getattr(error, 'reason', None))
                elif isinstance(error, TimeoutError): state.useless(source, 'timeout')
                else: state.mark(source, False)
                continue
        if spare is not None:
            state.remember(query, spare[0])
            return spare[0], spare[1], False
        return [], None, not answered
    unique = {}
    for q in queries: unique.setdefault(state.key(q), q)
    done = dict(zip(unique, await asyncio.gather(*(one(q) for q in unique.values()))))
    rows = [(q, *done[state.key(q)]) for q in queries]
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


# Asked through the local search service by engine name. Each was probed from this server: see ops/searxng/README.md.
ENGINES = {'searxng': ('brave',), 'searxng-google-cse': ('google cse',), 'searxng-yandex': ('yandex',), 'searxng-duckduckgo': ('duckduckgo',),
           'searxng-seznam': ('seznam',), 'searxng-naver': ('naver',), 'searxng-mojeek': ('mojeek',)}


def refusal_reason(texts):
    text = ' '.join(texts).lower()
    for word, reason in (('captcha', 'captcha'), ('too many', 'rate'), ('denied', 'denied'), ('timeout', 'timeout')):
        if word in text: return reason
    return 'http'


async def fetch_source(client, source, query, upstream):
    # Yahoo is no longer asked: from these servers it answers with unrelated pages (as the Bing feed did).
    engines=ENGINES.get(source)
    if engines: url=upstream+'/search';params={'q':query,'format':'json','engines':','.join(engines),'language':'en'}
    elif source=='bing-rss': url='https://www.bing.com/search';params={'q':query,'format':'rss'}
    else: url='https://html.duckduckgo.com/html/';params={'q':query}
    async with client.get(url, params=params) as response:
        if response.status != 200: raise SourceRefused({429:'rate',403:'denied',202:'captcha'}.get(response.status,'http'))
        data=bytearray()
        async for chunk in response.content.iter_chunked(65536):
            data.extend(chunk)
            if len(data)>1048576: raise ValueError('source_response_too_large')
    if engines:
        import json
        result=json.loads(data)
        failed={row[0]:str(row[1]) if len(row)>1 else '' for row in result.get('unresponsive_engines',[]) if isinstance(row,list) and row and isinstance(row[0],str)}
        found=[r for r in result.get('results',[]) if isinstance(r,dict)]
        if not found and set(engines).issubset(failed): raise SourceRefused(refusal_reason([failed[e] for e in engines]))
        # The search service answers a request for an engine it has not loaded from its whole default pool. That is not
        # this source's answer, and it costs every other engine a request: the source rests instead.
        named=[r for r in found if 'engine' in r or 'engines' in r]
        if named and not any(r.get('engine') in engines or set(r.get('engines') or []) & set(engines) for r in named): raise SourceRefused('not_loaded')
        return [{'title':r.get('title',''),'url':r.get('url',''),'snippet':r.get('content','')} for r in found[:12]]
    if source=='bing-rss':
        root=ET.fromstring(data)
        if root.tag!='rss':raise ValueError('invalid_feed')
        return [{'title':r.findtext('title',''),'url':r.findtext('link',''),'snippet':html.unescape(re.sub('<[^>]*>','',r.findtext('description','')))} for r in root.findall('./channel/item')[:12]]
    parser=ResultLinks();parser.feed(data.decode('utf-8',errors='replace'))
    if not parser.rows:raise ValueError('source_returned_no_parseable_results')
    return parser.rows
