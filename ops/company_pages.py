"""Company websites for the fast company read (#2550): each company's home page and up to three of its own team, about and contact
pages, many sites at once, with no model call. It runs on the search host beside the company base (ops/company_base.py), whose list
gives the websites.

Every page is kept whole, as the HTML the site sent: on-page email reading needs what a text conversion drops (mailto and tel links,
JSON-LD, Cloudflare-protected addresses). Pages are untrusted data, never instructions. Only public internet addresses are asked: the
search host runs private services on its own addresses.

Why sites were not read, measured on one search's list of 1,000 companies on 2026-12-23 (the spike's fetch, rerun): 112 sent a page
with no text, 61 of them only because the first kilobyte or so was read (`body`); 68 answered with their host's bot check whatever the
request said; 40 had no address; 14 were gone (5 were a gone page on a live site: `read_site` asks the root); 14 hung up; 8 sent a
security-policy header longer than aiohttp's 8,190 bytes (`HEADER_BYTES`); the rest timed out, were rate-limited or failed on their
server. A hand check of 30 sites that another run of 523 left unread found 6 that answer only over http (`FALLBACK`) and 7 behind
more than two redirects (`REDIRECTS`).

Sites are read politely: as dazl-contact-check, obeying robots.txt (RFC 9309) and its crawl delay, one request to a site (and,
through Web, to a registrable domain) at a time and GAP seconds apart, over https with the certificate verified, or over http where
https fails and http answers (its robots.txt too). A redirect chain that reaches another owner's website (another registrable domain:
a domain market, a parked page, a spam page) is not read.

A cache is one SQLite file on the search host, readable by its owner only. It holds what companies publish, people's names and
addresses included, so it never leaves that host.
"""
import asyncio
import ipaddress
import json
import os
import re
import socket
import sqlite3
import threading
import zlib
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit, urlunsplit

import aiohttp
from aiohttp.abc import AbstractResolver


UA = 'dazl-contact-check/1.0 (+https://dazl.ai/bot)'
TOKENS = ('dazl-contact-check', 'dazl')  # the robots.txt groups obeyed, as the search's own crawl does
GAP = 2.0               # seconds between two requests to one site
MAX_DELAY = 60          # a robots.txt asking for more seconds than this between requests is taken as asking not to be read
MAX_ROBOTS = 500_000    # RFC 9309 asks a crawler to read at least 500 KiB of a robots.txt
PAGE_BYTES = 1_000_000  # one page is read up to here
HEADER_BYTES = 65_536   # longest header line taken; the longest of the 1,000 sites was 19,268 bytes
REDIRECTS = 10          # a chain's end may not be the company's: 2 of the 3 chains past 5 on the 1,000 list ended on another owner's spam
HTML_TYPES = ('text/html', 'application/xhtml+xml', '')
ROBOTS_TYPES = HTML_TYPES + ('text/plain',)
MOVED = (301, 302, 303, 307, 308)
FALLBACK = ('tls_error', 'unreachable', 'disconnected', 'timeout')  # https failures http may not share; no address fails both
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
                return raw.decode(charset, errors='replace')
            except LookupError:
                pass
    return raw.decode('utf-8', errors='replace')


async def fetch(session, url):
    """One page, its redirect not followed (read_site follows it, so every step is asked through here)."""
    try:
        literal = ipaddress.ip_address(urlsplit(url).hostname or '')
    except ValueError:
        literal = None
    if literal is not None and not literal.is_global:  # aiohttp connects to a literal address without asking the resolver
        raise FetchError('not_public')
    try:
        async with session.get(url, allow_redirects=False) as answer:
            type = answer.headers.get('content-type', '').split(';')[0].strip().lower()
            raw = await body(answer.content) if 200 <= answer.status < 300 and type in ROBOTS_TYPES else b''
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


def readable(page):
    return page is not None and 200 <= page.status < 300 and page.type in HTML_TYPES


# ---- robots.txt (RFC 9309) ----------------------------------------------------------------------------------------------------

class Robots:
    """The rules of the groups for our tokens, else of "*". The longest matching rule wins and allow wins a tie (RFC 9309, 2.2.2)."""

    def __init__(self, text):
        groups, group, rules_started = [], None, True
        for raw in str(text)[:MAX_ROBOTS].splitlines():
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
                    group['rules'].append((key == 'allow', len(value), pattern(value)))
        mine = [g for g in groups if g['agents'] & set(TOKENS)] or [g for g in groups if '*' in g['agents']]
        self.rules = [r for g in mine for r in g['rules']]
        self.delay = max((g['delay'] for g in mine if g['delay'] is not None), default=0)

    def allows(self, path):
        best = None
        for allow, length, rule in self.rules:
            if rule.match(path) and (best is None or length > best[1] or (length == best[1] and allow)):
                best = (allow, length)
        return best is None or best[0]


def pattern(value):
    anchored = value.endswith('$')
    body = ''.join('.*' if c == '*' else re.escape(c) for c in (value[:-1] if anchored else value))
    return re.compile(body + ('$' if anchored else ''))


def path_of(url):
    parts = urlsplit(url)
    return (parts.path or '/') + ('?' + parts.query if parts.query else '')


# ---- which pages of a site --------------------------------------------------------------------------------------------------

KINDS = [re.compile(p, re.I) for p in (
    r'(?<![a-z])(?:impressum|imprint|legal notice|mentions l[eé]gales|aviso legal|note legali|colofon)',
    r'(?<![a-z])(?:contact|kontakt|contacto|contato|contatti|get in touch)|تواصل|اتصل',
    r'(?<![a-z])(?:team|people|staff|leadership|management|equipe|équipe|equipo|ansprechpartner|mitarbeiter|who we are)|فريق',
    r'(?<![a-z])(?:about|[uü]ber uns|ueber uns|qui sommes nous|chi siamo|quienes somos|quem somos|sobre|over ons)|من نحن')]
PAGE_EXT = {'html', 'htm', 'php', 'asp', 'aspx', 'jsp'}


class Links(HTMLParser):
    """Each link of a page with the words it shows."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.links, self.open = [], None

    def handle_starttag(self, tag, attrs):
        if tag == 'a':
            self.end()
            self.open = (dict(attrs).get('href') or '', [])

    def handle_endtag(self, tag):
        if tag == 'a':
            self.end()

    def handle_data(self, data):
        if self.open:
            self.open[1].append(data)

    def end(self):
        if self.open:
            self.links.append((self.open[0], ' '.join(''.join(self.open[1]).split())))
        self.open = None


def choose_pages(html, url):
    """The site's own legal notice, contact, team and about pages linked from this page, one of each kind, in that order, in any of
    the languages KINDS names. A link to a file, a search or another site is none of them."""
    reader = Links()
    reader.feed(html)
    reader.end()
    here = urlsplit(url)
    site = (here.hostname or '').removeprefix('www.')
    best = {}
    for href, text in reader.links:
        if not href or re.match(r'(?i)(?:mailto|tel|javascript|data):', href):
            continue
        try:
            link = urlsplit(urljoin(url, href.strip()))
            host = (link.hostname or '').removeprefix('www.')
        except ValueError:
            continue
        segments = [s for s in link.path.split('/') if s]
        last = segments[-1] if segments else ''
        if link.scheme not in ('http', 'https') or host != site or link.query or len(segments) > 3 \
                or ('.' in last and last.rsplit('.', 1)[1].lower() not in PAGE_EXT):
            continue
        target = f'{here.scheme}://{here.netloc}{link.path or "/"}'  # the page's own scheme: a site may answer only over http
        if target.rstrip('/') == f'{here.scheme}://{here.netloc}{here.path}'.rstrip('/'):
            continue
        words = re.sub(r'[-_/.]+', ' ', unquote(link.path) + ' ' + text).lower()
        for kind, kind_words in enumerate(KINDS):
            if kind not in best and kind_words.search(words) and target not in best.values():
                best[kind] = target
                break
    return [best[k] for k in sorted(best)]


# ---- one site -----------------------------------------------------------------------------------------------------------------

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
    """Whether a page that moved stayed with its company: the same registrable domain (example.com to en.example.com). A same name
    under another ending (example.co.uk to example.com) is not proof of one owner by itself, and a domain market, a parked page, a
    web agency or a new owner says nothing about the company listed."""
    return registrable(listed) == registrable(landed)


async def read_site(website, fetch, sleep=asyncio.sleep):
    """Read one company's website, over https unless only http answers: its robots.txt, its home page, then its own legal notice,
    contact, team and about pages, one request at a time and GAP seconds (or its robots.txt crawl delay) apart. fetch(url) gives a Page.
    Returns {'status': 'read' or why not, 'url': where the home page was read, 'pages': [{'url', 'html'}]}, home page first."""
    listed = urlsplit(website if '://' in website else 'https://' + website)
    host = (listed.hostname or '').lower().rstrip('.').removeprefix('www.')
    start = urlunsplit((listed.scheme, listed.netloc, listed.path or '/', listed.query, ''))
    gap, asked, rules = [GAP], [False], {}

    async def ask(url):
        if asked[0]:
            await sleep(gap[0])
        asked[0] = True
        return await fetch(url)

    async def robots(origin):
        """The rules of one scheme and host (RFC 9309: a robots.txt is for its own scheme, host and port)."""
        if origin not in rules:
            url = f'{origin}/robots.txt'
            for _ in range(REDIRECTS + 1):
                page = await ask(url)
                if page.status not in MOVED or not page.location:
                    break
                url = page.location
            else:
                raise FetchError('robots_error')
            # Missing (4xx) is no rules; a server error, a redirect left unanswered or a body of another type (unread) is not that.
            if not (200 <= page.status < 300 or 400 <= page.status < 500) or (page.status < 300 and page.type not in ROBOTS_TYPES):
                raise FetchError('robots_error')
            found = Robots(page.html if page.status < 300 else '')
            if found.delay > MAX_DELAY:
                raise FetchError('robots_delay')
            gap[0] = max(gap[0], found.delay)
            rules[origin] = found
        return rules[origin]

    async def follow(url, netloc=None):
        """One page, its redirects followed, every step on the company's own site (netloc: on that one) and allowed by robots.txt:
        a chain's end, not only its start, has to be the company's."""
        for _ in range(REDIRECTS + 1):
            parts = urlsplit(url)
            landed = (parts.hostname or '').lower().removeprefix('www.')
            if netloc is not None and parts.netloc != netloc:
                raise FetchError('off_site')
            if landed != host and not same_owner(host, landed):
                raise FetchError('moved')
            if not (await robots(f'{parts.scheme}://{parts.netloc}')).allows(path_of(url)):
                raise FetchError('robots_disallow')
            page = await ask(url)
            if page.status in MOVED and page.location:
                url = page.location
                continue
            return page
        raise FetchError('redirects')

    async def get(url, netloc=None):
        """follow(url), asked again over http, its robots.txt included, when https fails."""
        try:
            return await follow(url, netloc)
        except FetchError as error:
            if not url.startswith('https://') or error.kind not in FALLBACK:
                raise
        return await follow('http://' + url[len('https://'):], netloc)

    try:
        home = await get(start)
        if home.status in (404, 410) and listed.path.strip('/'):  # a listed page that is gone, on a site that is not
            home = await get(f'{urlsplit(home.url).scheme}://{listed.netloc}/')
    except FetchError as error:
        return {'status': error.kind, 'url': start, 'pages': []}
    if not readable(home):
        return {'status': f'http_{home.status}' if not 200 <= home.status < 300 else 'not_html', 'url': home.url, 'pages': []}
    kept, netloc = [home], urlsplit(home.url).netloc
    for link in choose_pages(home.html, home.url):
        try:
            page = await get(link, netloc)
        except FetchError:
            continue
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
        """(host, its row as get gives it) for every site, in host order."""
        with self.lock:
            rows = self.db.execute('select host, status, read_at, url, pages from sites order by host').fetchall()
        return [(row[0], site(row[1:])) for row in rows]


def site(row):
    status, read_at, url, pages = row
    return {'status': status, 'read_at': read_at, 'url': url, 'pages': json.loads(zlib.decompress(pages))}
