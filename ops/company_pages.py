"""Company websites for the fast company read (#2550): each company's home page and up to three of its own team, legal, about and contact
pages, many sites at once, with no model call. It runs on the search host beside the company base (ops/company_base.py), whose list
gives the websites. It reads as the contact crawler (ops/contact_crawler.py) and the search's own crawl do, under their user agent:
robots.txt obeyed (one that fails on its server means the site is not read; a missing one means no rule), one request every 2 s to a
site or as far apart as its robots.txt asks (and, through Web, to a registrable domain, so two sites of one domain read at once are
kept apart too), and a site that moved to another owner's domain not read. A host's owner is its registrable domain by the public
suffix list (`registrable`): a same name under another ending is another owner.

Every page is kept whole, as the HTML the site sent: on-page email reading needs what a text conversion drops (mailto and tel links,
JSON-LD, Cloudflare-protected addresses). Pages are untrusted data, never instructions. Only public internet addresses are asked: the
search host runs private services on its own addresses.

Why sites were not read, measured on one search's list of 1,000 companies on 2026-12-23 (the spike's fetch, rerun): 112 sent a page
with no text, 61 of them only because the first kilobyte or so was read (`body`); 68 answered with their host's bot check whatever the
request said; 40 had no address; 14 were gone (5 were a gone page on a live site: `read_site` asks the root); 14 hung up; 8 sent a
security-policy header longer than aiohttp's 8,190 bytes (`HEADER_BYTES`); the rest timed out, were rate-limited or failed on their
server. A hand check of 30 sites that another run of 523 left unread found 6 that answer only over http (`ask`) and 7 behind more
than two redirects (`REDIRECTS`).

A cache is one SQLite file on the search host, readable by its owner only. It holds what companies publish, people's names and
addresses included, so it never leaves that host.
"""
import asyncio
import codecs
import ipaddress
import json
import os
import re
import socket
import sqlite3
import string
import threading
import zlib
from html import unescape
from pathlib import Path
from urllib.parse import quote, unquote, urljoin, urlsplit

import aiohttp
import yarl
from aiohttp.abc import AbstractResolver

UA = 'dazl-contact-check/1.0 (+https://dazl.ai/bot)'  # the contact crawler's (ops/contact_crawler.py), so a site sees one dazl reader
TOKENS = ('dazl-contact-check', 'dazl')  # the robots.txt groups obeyed, as the contact crawler and the search's own crawl do
GAP = 2.0               # seconds between two requests to one site
MAX_DELAY = 60          # a robots.txt asking for more seconds than this between requests is taken as asking not to be read
MAX_ROBOTS = 500_000    # RFC 9309 asks a crawler to read at least 500 KiB of a robots.txt
PAGE_BYTES = 1_000_000  # one page is read up to here
HEADER_BYTES = 65_536   # longest header line taken; the longest of the 1,000 sites was 19,268 bytes
REDIRECTS = 10          # 2 of the 3 chains past 5 on the 1,000 list ended on another owner's spam page, which same_owner refuses
SUBPAGES = 3
HTML_TYPES = ('text/html', 'application/xhtml+xml', '')
TEXT_TYPES = HTML_TYPES + ('text/plain',)
MOVED = (301, 302, 303, 307, 308)
FALLBACK = ('tls_error', 'unreachable', 'disconnected', 'timeout')  # https failures http may not share; no address fails both
# A link's last path segment, its separators and page ending dropped, naming the page as a whole, in the contact crawler's languages
# (English, German, French, Spanish, Italian, Portuguese, Dutch, Arabic): /contact-us/, /aboutus.html, /meet-the-team/, /impressum/,
# /mentions-legales/ and /nuestro-equipo/ are read, /services/contact-lenses/, /blog/people-of-the-year/ and /kontaktlinsen/ are not.
# People pages and legal notices go first: a legal notice names who runs the company and how to reach them.
PEOPLE = r'team|staff|people|leadership|management|[eé]quip[eo]|ansprechpartner|mitarbeiter|whoweare|فريق(?:نا|العمل)?'
LEGAL = r'impressum|imprint|legalnotice|mentionsl[eé]gales|avisolegal|notelegali|colofon'
CONTACT = r'contacts?|contactez(?:nous)?|kontakt|contactos?|contatos?|contatti|getintouch|تواصل(?:معنا)?|اتصل(?:بنا)?'
ABOUT = r'about|[uü]beruns|ueberuns|quisommesnous|chisiamo|qui[eé]nessomos|quemsomos|sobre(?:nosotros|n[oó]s)?|overons|مننحن'
LINK = re.compile(rf'(?:meet)?(?:our|the|l|notre|nos|nuestro|nuestra|unser|unsere|ons|nossa|nosso)?'
                  rf'(?:(?P<first>{PEOPLE}|{LEGAL})|{CONTACT}|{ABOUT})(?:us|me|page|info|form|members)?')
PAGE_END = re.compile(r'\.(?:html?|php|aspx?|jsp)$')
HREF = re.compile(r'''href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))''', re.I)  # quoted, or bare as minifiers write it
NOT_PAGE_CHARSETS = ('punycode', 'idna', 'undefined')  # Python codecs no page is written in: punycode's time grows as length squared
CHARSET = re.compile(rb'<meta[^>]+charset\s*=\s*["\']?([\w.:-]+)', re.I)


class FetchError(Exception):
    """A page that could not be asked for or answered: kind is one fixed word, the reason a site is not read."""

    def __init__(self, kind):
        super().__init__(kind)
        self.kind = kind


class Page:
    def __init__(self, url, status, type, html, location):
        self.url, self.status, self.type, self.html, self.location = url, status, type, html, location


class NotPublic(OSError):
    pass


class PublicResolver(AbstractResolver):
    def __init__(self):
        self.inner = aiohttp.ThreadedResolver()

    async def resolve(self, host, port=0, family=socket.AF_INET):
        found = [a for a in await self.inner.resolve(host, port, family) if ipaddress.ip_address(a['host']).is_global]
        if not found:
            raise NotPublic(f'{host} has no public address')
        return found

    async def close(self):
        await self.inner.close()


def client(resolver, concurrency=160):
    """The one session every page is asked through, concurrency requests at once. Web passes the public-only resolver."""
    return aiohttp.ClientSession(
        connector=aiohttp.TCPConnector(resolver=resolver, limit=concurrency, ttl_dns_cache=300),
        timeout=aiohttp.ClientTimeout(total=10),
        headers={'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'},
        max_line_size=HEADER_BYTES, max_field_size=HEADER_BYTES)


class Web:
    """Pages from the internet, public addresses only: async with Web() as web: await read_site(website, web.fetch)."""

    def __init__(self, concurrency=160):
        self.concurrency = concurrency
        self.domains = {}  # registrable domain: [its lock, requests holding or waiting for it, when its last request ended]

    async def __aenter__(self):
        self.session = client(PublicResolver(), self.concurrency)
        self.gate = asyncio.Semaphore(self.concurrency)
        return self

    async def __aexit__(self, *exc):
        await self.session.close()

    async def fetch(self, url):
        """One request at a time to a registrable domain, GAP after the last one ended: read_site keeps one site's requests apart,
        and this keeps apart two sites of one domain (a chain's branches) read at once."""
        loop = asyncio.get_running_loop()
        key = registrable(urlsplit(url).hostname or '')
        slot = self.domains.setdefault(key, [asyncio.Lock(), 0, float('-inf')])
        slot[1] += 1
        try:
            async with slot[0]:
                await asyncio.sleep(max(0.0, slot[2] + GAP - loop.time()))
                try:
                    async with self.gate:  # a request waits here, not for a pooled connection, which aiohttp bills to the request's 10 s
                        return await fetch(self.session, url)
                finally:
                    slot[2] = loop.time()
        finally:
            slot[1] -= 1
            if not slot[1]:
                loop.call_later(GAP, self.forget, key, slot)

    def forget(self, key, slot):
        if not slot[1] and self.domains.get(key) is slot:  # a run of a million sites keeps only the domains it is reading
            del self.domains[key]


async def body(content, cap=PAGE_BYTES):
    """The page as sent, up to cap bytes. content.read(n) returns only the bytes that have arrived so far, which on 61 of the 1,000
    sites was the page's first kilobyte or so: its <head>, with no text."""
    data = bytearray()
    while len(data) < cap:
        part = await content.read(cap - len(data))
        if not part:
            break
        data += part
    return bytes(data)


def decode(raw, declared):
    """The page's text in the charset its answer names, else the one its own <meta> names in its first 1,024 bytes (where HTML says to
    look), else UTF-8. Older sites name iso-8859-1 or windows-1252 only in the page; read as UTF-8, every accented letter is lost."""
    named = CHARSET.search(raw[:1024])
    for charset in (declared, named.group(1).decode('ascii') if named else None):
        if charset:
            try:
                if codecs.lookup(charset).name not in NOT_PAGE_CHARSETS:
                    return raw.decode(charset, errors='replace')
            except LookupError:
                pass
    return raw.decode('utf-8', errors='replace')


def refuse_private_address(url):
    """aiohttp connects to a host that is an address without asking the resolver, so that one is judged here, as the client will
    read it: full-width digits become ASCII ones. Digits and dots that are not a plain public address (127.1, 012.0.0.1) are
    refused too, since the system reads them as an address."""
    try:
        host = yarl.URL(url).raw_host or ''
    except ValueError:
        raise FetchError('unreachable') from None
    if ':' in host or re.fullmatch(r'[0-9.]+', host):
        try:
            public = ipaddress.ip_address(host).is_global
        except ValueError:
            public = False
        if not public:
            raise FetchError('not_public')


async def fetch(session, url):
    """One page, its redirect not followed (read_site follows it, so every step is asked through here)."""
    refuse_private_address(url)
    try:
        async with session.get(url, allow_redirects=False) as answer:
            type = answer.headers.get('content-type', '').split(';')[0].strip().lower()
            raw = await body(answer.content) if answer.status == 200 and type in TEXT_TYPES else b''
            html = decode(raw, answer.charset)
            location = answer.headers.get('location')
            return Page(url, answer.status, type, html, urljoin(url, location) if location else None)
    except aiohttp.ClientSSLError:  # before ClientConnectorError, which the TLS errors are kinds of
        raise FetchError('tls_error') from None
    except aiohttp.ClientConnectorError as error:
        cause = getattr(error, 'os_error', None)
        if isinstance(cause, NotPublic):
            raise FetchError('not_public') from None
        raise FetchError('no_address' if isinstance(cause, socket.gaierror) else 'unreachable') from None
    except aiohttp.ServerDisconnectedError:
        raise FetchError('disconnected') from None
    except asyncio.TimeoutError:
        raise FetchError('timeout') from None
    except (aiohttp.ClientError, UnicodeError, ValueError):
        raise FetchError('unreachable') from None


async def follow(url, fetch, check=None):
    """The page at url, its redirects followed; await check(url) before each step may refuse it with a FetchError."""
    for _ in range(REDIRECTS + 1):
        if check is not None:
            await check(url)
        page = await fetch(url)
        if page.status in MOVED and page.location:
            url = page.location
            continue
        return page
    raise FetchError('redirects')


async def ask(url, fetch, check=None):
    """follow(url), asked again over http when https fails."""
    try:
        return await follow(url, fetch, check)
    except FetchError as error:
        if not url.startswith('https://') or error.kind not in FALLBACK:
            raise
    return await follow('http://' + url[len('https://'):], fetch, check)


def readable(page):
    """A page the site sent as itself: 200 only, since a 202 answer was the host's bot check on 22 of the 1,000 sites."""
    return page is not None and page.status == 200 and page.type in HTML_TYPES


class Robots:
    """The rules of the groups for our tokens, else of "*". The longest matching rule wins and allow wins a tie (RFC 9309, 2.2.2)."""

    def __init__(self, text):
        groups, group, rules_started = [], None, True
        for raw in str(text).removeprefix('\ufeff')[:MAX_ROBOTS].splitlines():
            key, colon, value = raw.split('#', 1)[0].partition(':')
            key, value = key.strip().lower(), value.strip()
            if not colon:
                continue
            if key == 'user-agent':
                if rules_started:
                    group = {'agents': set(), 'rules': [], 'delay': None}
                    groups.append(group)
                    rules_started = False
                group['agents'].add(value.split('/')[0].strip().lower())
            elif group is not None and key in ('allow', 'disallow', 'crawl-delay'):
                rules_started = True
                if key == 'crawl-delay':
                    try:
                        group['delay'] = max(group['delay'] or 0, float(value))
                    except ValueError:
                        pass
                elif value:
                    rule = encoded(value)
                    group['rules'].append((key == 'allow', len(rule), rule))
        mine = [g for g in groups if g['agents'] & set(TOKENS)] or [g for g in groups if '*' in g['agents']]
        self.rules = [r for g in mine for r in g['rules']]
        self.delay = max((g['delay'] for g in mine if g['delay'] is not None), default=0)

    def allows(self, path):
        best, path = None, encoded(path)
        for allow, length, rule in self.rules:
            if matches(rule, path) and (best is None or length > best[1] or (length == best[1] and allow)):
                best = (allow, length)
        return best is None or best[0]


UNRESERVED = frozenset(string.ascii_letters + string.digits + '-._~')


def encoded(value):
    """A rule or a path with what is not ASCII percent-encoded, its hex in capitals, so both are compared in one form."""
    def one(found):  # an escaped letter, digit or -._~ is that character; any other escape stays one
        char = chr(int(found[0][1:], 16))
        return char if char in UNRESERVED else found[0].upper()

    return re.sub('%[0-9a-fA-F]{2}', one, quote(value, safe=string.punctuation, errors='replace'))


def matches(rule, path):
    """Whether path starts as the rule says, "*" being any characters and a last "$" the path's end. Each part is looked for once,
    left to right: a regular expression backtracks for minutes on a rule of many stars."""
    anchored = rule.endswith('$')
    first, *rest = (rule[:-1] if anchored else rule).split('*')
    if not path.startswith(first):
        return False
    if not rest:
        return not anchored or path == first
    at = len(first)
    for part in rest[:-1]:
        found = path.find(part, at)
        if found < 0:
            return False
        at = found + len(part)
    if anchored:
        return path.endswith(rest[-1]) and len(path) - len(rest[-1]) >= at
    return path.find(rest[-1], at) >= 0


def path_of(url):
    parts = urlsplit(url)
    return (parts.path or '/') + ('?' + parts.query if parts.query else '')


async def robots_of(origin, fetch):
    """The rules of origin's robots.txt. 4xx but 429 is no file, so no rule; a server error or an answer that is not text is no permission
    (RFC 9309, 2.3.1.4), and a fetch that fails raises its own kind, so https failing is asked again over http."""
    page = await follow(origin + '/robots.txt', fetch)
    if 400 <= page.status < 500 and page.status != 429:  # 429 says slow down, not that there is no file
        return Robots('')
    if page.status != 200 or page.type not in TEXT_TYPES:
        raise FetchError('robots_error')
    robots = Robots(page.html)
    if robots.delay > MAX_DELAY:
        raise FetchError('robots_delay')
    return robots


# Ubuntu's publicsuffix package (installed on the search host and in CI). Its private section is kept: two sites on one hosting
# suffix (a.github.io, b.github.io) are two owners, as web/lib/verifier/text.ts reads them with tldts.
SUFFIXES = Path('/usr/share/publicsuffix/public_suffix_list.dat')
SUFFIX_RULES = {}


def suffix_rules():
    if not SUFFIX_RULES:
        rules = {}
        for line in SUFFIXES.read_text(encoding='utf-8').splitlines():
            rule = line.strip().split(' ')[0].lower()
            if rule and not rule.startswith('//'):
                kind = '!' if rule.startswith('!') else '*' if rule.startswith('*.') else ''
                name = rule.removeprefix('!').removeprefix('*.')
                for form in {name, *ascii_form(name)}:
                    rules[(kind, form)] = True
        SUFFIX_RULES.update(rules)
    return SUFFIX_RULES


def ascii_form(name):
    try:
        return [name.encode('idna').decode('ascii')]
    except UnicodeError:
        return []


def registrable(host):
    """The domain its owner registered (the public suffix list's registrable domain): shop.example.co.uk is example.co.uk. A host
    that is itself a suffix, or an address, is its own."""
    host = (host or '').lower().rstrip('.')
    try:
        ipaddress.ip_address(host.strip('[]'))
        return host
    except ValueError:
        pass
    rules, labels = suffix_rules(), host.split('.')
    for i in range(len(labels)):
        name = '.'.join(labels[i:])
        if ('!', name) in rules:
            return name
        if ('', name) in rules or ('*', '.'.join(labels[i + 1:])) in rules and i + 1 < len(labels):
            return '.'.join(labels[i - 1:]) if i else host
    return '.'.join(labels[-2:])


def same_owner(listed, landed):
    """Whether a site that moved stayed with its company: the same registrable domain (example.com to en.example.com). A same name
    under another ending (example.co.uk to example.com) is not proof of one owner by itself, and a domain market, a parked page, a
    web agency or a new owner says nothing about the company listed."""
    return registrable(listed) == registrable(landed)


def team_links(html, url):
    """The site's own team, legal notice, about and contact pages linked from this page, people pages and legal notices first, at
    most SUBPAGES."""
    host, links = urlsplit(url).hostname, []
    for found in HREF.finditer(html):
        href = unescape(found[1] or found[2] or found[3] or '').split('#')[0].strip()
        try:
            link = urljoin(url, href)
            parts = urlsplit(link)
        except ValueError:
            continue
        name = re.sub(r"[-_\s'\u2019]+", '', PAGE_END.sub('', unquote(parts.path).rstrip('/').rsplit('/', 1)[-1].lower()))
        named = LINK.fullmatch(name)
        if parts.scheme in ('http', 'https') and parts.hostname == host and named and link != url and link not in (l for _, l in links):
            links.append((named.group('first') is None, link))
    links.sort(key=lambda found: (found[0], len(found[1])))
    return [link for _, link in links[:SUBPAGES]]


async def read_site(website, fetch, sleep=asyncio.sleep):
    """Read one company's website, over https unless only http answers: its robots.txt, its home page, then its own team, legal notice,
    about and contact pages, one request at a time. fetch(url) gives a Page.
    Returns {'status': 'read' or why not, 'url': where the home page was read, 'pages': [{'url', 'html'}]}, home page first."""
    listed = website if '://' in website else 'https://' + website
    try:
        owner = urlsplit(listed).hostname or ''
    except ValueError:
        return {'status': 'no_address', 'url': listed, 'pages': []}
    rules, state = {}, {'asked': False, 'gap': GAP}

    async def paced(url):
        if state['asked']:
            await sleep(state['gap'])
        state['asked'] = True
        return await fetch(url)

    async def allowed(url):
        parts = urlsplit(url)
        if not same_owner(owner, parts.hostname or ''):
            raise FetchError('moved')
        origin = f'{parts.scheme}://{parts.netloc}'
        if origin not in rules:
            rules[origin] = await robots_of(origin, paced)
            state['gap'] = max(state['gap'], rules[origin].delay)
        if not rules[origin].allows(path_of(url)):
            raise FetchError('robots_disallow')

    try:
        home = await ask(listed, paced, allowed)
        parts = urlsplit(home.url)
        if home.status in (404, 410) and parts.path.strip('/'):  # a listed page that is gone, on a site that is not
            home = await ask(f'{parts.scheme}://{parts.netloc}/', paced, allowed)
    except FetchError as error:
        return {'status': error.kind, 'url': listed, 'pages': []}
    if not readable(home):
        return {'status': 'not_html' if home.status == 200 else f'http_{home.status}', 'url': home.url, 'pages': []}

    kept = [home]
    for link in team_links(home.html, home.url):
        try:
            page = await ask(link, paced, allowed)
        except FetchError:
            continue
        if page.status == 429:  # the site asks to be left alone
            break
        if readable(page):
            kept.append(page)
    return {'status': 'read', 'url': home.url, 'pages': [{'url': p.url, 'html': p.html} for p in kept]}


class Cache:
    """One row a website: its status, when it was read, and its pages' HTML as sent, compressed. The company base reads it on each of
    its answering threads, so one connection is shared under a lock."""

    def __init__(self, path):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.path = Path(path)
        os.close(os.open(path, os.O_CREAT | os.O_RDWR, 0o600))  # its pages name people and their addresses; SQLite's journal takes this mode
        os.chmod(path, 0o600)
        self.db, self.lock = sqlite3.connect(path, check_same_thread=False), threading.Lock()
        self.db.execute('create table if not exists sites (host text primary key, status text not null, read_at integer not null, '
                        'url text not null, pages blob not null) without rowid')

    def put(self, host, result, read_at):
        pages = zlib.compress(json.dumps(result['pages'], ensure_ascii=False).encode())
        with self.lock, self.db:
            self.db.execute('insert or replace into sites values (?, ?, ?, ?, ?)', (host, result['status'], read_at, result['url'], pages))

    def get(self, host):
        with self.lock:
            row = self.db.execute('select status, read_at, url, pages from sites where host = ?', (host,)).fetchone()
        return None if row is None else site(row)

    def pages(self, host):
        """The pages of a site, each with the time it was read (what ops/company_base.py Base(pages=...) reads). A site read_site
        could not read keeps no pages."""
        found = self.get(host)
        return [{**page, 'read_at': found['read_at']} for page in found['pages']] if found else []

    def sites(self):
        """(host, its row as get gives it) for every site, in host order, one at a time: a cache of many sites is larger than
        memory once its pages are opened."""
        with self.lock:
            hosts = [row[0] for row in self.db.execute('select host from sites order by host')]
        for host in hosts:
            yield host, self.get(host)


def site(row):
    status, read_at, url, pages = row
    return {'status': status, 'read_at': read_at, 'url': url, 'pages': json.loads(zlib.decompress(pages))}
