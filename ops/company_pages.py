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
server. A hand check of 30 sites that another run of 523 left unread found 6 that answer only over http (`ask`) and 7 behind more
than two redirects (`REDIRECTS`).

A cache is one SQLite file on the search host. It holds what companies publish, people's names and addresses included, so it never
leaves that host.
"""
import asyncio
import ipaddress
import json
import re
import socket
import sqlite3
import zlib
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import aiohttp
from aiohttp.abc import AbstractResolver

UA = 'dazl-contact-check/1.0 (+https://dazl.ai/bot)'  # the contact crawler's (ops/contact_crawler.py), so a site sees one dazl reader
PAGE_BYTES = 1_000_000  # one page is read up to here
HEADER_BYTES = 65_536   # longest header line taken; the longest of the 1,000 sites was 19,268 bytes
REDIRECTS = 10          # a chain's end may not be the company's: 2 of the 3 chains past 5 on the 1,000 list ended on another owner's spam
SUBPAGES = 3
HTML_TYPES = ('text/html', 'application/xhtml+xml', '')
MOVED = (301, 302, 303, 307, 308)
FALLBACK = ('tls_error', 'unreachable', 'disconnected', 'timeout')  # https failures http may not share; no address fails both
LINK = re.compile(r'team|about|contact|staff|people|our-|meet', re.I)
PEOPLE = re.compile(r'team|staff|people|meet', re.I)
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

    async def __aenter__(self):
        self.session = client(PublicResolver(), self.concurrency)
        self.gate = asyncio.Semaphore(self.concurrency)
        return self

    async def __aexit__(self, *exc):
        await self.session.close()

    async def fetch(self, url):
        async with self.gate:  # a request waits here, not for a pooled connection, which aiohttp bills to the request's 10 s
            return await fetch(self.session, url)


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
            raw = await body(answer.content) if 200 <= answer.status < 300 and type in HTML_TYPES else b''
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


async def follow(url, fetch):
    for _ in range(REDIRECTS + 1):
        page = await fetch(url)
        if page.status in MOVED and page.location:
            url = page.location
            continue
        return page
    raise FetchError('redirects')


async def ask(url, fetch):
    """follow(url), asked again over http when https fails."""
    try:
        return await follow(url, fetch)
    except FetchError as error:
        if not url.startswith('https://') or error.kind not in FALLBACK:
            raise
    return await follow('http://' + url[len('https://'):], fetch)


def readable(page):
    return page is not None and 200 <= page.status < 300 and page.type in HTML_TYPES


def team_links(html, url):
    """The site's own team, about and contact pages linked from this page, people pages first, at most SUBPAGES."""
    host, links = urlsplit(url).hostname, []
    for href in re.findall(r'href=["\']([^"\'#]+)', html):
        try:
            link = urljoin(url, href.strip())
            parts = urlsplit(link)
        except ValueError:
            continue
        if parts.scheme in ('http', 'https') and parts.hostname == host and LINK.search(parts.path) and link not in links and link != url:
            links.append(link)
    links.sort(key=lambda link: (not PEOPLE.search(link), len(link)))
    return links[:SUBPAGES]


async def read_site(website, fetch):
    """Read one company's website, over https unless only http answers: its home page, then its own team, about and contact pages.
    fetch(url) gives a Page.
    Returns {'status': 'read' or why not, 'url': where the home page was read, 'pages': [{'url', 'html'}]}, home page first."""
    listed = website if '://' in website else 'https://' + website
    try:
        home = await ask(listed, fetch)
        parts = urlsplit(listed)
        if home.status in (404, 410) and parts.path.strip('/'):  # a listed page that is gone, on a site that is not
            home = await ask(f'{parts.scheme}://{parts.netloc}/', fetch)
    except FetchError as error:
        return {'status': error.kind, 'url': listed, 'pages': []}
    if not readable(home):
        return {'status': f'http_{home.status}' if not 200 <= home.status < 300 else 'not_html', 'url': home.url, 'pages': []}

    async def quietly(url):
        try:
            return await ask(url, fetch)
        except FetchError:
            return None

    more = await asyncio.gather(*(quietly(link) for link in team_links(home.html, home.url)))
    kept = [home] + [p for p in more if readable(p)]
    return {'status': 'read', 'url': home.url, 'pages': [{'url': p.url, 'html': p.html} for p in kept]}


class Cache:
    """One row a website: its status, when it was read, and its pages' HTML as sent, compressed."""

    def __init__(self, path):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.execute('create table if not exists sites (host text primary key, status text not null, read_at integer not null, '
                        'url text not null, pages blob not null) without rowid')

    def put(self, host, result, read_at):
        pages = zlib.compress(json.dumps(result['pages'], ensure_ascii=False).encode())
        with self.db:
            self.db.execute('insert or replace into sites values (?, ?, ?, ?, ?)', (host, result['status'], read_at, result['url'], pages))

    def get(self, host):
        row = self.db.execute('select status, read_at, url, pages from sites where host = ?', (host,)).fetchone()
        if row is None:
            return None
        return {'status': row[0], 'read_at': row[1], 'url': row[2], 'pages': json.loads(zlib.decompress(row[3]))}
