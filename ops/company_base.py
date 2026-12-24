"""dazl's company base: every business of the kinds a search asks for, in a place, from Overture Maps open data.

One small service on 127.0.0.1, beside the search service (ops/transport_launcher.py passes /companies on to it, so production
reaches it through the tunnel it already has). `refresh` copies the columns a list needs out of the public Places files (about 4 GB,
from 13); a search then reads only that copy, because reading the bucket took 32 seconds for Germany and minutes for the whole US.
Each finished list is kept as one compressed file, so paging a list of thousands never reads the copy again. No key, no model, no
paid call, and nothing about a customer is stored: a list is public data under the hash of the question.

What a row is: a business as public directories list it. Its email, phone and website are as listed and unchecked, and it carries
no date and no buying signal. Licence and attribution: https://docs.overturemaps.org/attribution/ (see NOTICE_TEXT).

  python company_base.py refresh   copy the newest release and read its own category values (about 20 minutes; at install and monthly)
  python company_base.py serve     answer on DAZL_COMPANY_BASE_PORT (default 48904)
"""
import gzip
import hashlib
import itertools
import json
import os
import re
import sys
import threading
import time
import unicodedata
import zlib
from pathlib import Path
from urllib.parse import urlsplit

BUCKET = 'overturemaps-us-west-2'
VERSION = 2  # raised when the same question would give another list: old files are then not reused
# Measured on the release of 2026-12-16 (docs/COMPANY-BASE.md has the samples). Overture's score is only "does this place exist".
CONFIDENCE = 0.6
MAX_ROWS = 100_000      # kept of one list, best first; the full count is always reported
MAX_SOURCE_ROWS = MAX_ROWS  # read of one question, the most reachable first, so a whole large country fits the service's memory
MAX_PAGE = 400
TREE_BYTES = 24_000     # the category question must fit the gateway's 32,000 byte prompt with the brief
STORE_BYTES = 2_000_000_000
CHAIN_SITES = 5         # a name or website with this many addresses in the result is a chain, for a search that wants independents
SITES_KEPT = 100_000     # companies whose site contacts are kept read in memory, the oldest read going first
PART_SECONDS = 1        # a whole list joined with site contacts is sent at least this often: the web waits 8 s for each next part
COPY_FREE_BYTES = 8_000_000_000  # what must be free before a copy starts: the old one stays until the new one is complete
NOTICE_TEXT = 'Overture Maps Foundation, overturemaps.org'
ID = re.compile(r'[0-9a-f]{24}')
NAME = re.compile(r'[a-z0-9_]{2,80}')


class Unusable(ValueError):
    """The question cannot be answered as asked; the message is a fixed code, never the caller's text."""


def home():
    return Path(os.environ.get('DAZL_COMPANY_BASE_DIR') or Path.home() / '.cache' / 'dazl-company-base')


# ---- the categories the data really uses ------------------------------------------------------------------------------------

def category_tree(rows, limit=TREE_BYTES):
    """rows: (hierarchy, count). The release's own names as one nested text, `parent(child,child)`, with the rarest names left out
    until it fits; a left-out name is still covered by its parent. A name filed under several parents keeps its most common one."""
    best = {}
    for path, count in rows:
        if path and all(isinstance(p, str) and NAME.fullmatch(p) for p in path):
            old = best.get(path[-1])
            if old is None or count > old[1]:
                best[path[-1]] = (tuple(path), count)
    totals = {}
    for path, count in best.values():
        for depth in range(1, len(path) + 1):
            totals[path[:depth]] = totals.get(path[:depth], 0) + count

    def text(least):
        tree = {}
        for path, total in totals.items():
            if total >= least:
                node = tree
                for part in path:
                    node = node.setdefault(part, {})
        def write(node):
            return ','.join(k + ('(' + write(v) + ')' if v else '') for k, v in sorted(node.items()))
        return write(tree)

    least = 1
    out = text(least)
    while len(out) > limit:
        least = max(least + 1, int(least * 1.3))
        out = text(least)
    return out


def tree_names(tree):
    return set(re.findall(r'[a-z0-9_]+', tree))


# ---- one list ---------------------------------------------------------------------------------------------------------------

def folded(text):
    text = unicodedata.normalize('NFKD', str(text or '').lower())
    return ' '.join(re.findall(r'\w+', ''.join(c for c in text if not unicodedata.combining(c))))


def site_of(url):
    """(address, host) of a listed website, or (None, None) when it is not one."""
    if not isinstance(url, str) or len(url) > 500:
        return None, None
    url = url.strip()
    if '://' not in url:
        url = 'https://' + url
    try:
        parts = urlsplit(url)
        host = (parts.hostname or '').lower().removeprefix('www.').rstrip('.')
    except ValueError:
        return None, None
    if parts.scheme.lower() not in ('http', 'https') or parts.username or '.' not in host or not re.fullmatch(r'[\w.-]+', host):
        return None, None
    return url, host


# A listed website that is a site's front page, in any language: nothing but a language, an index page and campaign tags.
FRONT = re.compile(r'(?:/[a-z]{2}(?:[-_][a-z]{2})?)?(?:/(?:index|home|default)\.\w+)?/?', re.I)


def speaks_for_site(row, host):
    """Whether what a website's pages print is this company's. Its front page's is. A company listed by one page further in may be one
    of many on a site builder or directory (the list counts a host as shared only when two of its companies are on it), so then the
    site has to carry its name, or its listed email."""
    url = urlsplit(site_of(row.get('website'))[0])
    if FRONT.fullmatch(url.path) and all(p.lower().startswith('utm_') for p in url.query.split('&') if p):
        return True
    return names_site(row.get('name'), host) or (row.get('listed_email') or '').lower().endswith('@' + host)


def domain(host):
    """The website a page's address belongs to, near enough to join pages of ONE name: branch.brand.example is brand.example."""
    labels = host.split('.')
    return '.'.join(labels[-3:] if len(labels) > 2 and len(labels[-2]) <= 3 else labels[-2:])


def listed_email(value):
    value = value.strip() if isinstance(value, str) else ''
    return value if len(value) <= 254 and re.fullmatch(r"[\w.+'-]+@[\w-]+(\.[\w-]+)+", value) else None


def names_site(name, host):
    """Whether a website's own name is this business's: a word of the name is in it, or it is in the name."""
    label = ''.join(re.findall(r'\w', ''.join(host.split('.')[:-1])))
    words = folded(name).split()
    joined = ''.join(words)
    initials = ''.join(w[0] for w in words)
    return any(len(w) >= 4 and w in label for w in words) or (len(joined) >= 3 and joined in label) \
        or any(len(p) >= 4 and p in joined for p in re.split(r'[.-]', host)[:-1]) or (len(initials) >= 3 and initials in label)


def shared_hosts(rows):
    """Website hosts that carry many businesses' pages. Group subdomains by their registrable-looking parent so site builders such as
    one-business-per-subdomain are not mistaken for each business's own site."""
    groups = {}
    for r in rows:
        if r['host']:
            key = domain(r['host'])
            entry = groups.setdefault(key, {'hosts': set(), 'names': {}})
            entry['hosts'].add(r['host'])
            entry['names'].setdefault(folded(r['name']), r['name'])
    shared = set()
    for key, entry in groups.items():
        names = entry['names']
        if len(names) > 1 and sum(names_site(n, key) for n in names.values()) < 0.3 * len(names):
            shared.update(entry['hosts'])
    return shared


def merge(rows):
    """One row per company: rows with the same website of their own, the same name on one website, the same name and address, or the same name and phone."""
    shared = shared_hosts(rows)
    parent = list(range(len(rows)))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    seen = {}
    for i, r in enumerate(rows):
        name, own = folded(r['name']), r['host'] and r['host'] not in shared
        street = folded(r['address'])
        phone = re.sub(r'\D', '', r['phone'] or '')
        keys = ([('site', r['host'])] if own else []) + ([('page', name, domain(r['host']))] if r['host'] else [])
        if street:
            keys.append(('address', name, street, folded(r['city'])))
        if len(phone) >= 7:
            keys.append(('phone', name, phone))
        for key in keys:
            if key in seen:
                parent[root(i)] = root(seen[key])
            else:
                seen[key] = i
    groups = {}
    for i, r in enumerate(rows):
        groups.setdefault(root(i), []).append(r)
    out = []
    for group in groups.values():
        def worth(r):
            return bool(r['host'] and r['host'] not in shared), bool(r['email']), bool(r['phone']), r['confidence'], r['id']
        group.sort(key=worth, reverse=True)
        row = dict(group[0])
        for field in ('email', 'phone', 'address'):
            row[field] = row[field] or next((g[field] for g in group if g[field]), None)
        row['own_site'] = bool(row['host'] and row['host'] not in shared)
        row['named_site'] = row['own_site'] and (names_site(row['name'], row['host']) or (row['email'] or '').endswith('@' + row['host']))
        row['locations'] = len({(folded(g['address']), folded(g['city'])) for g in group})
        row['brand'] = next((g['brand'] for g in group if g['brand']), None)
        row['sources'] = sorted({s for g in group for s in g['sources']})
        out.append(row)
    return out


def arrange(rows, spec):
    """The finished list: merged, without the seller, the companies already known and (when asked) chains, best first."""
    hosts = {h.lower().removeprefix('www.') for h in spec['exclude_hosts']}
    names = {folded(n) for n in spec['exclude_names']}
    def related(host):
        return bool(host and any(host == h or host.endswith('.' + h) or h.endswith('.' + host) for h in hosts))
    rows = [r for r in merge(rows) if not related(r['host']) and folded(r['name']) not in names]
    if spec['independent_only']:
        same = {}
        for r in rows:
            same[folded(r['name'])] = same.get(folded(r['name']), 0) + r['locations']
        rows = [r for r in rows if not r['brand'] and r['locations'] < CHAIN_SITES and same[folded(r['name'])] < CHAIN_SITES]
    order = {c: i for i, c in enumerate(spec['categories'])}
    # A company whose website is plainly its own and that lists an email comes first: it can be researched and written to.
    rows.sort(key=lambda r: (-r['named_site'], -r['own_site'], -bool(r['email']), min((order[c] for c in r['kinds'] if c in order), default=len(order)),
                             -r['confidence'], r['id']))
    return rows


def shown(r):
    return {'id': r['id'], 'name': r['name'], 'category': r['category'], 'website': r['website'], 'own_site': r['own_site'],
            'listed_email': r['email'], 'listed_phone': r['phone'], 'address': r['address'], 'city': r['city'], 'region': r['region'],
            'country': r['country'], 'locations': r['locations'], 'confidence': round(r['confidence'], 2), 'sources': [s for s in r['sources'] if s != 'Overture'] or r['sources']}  # Overture's own entry only says it scored the row


def clean_spec(raw, known):
    """The question with every field checked. known: the category names of the release in use."""
    if not isinstance(raw, dict):
        raise Unusable('invalid_question')

    def texts(key, most, size=200):
        value = raw.get(key, [])
        if not isinstance(value, list) or len(value) > most or any(not isinstance(v, str) or not v.strip() or len(v) > size for v in value):
            raise Unusable('invalid_' + key)
        return list(dict.fromkeys(v.strip() for v in value))

    categories = [c for c in texts('categories', 60) if c in known]
    if not categories:
        raise Unusable('no_known_category')
    places = raw.get('places')
    if not isinstance(places, list) or not 1 <= len(places) <= 8:
        raise Unusable('invalid_places')
    cleaned = []
    for p in places:
        box, country, shape = (p.get(k) for k in ('box', 'country', 'shape')) if isinstance(p, dict) else (None, None, None)
        if not isinstance(box, list) or len(box) != 4 or any(type(v) not in (int, float) for v in box) \
                or not (-90 <= box[0] < box[2] <= 90 and -180 <= box[1] < box[3] <= 180):
            raise Unusable('invalid_places')
        if not isinstance(country, str) or not re.fullmatch('[A-Z]{2}', country):
            raise Unusable('invalid_places')
        if shape is not None and (not isinstance(shape, dict) or shape.get('type') not in ('Polygon', 'MultiPolygon')):
            raise Unusable('invalid_places')
        cleaned.append({'box': box, 'country': country, 'shape': shape})
    return {'categories': categories, 'exclude_categories': [c for c in texts('exclude_categories', 60) if c in known and c not in categories],
            'exclude_hosts': texts('exclude_hosts', 200, 253), 'exclude_names': texts('exclude_names', 500, 300),
            'independent_only': raw.get('independent_only') is True, 'places': cleaned}


def connect(network=False):
    import duckdb
    c = duckdb.connect()
    if network:  # refresh only: a search needs no network at all
        c.execute("install httpfs; load httpfs; install spatial; set s3_region='us-west-2'; set threads=12")
    else:
        c.execute("load spatial; set threads=4")
    c.execute("set memory_limit='1500MB'")
    return c


SLIM = """select id::varchar as id, names."primary" as name, taxonomy."primary" as category, taxonomy.hierarchy as kinds,
  coalesce(taxonomy.alternates, []) as also, websites[1] as website, emails[1] as email, phones[1] as phone, addresses[1].freeform as address,
  addresses[1].locality as city, addresses[1].region as region, addresses[1].country as country, confidence, brand.names."primary" as brand,
  list_sort(list_distinct(list_transform(sources, lambda s: s.dataset))) as sources, bbox.xmin as x, bbox.ymin as y
  from {source} where confidence >= {confidence} and coalesce(operating_status, '') <> 'permanently_closed'
    and names."primary" is not null and taxonomy."primary" is not null order by country, category"""


def slim(c, source, target, confidence=CONFIDENCE):
    """The copy of one source file: open businesses above the confidence cut, sorted so a country is read without the others."""
    c.execute(f"copy ({SLIM.format(source=source, confidence=confidence)}) to '{target}' (format parquet, compression zstd, row_group_size 50000)")


def read_places(c, table, spec):
    """The businesses of the asked kinds inside each place's real boundary (its rectangle and country when no boundary is known).
    A business is matched on its category's whole path, so a parent category covers everything under it.
    Returns the rows and whether there are more than were read: a broader question gets its best rows, never a refusal."""
    out, more = {}, False
    for n, p in enumerate(spec['places']):
        south, west, north, east = p['box']
        share = (MAX_SOURCE_ROWS - len(out)) // (len(spec['places']) - n)  # so one large country cannot leave nothing for the next
        got = c.execute(f"""
            with near as (select * from {table} where (country = $country or country is null) and x between $west and $east
              and y between $south and $north and list_has_any(kinds, $categories) and not list_has_any(kinds, $rivals) and not list_has_any(also, $rivals))
            select id, name, category, kinds, website, email, phone, address, city, region, country, confidence, brand, sources
            from near where $shape is null or ST_Contains(ST_GeomFromGeoJSON($shape), ST_Point(x, y))
            order by website is null, email is null, confidence desc, id limit {share + 1}""",
            {'west': west, 'east': east, 'south': south, 'north': north, 'categories': spec['categories'], 'rivals': spec['exclude_categories'],
             'country': p['country'], 'shape': json.dumps(p['shape']) if p['shape'] else None}).fetchall()
        more = more or len(got) > share
        for r in got[:share]:
            website, host = site_of(r[4])
            out[r[0]] = {'id': r[0], 'name': r[1].strip()[:200], 'category': r[2], 'kinds': r[3], 'website': website, 'host': host,
                         'email': listed_email(r[5]), 'phone': r[6], 'address': r[7], 'city': r[8], 'region': r[9], 'country': r[10] or p['country'],
                         'confidence': r[11], 'brand': r[12], 'sources': sorted(s for s in r[13] or [] if s)}
    return list(out.values()), more


class Base:
    """The lists on disk and the release they are read from."""

    def __init__(self, folder=None, read=None, pages=None):
        self.folder = Path(folder or home())
        self.lists = self.folder / 'lists'
        self.read = read or self.read_source
        self.pages = pages  # the page cache: pages(host) gives the raw HTML of each page of the company's own site read, else []
        self.read_sites, self.reading_sites = {}, threading.Lock()

    def release(self):
        try:
            data = json.loads((self.folder / 'categories.json').read_text())
        except (OSError, ValueError):
            raise Unusable('categories_not_read') from None
        return data

    def read_source(self, release, spec):
        c = connect()
        try:
            return read_places(c, f"read_parquet('{self.folder}/places-{release}/*.parquet')", spec)
        finally:
            c.close()

    def build(self, raw, first=0):
        data = self.release()
        spec = clean_spec(raw, tree_names(data['tree']))
        key = hashlib.sha256(json.dumps([VERSION, CONFIDENCE, data['release'], spec], sort_keys=True).encode()).hexdigest()[:24]
        if not (self.lists / f'{key}.gz').exists():
            began = time.monotonic()
            found, more = self.read(data['release'], spec)
            rows = arrange(found, spec)
            head = {'id': key, 'release': data['release'], 'total': len(rows), 'listings': len(found), 'kept': min(len(rows), MAX_ROWS), 'more': more,
                    'with_website': sum(r['own_site'] for r in rows), 'with_email': sum(bool(r['email']) for r in rows),
                    'seconds': round(time.monotonic() - began, 1)}
            self.lists.mkdir(parents=True, exist_ok=True)
            part = self.lists / f'{key}.{os.getpid()}.{time.monotonic_ns()}.part'
            with gzip.open(part, 'wt', encoding='utf-8', compresslevel=5) as f:
                f.write(json.dumps(head) + '\n')
                for r in rows[:MAX_ROWS]:
                    f.write(json.dumps(shown(r), ensure_ascii=False) + '\n')
            part.replace(self.lists / f'{key}.gz')
            self.trim(key)
        return self.page(key, 0, first)

    def page(self, key, offset, limit):
        if not isinstance(key, str) or not ID.fullmatch(key) or not 0 <= offset <= MAX_ROWS or not 0 <= limit <= MAX_PAGE:
            raise Unusable('invalid_page')
        path = self.lists / f'{key}.gz'
        try:
            with gzip.open(path, 'rt', encoding='utf-8') as f:
                head = json.loads(f.readline())
                rows = [json.loads(line) for line in itertools.islice(f, offset, offset + limit)]
            os.utime(path)  # a list somebody still opens is kept longest
        except FileNotFoundError:
            raise Unusable('list_not_kept') from None
        return {**head, 'offset': offset, 'rows': [self.joined(r) for r in rows]}

    def joined(self, row):
        """A kept row as a page and the whole list answer it: with its site contacts when the service reads a page cache."""
        return row if self.pages is None else {**row, 'site': self.site(row)}

    def whole_joined(self, f):
        """The kept file f, opened by whole, with each row joined to its site contacts: gzip NDJSON as the file is, in parts."""
        out = zlib.compressobj(5, zlib.DEFLATED, 31)  # 31: a gzip stream, as the kept file is
        with gzip.open(f, 'rt', encoding='utf-8') as lines:
            part, began = [out.compress(next(lines).encode())], time.monotonic()
            for line in lines:
                part.append(out.compress((json.dumps(self.joined(json.loads(line)), ensure_ascii=False) + '\n').encode()))
                if time.monotonic() - began >= PART_SECONDS:
                    part.append(out.flush(zlib.Z_SYNC_FLUSH))
                    yield b''.join(part)
                    part, began = [], time.monotonic()
        part.append(out.flush())
        yield b''.join(part)

    def site(self, row):
        """The contacts the company's own website publishes, as its cached pages show them (#2550), or None when none is cached.
        A row whose website is a page about it on another site has none: that site's contacts are not the company's."""
        host = site_of(row.get('website'))[1] if row.get('own_site') else None
        if not host or self.pages is None or not speaks_for_site(row, host):
            return None
        from contact_crawler import site_contacts  # it imports this module, so not at the top
        pages = self.pages.pages(host)
        # Reading a cached page takes about 14 ms (209 KB on average, measured on real company pages), so each company's pages are read
        # once while they stay the same, not again for every page of the list and every download.
        key = (host, tuple((p['url'], p['read_at']) for p in pages))
        with self.reading_sites:  # pages are answered on several threads at once
            if key in self.read_sites:
                return self.read_sites[key]
        found = site_contacts(host, pages)
        with self.reading_sites:
            if len(self.read_sites) >= SITES_KEPT:
                self.read_sites.pop(next(iter(self.read_sites)))
            self.read_sites[key] = found
        return found

    def whole(self, key):
        """The kept file itself, opened for reading. Still open, it stays readable when trim removes it, so its time is set
        through the open file."""
        if not isinstance(key, str) or not ID.fullmatch(key):
            raise Unusable('invalid_list')
        try:
            f = (self.lists / f'{key}.gz').open('rb')
        except FileNotFoundError:
            raise Unusable('list_not_kept') from None
        os.utime(f.fileno())
        return f

    def trim(self, keep, most=STORE_BYTES):
        files = sorted(((p.stat().st_mtime, p.stat().st_size, p) for p in self.lists.glob('*.gz')), reverse=True)
        used = 0
        for _, size, path in files:
            used += size
            if used > most and path.stem != keep:
                path.unlink(missing_ok=True)


def refresh(folder=None):
    """Copy the newest release and read its category values. Lists go on using the old copy until the new one is complete."""
    import shutil
    import urllib.request
    listing = urllib.request.urlopen(f'https://{BUCKET}.s3.amazonaws.com/?list-type=2&prefix=release/&delimiter=/', timeout=30).read().decode()
    release = max(re.findall(r'<Prefix>release/(\d{4}-\d\d-\d\d\.\d+)/</Prefix>', listing))
    folder = Path(folder or home())
    done, half = folder / f'places-{release}', folder / f'half-{release}'
    c = connect(network=True)
    if not done.exists():
        half.mkdir(parents=True, exist_ok=True)
        c.execute(f"set temp_directory='{half}/tmp'")
        if shutil.disk_usage(folder).free < COPY_FREE_BYTES:
            raise SystemExit(f'not enough free disk: {COPY_FREE_BYTES} bytes are needed')
        files = [r[0] for r in c.execute(f"select file from glob('s3://{BUCKET}/release/{release}/theme=places/type=place/*') order by 1").fetchall()]
        for n, name in enumerate(files):  # a file already copied is kept, so a broken-off refresh goes on where it stopped
            if not (half / f'{n}.parquet').exists():
                slim(c, f"read_parquet('{name}')", half / f'{n}.part')
                (half / f'{n}.part').replace(half / f'{n}.parquet')
        shutil.rmtree(half / 'tmp', ignore_errors=True)
        half.replace(done)
    rows = c.execute(f"select kinds, count(*) from read_parquet('{done}/*.parquet') group by 1").fetchall()
    data = {'release': release, 'read_at': int(time.time()), 'places': sum(r[1] for r in rows), 'values': len({r[0][-1] for r in rows if r[0]}), 'tree': category_tree(rows)}
    part = folder / 'categories.part'
    part.write_text(json.dumps(data))
    part.replace(folder / 'categories.json')
    for old in [*folder.glob('places-*'), *folder.glob('half-*')]:
        if old != done:
            shutil.rmtree(old)
    return {**data, 'tree': len(data['tree'])}


def serving():
    """The company base as the service runs it: rows carry contacts from the page cache the search's page reading fills."""
    import company_pages
    cache = os.environ.get('DAZL_COMPANY_PAGES') or str(Path.home() / '.local/share/dazl-company-base/pages.sqlite')
    return Base(pages=company_pages.Cache(cache))


def app(base=None):
    import asyncio
    from aiohttp import web
    base = base or Base()
    reading = asyncio.Semaphore(1)  # one read of the copy at a time: it may use 1.5 GB and the service has 2.5 GB

    def refused(error):
        code = str(error)
        return web.json_response({'error': code}, status=503 if code == 'categories_not_read' else 404 if code == 'list_not_kept' else 400)

    def answer(work):
        async def handler(request):
            try:
                return web.json_response(await work(request))
            except Unusable as error:
                return refused(error)
            except Exception as error:
                print(f'company_base_failed kind={type(error).__name__}', file=sys.stderr, flush=True)
                return web.json_response({'error': 'company_base_unavailable'}, status=503)
        return handler

    async def categories(_request):
        data = await asyncio.to_thread(base.release)
        return {'release': data['release'], 'tree': data['tree'], 'source': NOTICE_TEXT}

    async def build(request):
        try:
            raw = await request.json()
            first = raw.get('first', 0)
        except (ValueError, AttributeError):
            raise Unusable('invalid_question') from None
        if type(first) is not int or not 0 <= first <= MAX_PAGE:
            raise Unusable('invalid_page')
        async with reading:
            return await asyncio.to_thread(base.build, raw, first)

    async def page(request):
        try:
            offset, limit = int(request.query.get('offset', 0)), int(request.query.get('limit', 50))
        except ValueError:
            raise Unusable('invalid_page') from None
        return await asyncio.to_thread(base.page, request.match_info['id'], offset, limit)

    async def rows(request):
        # The whole list in one read: the kept file as it is on disk, its head line first, then every row in order. It stays
        # compressed, so the tunnel carries about a fifth of the bytes. Content-Length is the file's size, so a cut-off answer is
        # seen as one by the reader. An error once the answer has begun closes the connection instead of ending it cleanly.
        # With a page cache each row also carries its site contacts, as a page's rows do (#2550): the file is then re-read and
        # compressed again, with no length, so a cut-off answer is seen by the chunked encoding's missing end and the rows' count.
        try:
            f = await asyncio.to_thread(base.whole, request.match_info['id'])
        except Unusable as error:
            return refused(error)
        with f:
            out = web.StreamResponse(headers={'Content-Type': 'application/x-ndjson', 'Content-Encoding': 'gzip'})
            if base.pages is None:
                out.content_length = os.fstat(f.fileno()).st_size
                parts = iter(lambda: f.read(1 << 16), b'')
            else:
                parts = base.whole_joined(f)
            await out.prepare(request)
            while chunk := await asyncio.to_thread(next, parts, b''):
                await out.write(chunk)
            await out.write_eof()
        return out

    out = web.Application(client_max_size=2_000_000)
    out.router.add_get('/companies/categories', answer(categories))
    out.router.add_post('/companies', answer(build))
    out.router.add_get('/companies/{id}', answer(page))
    out.router.add_get('/companies/{id}/rows', rows)
    return out


if __name__ == '__main__':
    if sys.argv[1:] == ['refresh']:
        print(json.dumps(refresh()))
    elif sys.argv[1:] == ['serve']:
        from aiohttp import web
        web.run_app(app(serving()), host='127.0.0.1', port=int(os.environ.get('DAZL_COMPANY_BASE_PORT') or 48904), access_log=None, print=None)
    else:
        sys.exit('usage: company_base.py refresh|serve')
