"""dazl's company base: every business of the kinds a search asks for, in a place, from Overture Maps open data.

One small service on 127.0.0.1, beside the search service (ops/transport_launcher.py passes /companies on to it, so production
reaches it through the tunnel it already has). `refresh` copies the columns a list needs out of the public Places files (about 4 GB,
from 13); a search then reads only that copy, because reading the bucket took 32 seconds for Germany and minutes for the whole US.
A list holds every business that matches, however many: it is made by DuckDB, which keeps what does not fit its memory limit on
disk meanwhile. Each finished list is kept as one compressed file, so paging a list of millions never reads the copy again. No key,
no model, no paid call, and nothing about a customer is stored: a list is public data under the hash of the question.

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
import shutil
import sys
import threading
import time
import unicodedata
import zlib
from pathlib import Path
from urllib.parse import urlsplit

BUCKET = 'overturemaps-us-west-2'
VERSION = 4  # raised when the same question would give another list (4: matching primary categories per row)
# Measured on the release of 2026-12-16 (docs/COMPANY-BASE.md has the samples). Overture's score is only "does this place exist".
CONFIDENCE = 0.6
MAX_PAGE = 400
MEMORY = '1500MB'       # DuckDB's limit for one read: the service has 2.5 GB, and a list longer than this fits is kept on disk while it is made
BATCH = 10_000          # rows Python holds at a time while it makes a list
BUILD_FREE_BYTES = 3_000_000_000  # a list is not made, or stops, when less disk than this would be left free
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


def listing(name, website, email, phone, address, city):
    """What one listing is matched on, from its own fields: its name, website and the website's host and owner, its email, and its
    name, street and town folded for comparing, its phone's digits and whether its website is named after it."""
    name = name.strip()[:200]
    website, host = site_of(website)
    return (name, website, host, domain(host) if host else None, listed_email(email), folded(name), folded(address), folded(city),
            re.sub(r'\D', '', phone or ''), bool(host) and names_site(name, host))


LISTING = ('name varchar, website varchar, host varchar, owner varchar, email varchar, fname varchar, fstreet varchar, fcity varchar, '
           'digits varchar, named boolean')
SPACE = ' || '.join(f'chr({n})' for n in range(sys.maxunicode + 1) if chr(n).isspace())  # what str.strip() takes off a text
# listing() and names_site() as DuckDB macros, for a listing whose website is a plain address and whose email and phone are ASCII; a
# name, street or town that is not ASCII is folded by folded(), once a text. For those they give exactly what the Python gives
# (test_company_base compares them on random texts), so a list of millions needs Python only for the few listings that are not plain.
# DuckDB's length, left and substr count code points, as Python does. Lambda names end in _ so they never meet a column's name.
MACROS = rf"""
create or replace temp macro is_ascii(x) as x is null or strlen(x) = length(x);
create or replace temp macro stripped(x) as trim(x, {SPACE});
create or replace temp macro fold(x) as array_to_string(regexp_extract_all(lower(coalesce(x, '')), '[a-z0-9_]+'), ' ');
create or replace temp macro email_of(e) as case when length(stripped(e)) <= 254
  and regexp_full_match(stripped(e), '[A-Za-z0-9_.+''-]+@[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+') then stripped(e) end;
create or replace temp macro plain_site(w) as w is null or (length(w) <= 500 and regexp_full_match(w, '(?i:https?://)?[A-Za-z0-9._-]+(:[0-9]*)?([/?#][!-~]*)?')
  and not regexp_matches(w, '[@\[\]\\]') and (regexp_matches(w, '^(?i:https?)://') or not contains(w, '://')));
create or replace temp macro plain(website, email, phone) as is_ascii(email) and is_ascii(phone) and plain_site(website);
create or replace temp macro site_host(w) as rtrim(regexp_replace(lower(split_part(regexp_extract(regexp_replace(w, '^(?i:https?)://', ''), '^[^/?#]*'), ':', 1)),
  '^www\.', ''), '.');
create or replace temp macro owner_of(host) as case when len(string_split(host, '.')) > 2 and length(string_split(host, '.')[-2]) <= 3
  then array_to_string(string_split(host, '.')[-3:], '.') else array_to_string(string_split(host, '.')[-2:], '.') end;
create or replace temp macro words_of(f) as case when f = '' then []::varchar[] else string_split(f, ' ') end;
create or replace temp macro label_of(host) as regexp_replace(regexp_replace(host, '\.[^.]*$', ''), '[^a-z0-9_]', '', 'g');
create or replace temp macro initials_of(f) as array_to_string(list_transform(words_of(f), lambda w_: left(w_, 1)), '');
create or replace temp macro named_after(f, host) as len(list_filter(words_of(f), lambda w_: length(w_) >= 4 and contains(label_of(host), w_))) > 0
  or (length(replace(f, ' ', '')) >= 3 and contains(label_of(host), replace(f, ' ', '')))
  or len(list_filter(list_slice(string_split_regex(host, '[.-]'), 1, len(string_split_regex(host, '[.-]')) - 1),
    lambda p_: length(p_) >= 4 and contains(replace(f, ' ', ''), p_))) > 0
  or (length(initials_of(f)) >= 3 and contains(label_of(host), initials_of(f)));
"""


def batches(c, query, params=None):
    result = c.execute(query, params or {})
    while batch := result.fetchmany(BATCH):
        yield batch


def load(c, table, rows):
    """rows into table, one parameter a column, so a batch reaches DuckDB without a file on the way."""
    columns = [list(column) for column in zip(*rows)]
    c.execute(f"insert into {table} select {', '.join(f'unnest(${n + 1})' for n in range(len(columns)))}", columns)


def match(c, room):
    """What every listing of the table `listing` of c is matched on, as the table `matched`: the macros for the plain ones, listing()
    for the others, one batch at a time."""
    c.execute(MACROS)
    writer = c.cursor()  # c streams a batch while writer stores what Python made of the one before
    c.execute("""create table texts as select distinct t from (select unnest([substr(stripped(name), 1, 200), address, city]) as t
        from listing where plain(website, email, phone)) where not is_ascii(t)""")
    c.execute('create table folds (t varchar, f varchar)')
    for batch in batches(c, 'select t from texts'):
        load(writer, 'folds', [(t, folded(t)) for (t,) in batch])
    c.execute(f'drop table texts; create table matched (i bigint, {LISTING})')
    c.execute("""insert into matched select i, name, website, host, case when host is not null then owner_of(host) end, email, fname, fstreet,
          fcity, digits, host is not null and named_after(fname, host)
        from (select i, name, website, host, email, digits, coalesce(n.f, fold(name)) as fname, coalesce(a.f, fold(address)) as fstreet,
            coalesce(t.f, fold(city)) as fcity
          from (select i, substr(stripped(name), 1, 200) as name, email_of(email) as email, address, city,
              regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') as digits,
              case when contains(site_host(website), '.') then case when contains(website, '://') then website else 'https://' || website end end as website,
              case when contains(site_host(website), '.') then site_host(website) end as host
            from listing where plain(website, email, phone)) p
          left join folds n on n.t = p.name left join folds a on a.t = p.address left join folds t on t.t = p.city)""")
    c.execute('drop table folds')
    room()
    for batch in batches(c, 'select i, name, website, email, phone, address, city from listing where not plain(website, email, phone)'):
        load(writer, 'matched', [(i, *listing(*fields)) for i, *fields in batch])
        room()
    # A website that carries many businesses' pages is nobody's own. Subdomains are grouped by their registrable-looking owner, so
    # a site builder's one-business-per-subdomain pages are not mistaken for each business's own site.
    c.execute("""create table site_names as select owner, named_after(fname, owner) as named
        from (select owner, fname from matched where owner is not null and is_ascii(owner) group by owner, fname)""")
    for batch in batches(c, 'select owner, any_value(name) from matched where owner is not null and not is_ascii(owner) group by owner, fname'):
        load(writer, 'site_names', [(owner, names_site(name, owner)) for owner, name in batch])
    c.execute("""create table shared as select owner from site_names group by owner
        having count(*) > 1 and count_if(named) < 0.3::double * count(*)""")
    c.execute('drop table site_names')


def arrange(c, spec, room):
    """The finished list from the table `listing` of c, as the table `final`: one row a company, without the seller, the companies
    already known and (when asked) chains. Every step is a query of DuckDB, which keeps what does not fit its memory limit on disk,
    so a list of any length is made in the same memory."""
    match(c, room)
    c.execute("""create table rows as select l.i, l.id, m.name, l.category, l.kinds, m.website, m.host, m.owner, m.email, l.phone, l.address, l.city,
          l.region, l.country, l.confidence, l.brand, l.sources, m.fname, m.fstreet, m.fcity, m.digits, m.named,
          m.host is not null and m.owner not in (select owner from shared) as own
        from listing l join matched m using (i)""")
    c.execute('drop table matched; drop table shared; drop table listing')
    room()
    # One company is the listings joined by the same website of their own, the same name on one website, the same name and
    # address, or the same name and phone. Each listing takes the lowest number of the listings it shares one of these with, and
    # then the number that one took, until no number changes: every listing of a company ends on the same number.
    c.execute("""create table keys as select i, 'site' || chr(31) || host as k from rows where own
        union all select i, concat_ws(chr(31), 'page', fname, owner) from rows where host is not null
        union all select i, concat_ws(chr(31), 'address', fname, fstreet, fcity) from rows where fstreet <> ''
        union all select i, concat_ws(chr(31), 'phone', fname, digits) from rows where length(digits) >= 7""")
    c.execute('create table company as select i, i as l from rows')
    while True:
        c.execute("""create table step as with low as (select k, min(l) as l from keys join company using (i) group by k),
              near as (select keys.i, min(low.l) as l from keys join low using (k) group by keys.i)
            select company.i, least(company.l, coalesce(near.l, company.l)) as l from company left join near using (i)""")
        c.execute('create table jump as select step.i, up.l from step join step up on up.i = step.l')
        changed = c.execute('select count(*) from company join jump using (i) where company.l <> jump.l').fetchone()[0]
        c.execute('drop table company; drop table step; alter table jump rename to company')
        room()
        if not changed:
            break
    # A company is shown as its best listing (a website of its own, an email, a phone, the surest), with an email, phone, address and
    # brand from the next best listing that has one.
    c.execute("""create table ranked as select rows.*, company.l, row_number() over (partition by company.l
          order by own desc, email is not null desc, coalesce(phone, '') <> '' desc, confidence desc, id desc) as rank
        from rows join company using (i)""")
    c.execute('drop table rows; drop table keys; drop table company')
    c.execute("""create table merged as select b.id, b.name, b.fname, b.category, b.kinds, b.website, b.host, b.own as own_site,
          b.own and (b.named or coalesce(ends_with(f.email, '@' || b.host), false)) as named_site, f.email, f.phone, f.address, b.city,
          b.region, b.country, b.confidence, f.brand, f.locations, f.sources
        from ranked b join (select l, arg_min(email, rank) filter (where email is not null) as email,
            arg_min(phone, rank) filter (where phone <> '') as phone, arg_min(address, rank) filter (where address <> '') as address,
            arg_min(brand, rank) filter (where brand <> '') as brand, count(distinct [fstreet, fcity]) as locations,
            list_sort(list_distinct(flatten(list(sources)))) as sources
          from ranked group by l) f using (l)
        where b.rank = 1""")
    c.execute('drop table ranked')
    room()
    c.execute("""create table kept as select * from merged
        where not coalesce(len(list_filter($hosts::varchar[], lambda h_: host = h_ or ends_with(host, '.' || h_) or ends_with(h_, '.' || host))) > 0, false)
          and not list_contains($names::varchar[], fname)
        qualify not $independent or (brand is null and locations < $chain and sum(locations) over (partition by fname) < $chain)""",
              {'hosts': sorted({h.lower().removeprefix('www.') for h in spec['exclude_hosts']}), 'names': sorted({folded(n) for n in spec['exclude_names']}),
               'independent': spec['independent_only'], 'chain': CHAIN_SITES})
    c.execute('drop table merged')
    # As shown: confidence to two places as Python rounds it, and Overture's own entry left out of the sources when there are others,
    # since it only says Overture scored the row. A company whose website is plainly its own and that lists an email comes first: it
    # can be researched and written to.
    c.execute('create table rounded (confidence double, shown double)')
    writer = c.cursor()
    for batch in batches(c, 'select distinct confidence from kept'):
        load(writer, 'rounded', [(x, round(x, 2)) for (x,) in batch])
    c.execute("""create table final as select row_number() over (order by named_site desc, own_site desc, email is not null desc,
          coalesce(list_min(list_transform(list_filter(kinds, lambda k_: list_contains($kinds, k_)), lambda k_: list_position($kinds, k_))), len($kinds) + 1),
          confidence desc, id) as pos,
        id, name, category, list_filter(kinds, lambda k_: list_contains($kinds, k_)) as matched_categories,
        website, own_site, email as listed_email, phone as listed_phone, address, city, region, country, locations,
        rounded.shown as confidence,
        case when len(list_filter(sources, lambda s_: s_ <> 'Overture')) > 0 then list_filter(sources, lambda s_: s_ <> 'Overture') else sources end as sources
      from kept join rounded using (confidence)""", {'kinds': spec['categories']})
    c.execute('drop table kept; drop table rounded')


SHOWN = ('id', 'name', 'category', 'matched_categories', 'website', 'own_site', 'listed_email', 'listed_phone', 'address', 'city', 'region', 'country', 'locations',
         'confidence', 'sources')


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
    spec = {'categories': categories, 'exclude_categories': [c for c in texts('exclude_categories', 60) if c in known and c not in categories],
            'exclude_hosts': texts('exclude_hosts', 200, 253), 'exclude_names': texts('exclude_names', 500, 300),
            'independent_only': raw.get('independent_only') is True, 'places': cleaned}
    primary = [c for c in texts('exclude_primary_categories', 60) if c in known and c not in categories]
    if primary:
        spec['exclude_primary_categories'] = primary
        if raw.get('primary_category_precedence') is True:
            spec['primary_category_precedence'] = True
    return spec


def connect(network=False):
    import duckdb
    c = duckdb.connect()
    if network:  # refresh only: a search needs no network at all
        c.execute("install httpfs; load httpfs; install spatial; set s3_region='us-west-2'; set threads=12")
    else:
        c.execute("load spatial; set threads=4")
    c.execute(f"set memory_limit='{MEMORY}'")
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
    """Every business of the asked kinds inside each place's real boundary (its rectangle and country when no boundary is known), as
    the table `listing` of c, one row a listing. A business is matched on its category's whole path, so a parent category covers
    everything under it. Returns how many listings there are: all of them, however large the place."""
    for n, p in enumerate(spec['places']):
        south, west, north, east = p['box']
        c.execute(f"""{'create table found as' if n == 0 else 'insert into found'}
            select {n} as place, id, name, category, kinds, website, email, phone, address, city, region, coalesce(country, $country) as country,
              confidence, brand, coalesce(list_sort(list_filter(sources, lambda s_: s_ <> '')), []) as sources
            from (select * from {table} where (country = $country or country is null) and x between $west and $east and y between $south and $north
              and list_has_any(kinds, $categories)
              and (not list_has_any(kinds, $excluded_primary) or (
                $primary_category_precedence and list_contains($categories,
                  list_last(list_filter(kinds, lambda kind_: list_contains($categories, kind_) or list_contains($excluded_primary, kind_))))
              ))
              and not list_has_any(kinds, $rivals) and not list_has_any(also, $rivals)) near
            where $shape is null or ST_Contains(ST_GeomFromGeoJSON($shape), ST_Point(x, y))""",
                  {'west': west, 'east': east, 'south': south, 'north': north, 'categories': spec['categories'], 'rivals': spec['exclude_categories'],
                   'excluded_primary': spec.get('exclude_primary_categories', []),
                   'primary_category_precedence': spec.get('primary_category_precedence', False),
                   'country': p['country'], 'shape': json.dumps(p['shape']) if p['shape'] else None})
    # a business inside two of the places is listed once
    c.execute("""create table listing as select row_number() over () as i, * exclude (place) from found
        qualify row_number() over (partition by id order by place desc) = 1""")
    c.execute('drop table found')
    return c.execute('select count(*) from listing').fetchone()[0]


def list_key(release, spec):
    """The name a list is kept under: a new version of how lists are made makes every list again."""
    return hashlib.sha256(json.dumps([VERSION, CONFIDENCE, release, spec], sort_keys=True).encode()).hexdigest()[:24]


class Base:
    """The lists on disk and the release they are read from."""

    def __init__(self, folder=None, pages=None):
        self.folder = Path(folder or home())
        self.lists = self.folder / 'lists'
        self.building = self.folder / 'building'
        self.pages = pages  # the page cache: pages(host) gives the raw HTML of each page of the company's own site read, else []
        self.read_sites, self.reading_sites = {}, threading.Lock()

    def release(self):
        try:
            data = json.loads((self.folder / 'categories.json').read_text())
        except (OSError, ValueError):
            raise Unusable('categories_not_read') from None
        return data

    def clear(self):
        """Remove what a list that was being made when the service stopped left behind: its working files can be gigabytes."""
        shutil.rmtree(self.building, ignore_errors=True)
        for path in self.lists.glob('*.part'):
            path.unlink(missing_ok=True)

    def room(self):
        if shutil.disk_usage(self.folder).free < BUILD_FREE_BYTES:
            raise Unusable('not_enough_disk')

    def build(self, raw, first=0):
        data = self.release()
        spec = clean_spec(raw, tree_names(data['tree']))
        key = list_key(data['release'], spec)
        if not (self.lists / f'{key}.gz').exists():
            self.room()
            began = time.monotonic()
            self.lists.mkdir(parents=True, exist_ok=True)
            self.building.mkdir(exist_ok=True)
            name = f'{key}.{os.getpid()}.{time.monotonic_ns()}'
            part, work = self.lists / f'{name}.part', self.building / name
            c = connect()
            try:
                # What does not fit the memory limit goes to disk, and only as much as leaves the disk its floor.
                spare = max(shutil.disk_usage(self.folder).free - BUILD_FREE_BYTES, 0) // 1_000_000
                c.execute(f"set temp_directory='{work}.tmp'; set max_temp_directory_size='{spare}MB'; set preserve_insertion_order=false")
                listings = read_places(c, f"read_parquet('{self.folder}/places-{data['release']}/*.parquet')", spec)
                self.room()
                arrange(c, spec, self.room)
                total, with_website, with_email = c.execute('select count(*), count_if(own_site), count(listed_email) from final').fetchone()
                head = {'id': key, 'release': data['release'], 'total': total, 'listings': listings, 'kept': total, 'with_website': with_website,
                        'with_email': with_email, 'seconds': round(time.monotonic() - began, 1)}
                # The line that says what the list is, then one line a company, best first, as DuckDB writes them. Python compresses
                # them: DuckDB's own gzip took 27 s for a list of 1.3 million companies, this about 9 s.
                c.execute('set preserve_insertion_order=true')
                c.execute(f"copy (select {', '.join(SHOWN)} from final order by pos) to '{work}.rows' (format json)")
                c.execute('drop table final')
                self.room()
                with gzip.open(part, 'wb', compresslevel=3) as f, open(f'{work}.rows', 'rb') as rows:
                    f.write((json.dumps(head) + '\n').encode())
                    while chunk := rows.read(1 << 20):
                        f.write(chunk)
                        self.room()
                part.replace(self.lists / f'{key}.gz')
            finally:
                c.close()
                part.unlink(missing_ok=True)
                for path in self.building.glob(f'{name}.*'):
                    shutil.rmtree(path) if path.is_dir() else path.unlink()
            self.trim(key)
        return self.page(key, 0, first)

    def page(self, key, offset, limit):
        if not isinstance(key, str) or not ID.fullmatch(key) or offset < 0 or not 0 <= limit <= MAX_PAGE:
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
    base.clear()
    reading = asyncio.Semaphore(1)  # one read of the copy at a time: it may use 1.5 GB and the service has 2.5 GB

    def refused(error):
        code = str(error)
        return web.json_response({'error': code}, status=503 if code in ('categories_not_read', 'not_enough_disk') else 404 if code == 'list_not_kept' else 400)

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
        return {'release': data['release'], 'tree': data['tree'], 'source': NOTICE_TEXT, 'primary_category_exclusions': True, 'primary_category_precedence': True}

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
