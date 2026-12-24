"""The websites of a search's company list, for the team read (web/lib/search/team-read.ts; #1910, #2406, #2550).

Each listed company that has its own website is read through company_pages.read_site and kept whole in its cache, and the search
gets the companies one at a time as their sites are read (asked in the list's order, sent as each is done). The search checks what
the model read on those pages and sends each company's people and addresses back; they are kept beside the pages under the site's
host, so the company list shows them and the contact crawler can join them. Only a host this list was sent can have them kept. This runs in the search service (ops/transport_launcher.py), under the gateway's
Python: on the company base's older TLS library about 2% of sites answered every request with a bot check.

A page leaves this host without its scripts, styles and comments, which the search's page reader never shows (web/lib/page-markup.ts
visibleHtml). On 167 saved pages of an accuracy set the text read from the trimmed page was the same as from the whole page, at 42% of
its bytes. The cache keeps the whole page.

The cache holds what companies publish, people's names and addresses included, so it stays on this host; only the companies of a
search's own list are sent, to that search.
"""
import asyncio
import hmac
import json
import os
import re
import sqlite3
import sys
import time
from pathlib import Path
from urllib.parse import unquote, urlsplit

from aiohttp import ClientError, ClientSession, ClientTimeout, web

import company_pages
from company_base import site_of

LIST_ID = re.compile(r'[0-9a-f]{24}')
MOST = 1000             # companies of one list read for one search
LIST_PAGE = 400         # the company base's longest page (company_base.MAX_PAGE)
SITES_AT_ONCE = 40      # the service's memory limit is 512 MB, shared with the gateway; a site is up to four pages of up to 1 MB
FRESH = 7 * 86_400      # a site read within this many seconds is not read again
FRESH_FAILED = 86_400   # nor one whose read failed within this
ROWS_SENT = 50          # team reads sent back at once
PEOPLE = 12             # people kept for one company (team-read.ts TEAM_READ_PEOPLE)
TRIM = re.compile(r'<(script|style|noscript)\b[^>]*>.*?</\1\s*>|<!--.*?-->', re.I | re.S)


def default_path():
    return os.environ.get('DAZL_COMPANY_PAGES') or str(Path.home() / '.local/share/dazl-company-base/pages.sqlite')


def trimmed(html):
    return TRIM.sub(' ', html)


def kind(url, first):
    """What a page is to the team read, which reads team pages first: the home page, or a team, about or contact page by its path."""
    if first:
        return 'home'
    path = unquote(urlsplit(url).path).lower()
    # The fetch opens these pages in other languages too (company_pages.LINK); a legal notice names who runs the company.
    last = re.sub(r"[-_\s'\u2019]+", '', company_pages.PAGE_END.sub('', path.rstrip('/').rsplit('/', 1)[-1]))
    if company_pages.LINK.fullmatch(last):
        for words, name in ((company_pages.PEOPLE, 'team'), (company_pages.LEGAL, 'about'), (company_pages.CONTACT, 'contact'), (company_pages.ABOUT, 'about')):
            if re.search(words, last):
                return name
    for word, name in (('team', 'team'), ('staff', 'team'), ('people', 'team'), ('about', 'about'), ('contact', 'contact')):
        if word in path:
            return name
    return None


def text(value, most):
    return value.strip()[:most] if isinstance(value, str) and value.strip() else None


class Store:
    """The page cache, and beside it in the same file each site's last checked team read, one row a host, and the hosts each list
    was sent."""

    def __init__(self, path):
        self.pages = company_pages.Cache(path)
        self.db = self.pages.db
        self.db.execute('create table if not exists team_reads (host text primary key, read_at integer not null, people text not null, '
                        'emails text not null) without rowid')
        self.db.execute('create table if not exists sent (list text not null, host text not null, primary key (list, host)) without rowid')

    def mark_sent(self, key, host):
        with self.db:
            self.db.execute('insert or ignore into sent values (?, ?)', (key, host))

    def was_sent(self, key, host):
        return self.db.execute('select 1 from sent where list = ? and host = ?', (key, host)).fetchone() is not None

    def site(self, host, now):
        got = self.pages.get(host)
        if got and now - got['read_at'] < (FRESH if got['status'] == 'read' else FRESH_FAILED):
            return got
        return None

    def put_read(self, host, read_at, people, emails):
        with self.db:
            self.db.execute('insert or replace into team_reads values (?, ?, ?, ?)',
                            (host, read_at, json.dumps(people, ensure_ascii=False), json.dumps(emails, ensure_ascii=False)))

    def reads(self, hosts):
        hosts = sorted(set(hosts))
        if not hosts:
            return {}
        found = self.db.execute(f'select host, read_at, people, emails from team_reads where host in ({",".join("?" * len(hosts))})', hosts)
        return {h: {'read_at': at, 'people': json.loads(people), 'emails': json.loads(emails)} for h, at, people, emails in found}


async def read_list(rows, fetch, store, now=time.time):
    """(row, read) for each listed company with its own website, as its site is read. Sites are asked in the list's order; a site
    read recently comes from the cache, and one website listed twice is read once and sent once, for the first company listed
    with it (the list shows its read on each).

    A site holds its place among the SITES_AT_ONCE until the caller has taken its read, so a caller that takes them slowly (the
    search waits for the model) slows the reading instead of piling pages up in memory."""
    hosts = {}
    for row in rows:
        _, host = site_of(row.get('website'))
        if host and row.get('own_site') is True:
            hosts.setdefault(host, []).append(row)
    gate, done = asyncio.Semaphore(SITES_AT_ONCE), asyncio.Queue()

    async def site(host, listed):
        async with gate:
            read = None
            try:
                read = store.site(host, int(now()))
                if read is None:
                    read = await company_pages.read_site(listed[0]['website'], fetch)
                    store.pages.put(host, read, int(now()))
            except Exception as error:  # a cache that cannot be written (a full disk) costs this site, not the rest of the list
                print(f'list_pages: a site was not read or kept: {type(error).__name__}', file=sys.stderr)
                read = read or {'status': 'failed', 'url': listed[0]['website'], 'pages': []}
            taken = asyncio.Event()
            await done.put((listed, read, taken))
            await taken.wait()

    work = [asyncio.ensure_future(site(host, listed)) for host, listed in hosts.items()]
    try:
        for _ in work:
            listed, read, taken = await done.get()
            try:
                yield listed[0], read
            finally:
                taken.set()
    finally:
        for task in work:
            task.cancel()


def line(row, read):
    pages = [{'url': p['url'], 'kind': kind(p['url'], i == 0), 'html': trimmed(p['html'])} for i, p in enumerate(read['pages'])]
    return {'company_id': row.get('id'), 'name': row.get('name'), 'website': row.get('website'), 'status': read['status'], 'pages': pages}


def clean_read(row):
    """One company's checked team read as the search sends it, or None when it is not one. Only its shape is checked here: what the
    pages print was checked by the search (team-read.ts)."""
    _, host = site_of(row.get('website')) if isinstance(row, dict) else (None, None)
    if not host or not isinstance(row.get('people'), list) or not isinstance(row.get('emails'), list):
        return None
    people = []
    for p in row['people'][:PEOPLE]:
        name = text(p.get('name'), 200) if isinstance(p, dict) else None
        if name:
            people.append({'name': name, 'title': text(p.get('title'), 200), 'email': text(p.get('email'), 254),
                           'source_url': text(p.get('source_url'), 500)})
    emails = [e for e in (text(e, 254) for e in row['emails'][:20]) if e and '@' in e]
    return host, people, emails


def install(app, companies, token, store=None, web_pages=None, now=time.time):
    """The list routes on the search service: POST /companies/{id}/pages, POST /companies/{id}/people, and each page of a list
    with its companies' team reads. Both posts need the gateway's token: one makes this host read websites, the other writes."""
    held = {}

    def opened():
        if 'store' not in held:
            held['store'] = store or Store(default_path())
        return held['store']

    def allowed(request):
        return bool(token) and hmac.compare_digest(request.headers.get('Authorization', ''), f'Bearer {token}')

    async def listed(client, key, most):
        """The list's first `most` companies with a website of their own, looked for among at most three times as many."""
        own, offset = [], 0
        while len(own) < most and offset < most * 3:
            async with client.get(f'{companies}/companies/{key}', params={'offset': offset, 'limit': LIST_PAGE}) as answer:
                if answer.status == 404 and not offset:
                    return None
                if answer.status != 200:
                    raise ClientError()
                page = (await answer.json()).get('rows') or []
            own += [r for r in page if isinstance(r, dict) and r.get('own_site') is True and site_of(r.get('website'))[1]]
            offset += len(page)
            if len(page) < LIST_PAGE:
                break
        return own[:most]

    async def pages(request):
        key = request.match_info['id']
        if not allowed(request):
            return web.json_response({'error': 'unauthorized'}, status=401)
        try:
            most = (await request.json()).get('most', MOST)
        except (ValueError, AttributeError):
            most = None
        if not LIST_ID.fullmatch(key) or type(most) is not int or not 1 <= most <= MOST:
            return web.json_response({'error': 'invalid_question'}, status=400)
        try:
            async with ClientSession(timeout=ClientTimeout(total=30)) as client:
                rows = await listed(client, key, most)
        except (ClientError, asyncio.TimeoutError, ValueError):
            return web.json_response({'error': 'company_base_unavailable'}, status=503)
        if rows is None:
            return web.json_response({'error': 'list_not_kept'}, status=404)
        answer = web.StreamResponse(headers={'Content-Type': 'application/x-ndjson'})
        answer.enable_compression()
        await answer.prepare(request)
        statuses = {}
        async with (web_pages() if web_pages else company_pages.Web(SITES_AT_ONCE)) as reader:
            async for row, read in read_list(rows, reader.fetch, opened(), now):
                opened().mark_sent(key, site_of(row.get('website'))[1])
                statuses[read['status']] = statuses.get(read['status'], 0) + 1
                await answer.write((json.dumps(line(row, read), ensure_ascii=False) + '\n').encode())
        await answer.write((json.dumps({'done': True, 'sites': sum(statuses.values()), 'statuses': statuses}) + '\n').encode())
        await answer.write_eof()
        return answer

    async def people(request):
        key = request.match_info['id']
        if not allowed(request):
            return web.json_response({'error': 'unauthorized'}, status=401)
        try:
            rows = (await request.json()).get('rows')
        except (ValueError, AttributeError):
            rows = None
        if not LIST_ID.fullmatch(key) or not isinstance(rows, list) or not 1 <= len(rows) <= ROWS_SENT:
            return web.json_response({'error': 'invalid_question'}, status=400)
        kept = [r for r in map(clean_read, rows) if r and opened().was_sent(key, r[0])]
        for host, found, emails in kept:
            opened().put_read(host, int(now()), found, emails)
        return web.json_response({'kept': len(kept)})

    app.router.add_post('/companies/{id}/pages', pages)
    app.router.add_post('/companies/{id}/people', people)
    return opened


def with_reads(body, opened):
    """A page of a list as the company base answered it, each company with its site's team read when there is one. The list is
    shown without them when they cannot be read."""
    try:
        page = json.loads(body)
        rows = page.get('rows') if isinstance(page, dict) else None
        if not isinstance(rows, list):
            return body
        hosts = {i: site_of(r.get('website'))[1] for i, r in enumerate(rows) if isinstance(r, dict)}
        reads = opened().reads(h for h in hosts.values() if h)
    except (ValueError, OSError, sqlite3.Error):
        return body
    for i, host in hosts.items():
        # A row whose website is not its own (a chain's) was not read: the site's people are not its people.
        if host in reads and rows[i].get('own_site') is True:
            rows[i]['team'] = reads[host]
    return json.dumps(page, ensure_ascii=False).encode()
