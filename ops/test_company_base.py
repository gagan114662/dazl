import asyncio
import gzip
import json
import os
import re
import shutil
import tempfile
import tracemalloc
import unittest
from unittest import mock
from pathlib import Path

import company_base as base

TREE = 'food_and_drink(restaurant(pizza_restaurant)),services_and_business(caterer,property_management),travel_and_transportation(hotel)'
SQUARE = {'type': 'Polygon', 'coordinates': [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]]}
RELEASE = '2026-12-16.0'


def question(**more):
    return {'categories': ['hotel'], 'exclude_categories': [], 'exclude_hosts': [], 'exclude_names': [], 'independent_only': False,
            'places': [{'box': [0, 0, 10, 10], 'country': 'GB', 'shape': None}], **more}


def spatial():
    try:
        base.connect().close()
        return True
    except Exception:
        return False


HAS_DUCKDB = spatial()
COLUMNS = ('id', 'name', 'category', 'kinds', 'also', 'website', 'email', 'phone', 'address', 'city', 'region', 'country', 'confidence', 'brand',
           'sources', 'status', 'x', 'y')
TYPES = ('varchar', 'varchar', 'varchar', 'varchar[]', 'varchar[]', 'varchar', 'varchar', 'varchar', 'varchar', 'varchar', 'varchar', 'varchar',
         'double', 'varchar', 'varchar[]', 'varchar', 'double', 'double')
# Overture's own shape, so a copy here is made by the same slim() a refresh uses
OVERTURE = """select id, {'primary': name} as names, {'primary': category, 'hierarchy': kinds, 'alternates': also} as taxonomy,
  case when website is null then [] else [website] end as websites, case when email is null then [] else [email] end as emails,
  case when phone is null then [] else [phone] end as phones, [{'freeform': address, 'locality': city, 'region': region, 'country': country}] as addresses,
  confidence, {'names': {'primary': brand}} as brand, list_transform(sources, lambda s: {'dataset': s}) as sources, status as operating_status,
  {'xmin': x, 'ymin': y} as bbox from src"""


def place(id, name, website=None, **more):
    """One business as the open data lists it."""
    return {'id': id, 'name': name, 'category': 'hotel', 'kinds': ['travel_and_transportation', 'hotel'], 'also': [], 'website': website, 'email': None,
            'phone': None, 'address': None, 'city': None, 'region': None, 'country': 'GB', 'confidence': 0.8, 'brand': None, 'sources': ['meta'],
            'status': None, 'x': 5.0, 'y': 5.0, **more}


def release_copy(folder, rows=None, generated=None):
    """A copy of a release in folder, written by slim(): rows are place() dicts, or generated is a select of src's columns."""
    (Path(folder) / 'categories.json').write_text(json.dumps({'release': RELEASE, 'tree': TREE}))
    copy = Path(folder) / f'places-{RELEASE}'
    copy.mkdir()
    c = base.connect()
    try:
        if generated:
            c.execute(f'create table src as {generated}')
        else:
            c.execute(f"create table src as select {', '.join(f'unnest(${n + 1})::{t} as {k}' for n, (k, t) in enumerate(zip(COLUMNS, TYPES)))}",
                      [[r[k] for r in rows] for k in COLUMNS])
        c.execute(f'create view places as {OVERTURE}')
        base.slim(c, 'places', copy / '0.parquet')
    finally:
        c.close()


def row(id, name, website=None, **more):
    """One company as a kept list holds it."""
    site, host = base.site_of(website)
    return {'id': id, 'name': name, 'category': 'hotel', 'website': site, 'own_site': bool(host), 'listed_email': None, 'listed_phone': None,
            'address': None, 'city': None, 'region': None, 'country': 'GB', 'locations': 1, 'confidence': 0.8, 'sources': ['meta'], **more}


def kept_list(folder, rows, **asked):
    """The list question(**asked) gets, as the service keeps it once made: rows are row() dicts, best first. For the tests of what
    reads a kept list, which then need no DuckDB."""
    (Path(folder) / 'categories.json').write_text(json.dumps({'release': RELEASE, 'tree': TREE}))
    key = base.list_key(RELEASE, base.clean_spec(question(**asked), base.tree_names(TREE)))
    head = {'id': key, 'release': RELEASE, 'total': len(rows), 'listings': len(rows), 'kept': len(rows),
            'with_website': sum(r['own_site'] for r in rows), 'with_email': sum(bool(r['listed_email']) for r in rows), 'seconds': 0.0}
    (Path(folder) / 'lists').mkdir(exist_ok=True)
    with gzip.open(Path(folder) / 'lists' / f'{key}.gz', 'wt', encoding='utf-8') as f:
        f.write(json.dumps(head) + '\n')
        f.writelines(json.dumps(r, ensure_ascii=False) + '\n' for r in rows)
    return key


def built(rows, **asked):
    with tempfile.TemporaryDirectory() as folder:
        release_copy(folder, rows)
        made = base.Base(folder).build(question(**asked), base.MAX_PAGE)
        return made, {r['id']: r for r in made['rows']}


class Categories(unittest.TestCase):
    def test_the_rarest_names_go_first_and_their_parent_stays(self):
        rows = [(['a_top', 'big_kind'], 900), (['a_top', 'big_kind', 'rare_kind'], 2), (['a_top', 'mid_kind'], 50), (['b_top', 'mid_kind'], 3), (None, 9), (['bad name'], 9)]
        self.assertEqual(base.category_tree(rows), 'a_top(big_kind(rare_kind),mid_kind)')
        self.assertEqual(base.category_tree(rows, 30), 'a_top(big_kind,mid_kind)')
        self.assertEqual(base.tree_names('a_top(big_kind,mid_kind)'), {'a_top', 'big_kind', 'mid_kind'})


class Questions(unittest.TestCase):
    def test_primary_category_exclusions_are_validated_separately(self):
        known = base.tree_names(TREE)
        default = base.clean_spec(question(), known)
        filtered = base.clean_spec(question(exclude_categories=['property_management'], exclude_primary_categories=['caterer', 'hotel', 'made_up']), known)
        self.assertNotIn('exclude_primary_categories', default)
        self.assertEqual(filtered['exclude_categories'], ['property_management'])
        self.assertEqual(filtered['exclude_primary_categories'], ['caterer'])
        with self.assertRaisesRegex(base.Unusable, 'invalid_exclude_primary_categories'):
            base.clean_spec(question(exclude_primary_categories='caterer'), known)

    def test_a_question_is_checked_and_unknown_kinds_are_refused(self):
        known = base.tree_names(TREE)
        self.assertEqual(base.clean_spec(question(categories=['hotel', 'made_up']), known)['categories'], ['hotel'])
        for bad in (None, question(categories=['made_up']), question(places=[]), question(places=[{'box': [10, 0, 0, 10], 'country': 'GB'}]),
                    question(places=[{'box': [0, 0, 10, 10], 'country': "GB' or 1=1"}]), question(places=[{'box': [0, 0, 10, 10], 'country': 'GB', 'shape': {'type': 'Point'}}])):
            with self.assertRaises(base.Unusable):
                base.clean_spec(bad, known)

    def test_a_listed_address_is_a_real_one_or_nothing(self):
        self.assertEqual(base.site_of('www.a.example/x'), ('https://www.a.example/x', 'a.example'))
        for bad in ('javascript:alert(1)', 'ftp://a.example', 'https://u:p@a.example', 'none', None):
            self.assertEqual(base.site_of(bad), (None, None))
        self.assertIsNone(base.listed_email('see website'))


class CategoryMembership(unittest.TestCase):
    def test_the_deepest_selected_primary_category_decides_across_real_paths(self):
        try:
            import duckdb
        except ImportError:
            self.skipTest('needs duckdb')
        rows = [
            place('1', 'Rejected alternate path', kinds=['other_parent', 'rejected']),
            place('2', 'Explicitly retained child', kinds=['other_parent', 'rejected', 'kept_child']),
            place('3', 'Retained sibling', kinds=['other_parent', 'sibling'], also=['rejected']),
            place('4', 'Rejected common path', kinds=['common_parent', 'rejected']),
            place('5', 'Rival alternate', kinds=['other_parent', 'sibling'], also=['rival']),
        ]
        with duckdb.connect() as c:
            # Rectangular scope has no geography calls. A non-null shape would fail this fixture.
            c.execute("create macro ST_GeomFromGeoJSON(s) as s; create macro ST_Point(x, y) as [x,y]; create macro ST_Contains(s,p) as error('unexpected shape')")
            columns = ', '.join(f'unnest(${n + 1})::{t} as {k}' for n, (k, t) in enumerate(zip(COLUMNS, TYPES)))
            c.execute(f'create table places as select {columns}', [[r[k] for r in rows] for k in COLUMNS])
            spec = base.clean_spec(question(categories=['other_parent', 'common_parent', 'kept_child'],
                exclude_primary_categories=['rejected'], exclude_categories=['rival'], primary_category_precedence=True),
                {'other_parent', 'common_parent', 'kept_child', 'rejected', 'rival'})
            self.assertTrue(spec['primary_category_precedence'])
            self.assertEqual(base.read_places(c, 'places', spec), 2)
            self.assertEqual(c.execute('select id from listing order by id').fetchall(), [('2',), ('3',)])
            c.execute('drop table listing')
            del spec['primary_category_precedence']
            self.assertEqual(base.read_places(c, 'places', spec), 1)
            self.assertEqual(c.execute('select id from listing').fetchall(), [('3',)])

    def test_a_selected_parent_matches_a_pruned_primary_category_but_not_an_alternate(self):
        try:
            import duckdb
        except ImportError:
            self.skipTest('needs duckdb')
        path = ['travel_and_transportation', 'hotel', 'rare_inn']
        row = place('1', 'A Small Inn', category='rare_inn', kinds=path, also=['property_management'])
        with duckdb.connect() as c:
            columns = ', '.join(f'${n + 1}::{t} as {k}' for n, (k, t) in enumerate(zip(COLUMNS, TYPES)))
            c.execute(f'create table listing as select 1 as i, {columns}', [row[k] for k in COLUMNS])
            base.arrange(c, question(categories=['hotel', 'property_management']), lambda: None)
            self.assertEqual(c.execute('select category, matched_categories from final').fetchall(), [('rare_inn', ['hotel'])])


@unittest.skipUnless(HAS_DUCKDB, 'needs duckdb with its spatial extension installed')
class Lists(unittest.TestCase):
    def test_one_company_is_one_row_and_a_shared_site_joins_nobody(self):
        rows = [place('1', 'Harbour Hotel', 'https://harbourhotel.example/', address='1 Quay', city='Whitby'),
                place('2', 'The Harbour Hotel & Spa', 'http://www.harbourhotel.example/rooms', email='stay@harbourhotel.example', address='2 Quay', city='Whitby'),
                place('3', 'Moor View', None, address='5 Hill Rd', city='Leeds', phone='+44 113 496 0000'),
                place('4', 'Moor View', None, address='5 hill rd', city='leeds', sources=['Foursquare']),
                place('5', 'Alpha Inn', 'https://social.example/alpha'), place('6', 'Beta Lodge', 'https://social.example/beta'), place('7', 'Gamma House', 'https://social.example/gamma'),
                place('8', 'Branch Agency', 'https://north.agency.co.uk/'), place('9', 'Branch Agency', 'https://south.agency.co.uk/'), place('a', 'Other Agency', 'https://west.other.co.uk/'),
                place('b', 'Builder Alpha', 'https://builder-alpha.wixsite.com/rooms'), place('c', 'Builder Beta', 'https://builder-beta.wixsite.com/rooms')]
        made, got = built(rows)
        self.assertEqual(set(got), {'2', '3', '5', '6', '7', '9', 'a', 'b', 'c'})
        self.assertEqual((made['total'], made['listings']), (9, 12))
        self.assertEqual((got['2']['locations'], got['2']['listed_email']), (2, 'stay@harbourhotel.example'))
        self.assertEqual((got['3']['sources'], got['3']['listed_phone']), (['Foursquare', 'meta'], '+44 113 496 0000'))
        self.assertFalse(got['5']['own_site'])
        self.assertFalse(got['b']['own_site'])
        self.assertFalse(got['c']['own_site'])
        self.assertTrue(got['9']['own_site'])

    def test_listings_joined_one_to_the_next_are_one_company_however_long_the_chain(self):
        # each listing shares a street with the one before or a phone with the one after: one company, ten addresses
        rows = [place(f'{k:02}', 'Harbour Hotel', address=f'{k // 2} Quay', city='Whitby', phone=f'+44 113 496 {(k + 1) // 2:04}') for k in range(20)]
        made, got = built(rows)
        self.assertEqual((made['total'], made['listings'], [r['locations'] for r in got.values()]), (1, 20, [10]))

    def test_the_seller_known_companies_and_chains_are_left_out_and_the_reachable_come_first(self):
        rows = [place('1', 'Seller Hotel', 'https://www.seller.example/'), place('2', 'Known Hotel'), place('3', 'No Site Hotel', confidence=0.99),
                place('4', 'Quiet Hotel', 'https://quiethotel.example'), place('5', 'Best Hotel', 'https://besthotel.example', email='a@besthotel.example'),
                place('6', 'Brand Hotel', brand='Big Brand'), place('7', 'Seller Branch', 'https://branch.seller.example/'),
                place('8', 'Seller Apex', 'https://other.example/')] + [place(f'c{i}', 'Chain Hotel', address=f'{i} High St', city='York') for i in range(5)]
        asked = {'exclude_hosts': ['seller.example', 'shop.other.example'], 'exclude_names': ['known hotel'], 'independent_only': True}
        self.assertEqual([r['id'] for r in built(rows, **asked)[0]['rows']], ['5', '4', '3'])
        self.assertIn('6', built(rows, **{**asked, 'independent_only': False})[1])

    def test_the_plain_listings_are_matched_by_duckdb_exactly_as_python_matches_them(self):
        import random
        pick = random.Random(1910).choice
        listings = [(i, *awkward(pick)) for i in range(6000)]
        c = base.connect()
        try:
            c.execute(f"create table listing as select {', '.join(f'unnest(${n + 1}) as {k}' for n, k in enumerate(('i', 'name', 'website', 'email', 'phone', 'address', 'city')))}",
                      [list(column) for column in zip(*listings)])
            plain, unfolded = c.execute(f"""{base.MACROS} select count(*), count(*) filter (where not (is_ascii(name) and is_ascii(address) and is_ascii(city)))
                from listing where plain(website, email, phone)""").fetchone()
            base.match(c, lambda: None)
            got = {r[0]: r[1:] for r in c.execute('select * from matched').fetchall()}
            shared = {r[0] for r in c.execute('select owner from shared').fetchall()}
        finally:
            c.close()
        self.assertGreater(plain, 1000, 'enough of them are plain for DuckDB to match')
        self.assertLess(plain, 5000, 'and enough are not')
        self.assertGreater(unfolded, 500, 'many plain ones have a name, street or town that only Python folds')
        self.assertGreater(sum(1 for r in got.values() if r[2]), 1500, 'many have a website')
        expected = {i: base.listing(*fields) for i, *fields in listings}
        self.assertEqual(got, expected)
        names = {}
        for name, _, host, owner, _, fname, *_ in expected.values():
            if host:
                names.setdefault(owner, {}).setdefault(fname, name)
        self.assertEqual(shared, {owner for owner, by in names.items() if len(by) > 1 and sum(base.names_site(n, owner) for n in by.values()) < 0.3 * len(by)})
        self.assertGreater(len(shared), 0)

    def test_a_question_over_the_old_cap_keeps_every_company_and_python_holds_only_a_batch(self):
        # 120,001 businesses in one place, none the same company: more than the 100,000 listings a list used to stop at
        listed = 120_001
        with tempfile.TemporaryDirectory() as folder:
            release_copy(folder, generated=f"""select 'b' || lpad(i::varchar, 7, '0') as id, 'Hotel ' || i as name, 'hotel' as category,
                ['travel_and_transportation', 'hotel'] as kinds, []::varchar[] as also, case when i % 2 = 0 then 'https://hotel' || i || '.example' end as website,
                case when i % 3 = 0 then 'stay@hotel' || i || '.example' end as email, null::varchar as phone, i || ' High Street' as address, 'Town' as city,
                null::varchar as region, 'GB' as country, 0.8::double as confidence, null::varchar as brand, ['meta'] as sources, null::varchar as status,
                (i % 1000) / 100.0 as x, (i // 1000) / 20.0 as y from range({listed}) t(i)""")
            store = base.Base(folder)
            tracemalloc.start()
            try:
                made = store.build(question(), 1)
                peak = tracemalloc.get_traced_memory()[1]
            finally:
                tracemalloc.stop()
            self.assertEqual((made['total'], made['kept'], made['listings'], made.get('more', False)), (listed, listed, listed, False))
            self.assertEqual((made['with_website'], made['with_email']), (60_001, 40_001))
            self.assertLess(peak, 64_000_000, 'the list is built in DuckDB; Python holds one batch of it at a time')
            with gzip.open(store.lists / f"{made['id']}.gz", 'rt', encoding='utf-8') as f:
                f.readline()
                ids = [json.loads(line)['id'] for line in f]
            self.assertEqual((len(ids), len(set(ids))), (listed, listed))
            last = store.page(made['id'], listed - 1, 5)
            self.assertEqual([r['id'] for r in last['rows']], ids[-1:])
            # a website of its own with a listed email first, then a website alone, then a listed email alone
            self.assertEqual([made['rows'][0]['id'], ids[0], ids[60_000], ids[60_001]], ['b0000000', 'b0000000', 'b0119998', 'b0000003'])
            self.assertEqual(list((Path(folder) / 'building').iterdir()), [], 'the working copy of a build is removed')

    def test_a_list_stopped_part_way_leaves_nothing_behind(self):
        with tempfile.TemporaryDirectory() as folder:
            release_copy(folder, [place(f'{i:04}', f'Hotel {i}') for i in range(50)])
            store = base.Base(folder)
            def room():  # the disk fills once the list's lines are written, before they are compressed
                if any(store.building.glob('*.rows')):
                    raise base.Unusable('not_enough_disk')
            with mock.patch.object(store, 'room', room), self.assertRaisesRegex(base.Unusable, 'not_enough_disk'):
                store.build(question())
            self.assertEqual([p.name for p in store.lists.iterdir()], [], 'no list and no part of one')
            self.assertEqual([p.name for p in store.building.iterdir()], [], 'and no working files')

    def test_the_disk_floor_holds_while_the_list_is_compressed(self):
        with tempfile.TemporaryDirectory() as folder:
            release_copy(folder, [place(f'{i:04}', f'Hotel {i}') for i in range(50)])
            store = base.Base(folder)
            def room():  # the disk reaches its floor while the compressed list is being written
                if any(store.lists.glob('*.part')):
                    raise base.Unusable('not_enough_disk')
            with mock.patch.object(store, 'room', room), self.assertRaisesRegex(base.Unusable, 'not_enough_disk'):
                store.build(question())
            self.assertEqual([p.name for p in [*store.lists.iterdir(), *store.building.iterdir()]], [], 'no list, no part of one, no working files')


def awkward(pick):
    """One listing's texts as directories write them, with the spaces, schemes, ports, symbols and odd letters that trip parsers.
    About one text in twenty is not ASCII."""
    def rare(common, odd):
        return pick(odd) if pick(range(20)) == 0 else pick(common)
    words = ['The', 'harbour', 'HOTEL', 'Inn', 'a&b', 'St.', '12', 'x', 'Moor-View', 'o\'neil', 'b_c', 'www', '-', '&', 'Spa!']
    spaces = [' ', ' ', ' ', '\t', '\x1f', '\x0b', '  ', '', '\r\n']
    odd_spaces = ['\xa0', '\u3000', '\u2028', '\x85', '\u200a']
    def text(most=5):
        return ''.join(rare(spaces, odd_spaces) + rare(words, ['Café', 'ＡＢＣ', 'İnn', 'Ŀodge', '日本', 'ﬁne', '한국', 'e\u0301']) for _ in range(pick(range(most + 1)))) \
            + rare(spaces, odd_spaces)
    labels = ['www', 'harbour', 'hotel', 'harbourhotel', 'th', 'co', 'uk', 'com', 'example', 'wixsite', 'a-b', 'x_y', 'WWW', 'Shop', '', 'moor', 'mv']
    def site():
        host = '.'.join(rare(labels, ['café', 'ｗｗｗ']) for _ in range(pick(range(1, 5))))
        url = pick(['', '', 'https://', 'http://', 'HTTP://', 'ftp://', '//', 'https:/', ' https://', 'mailto:', 'https://www.']) + host
        url += pick(['', '', ':8080', ':', ':x', '.', '..']) + rare(['', '/', '/rooms', '/a://b', '?q=1', '#top', '/p?u=http://x.example', ' /x', '/[x]', '/a@b'], ['/ü'])
        return pick([None, url, url, url, url.upper(), 'see website', 'u:p@' + url, url + '@x', url.strip()])
    def email():
        return rare([None, None, 'stay@harbourhotel.example', ' Stay.Desk+1@hotel.co.uk ', "o'neil@x-y.example", 'a@b', 'a@b.', 'a b@x.example',
                     '@x.example', 'x@@y.example', '\tdesk@hotel.example\x1f', 'a' * 250 + '@x.example', 'ok_1@sub.domain.example'], ['café@x.example'])
    def phone():
        return rare([None, None, '', '+44 113 496 0000', '(555) 123-4567 ext. 12', '123', '+1-800-HOTEL'], ['١٢٣٤٥٦٧٨', '０１２３４５６７'])
    return text() or 'x', site(), email(), phone(), rare([None, '', '1 Quay', '5 Hill Rd', text(3)], ['Straße 1']), rare([None, 'Leeds', 'leeds', text(2)], ['Zürich'])


@unittest.skipUnless(HAS_DUCKDB, 'needs duckdb with its spatial extension installed')
class Service(unittest.IsolatedAsyncioTestCase):
    async def test_a_list_is_built_once_paged_from_disk_and_reached_through_the_search_service(self):
        from aiohttp.test_utils import TestClient, TestServer
        import transport_launcher
        with tempfile.TemporaryDirectory() as folder:
            release_copy(folder, [place(f'{i:04}', f'Hotel {i}', confidence=0.9 - i / 10_000) for i in range(1000)])
            store = base.Base(folder)
            async with TestServer(base.app(store)) as inner:
                async with TestClient(TestServer(transport_launcher.search_app(companies=str(inner.make_url('')).rstrip('/')))) as client:
                    self.assertEqual((await (await client.get('/companies/categories')).json())['tree'], TREE)
                    made = await (await client.post('/companies', json={**question(), 'first': 2})).json()
                    self.assertEqual((made['total'], made['listings'], len(made['rows'])), (1000, 1000, 2))
                    kept = (store.lists / f"{made['id']}.gz").stat().st_ino
                    self.assertEqual((await (await client.post('/companies', json=question())).json())['id'], made['id'])
                    self.assertEqual((store.lists / f"{made['id']}.gz").stat().st_ino, kept, 'the same question reads the kept list')
                    page = await (await client.get(f"/companies/{made['id']}?offset=990&limit=50")).json()
                    self.assertEqual([r['name'] for r in page['rows']], [f'Hotel {i}' for i in range(990, 1000)])
                    self.assertEqual((await client.get(f"/companies/{made['id']}?limit=5000")).status, 400)
                    self.assertEqual((await client.get('/companies/' + '0' * 24)).status, 404)
                    self.assertEqual((await client.post('/companies', data='x')).status, 400)


class Store(unittest.IsolatedAsyncioTestCase):
    async def test_the_category_response_advertises_primary_path_exclusions(self):
        from aiohttp.test_utils import TestClient, TestServer
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / 'categories.json').write_text(json.dumps({'release': RELEASE, 'tree': TREE}))
            async with TestClient(TestServer(base.app(base.Base(folder)))) as client:
                response = await client.get('/companies/categories')
                self.assertEqual(response.status, 200)
                self.assertIs((await response.json())['primary_category_exclusions'], True)
                self.assertIs((await response.json())['primary_category_precedence'], True)

    async def test_a_lists_rows_carry_the_contacts_their_own_cached_pages_publish_and_nothing_else(self):
        # #2550: a search's list rows and its download carry the contacts the company's own pages print, from the page cache the
        # search's page reading fills (raw HTML per page, keyed by company and address); never an address on another firm's domain.
        from aiohttp.test_utils import TestClient, TestServer
        import company_pages
        import transport_launcher
        from test_contact_crawler import HOTEL, IMPRESSUM, STRIP
        read_at = 1798041600  # 2026-12-23 00:00 UTC
        companies = [row('0001', 'Beispiel Metall', 'https://www.beispiel-metall.example/'), row('0002', 'Hotel', 'hotel.example'),
                     row('0003', 'Erosion Control', 'https://www.erosion.example/'), row('0004', 'Not Read', 'https://not-read.example/'),
                     # Two companies listed only by their pages on one directory: what the directory's own pages print is not theirs.
                     row('0005', 'Lakeside Clinic', 'https://www.local-listings.example/listing/lakeside'),
                     row('0006', 'Harbour Dental', 'https://www.local-listings.example/listing/harbour')]
        with tempfile.TemporaryDirectory() as folder:
            cache = company_pages.Cache(Path(folder) / 'pages.sqlite')  # as company_pages.read_site filled it
            cache.put('beispiel-metall.example', {'status': 'read', 'url': 'https://www.beispiel-metall.example/', 'pages': [
                {'url': 'https://www.beispiel-metall.example/', 'html': '<html><body><a href="/impressum/">Impressum</a></body></html>'},
                {'url': 'https://www.beispiel-metall.example/impressum/', 'html': IMPRESSUM}]}, read_at)
            cache.put('hotel.example', {'status': 'read', 'url': 'https://hotel.example/', 'pages': [
                {'url': 'https://hotel.example/contact', 'html': HOTEL}]}, read_at - 86400)
            cache.put('erosion.example', {'status': 'read', 'url': 'https://www.erosion.example/', 'pages': [
                {'url': 'https://www.erosion.example/', 'html': STRIP}]}, read_at)
            cache.put('not-read.example', {'status': 'robots_disallow', 'url': 'https://not-read.example/', 'pages': []}, read_at)
            cache.put('local-listings.example', {'status': 'read', 'url': 'https://www.local-listings.example/', 'pages': [
                {'url': 'https://www.local-listings.example/', 'html': '<p>Advertise with us: <a href="mailto:ads@local-listings.example">ads@local-listings.example</a></p>'}]}, read_at)
            kept_list(folder, companies)
            async with TestServer(base.app(base.Base(folder, pages=cache))) as inner:
                async with TestClient(TestServer(transport_launcher.search_app(companies=str(inner.make_url('')).rstrip('/')))) as client:
                    made = await (await client.post('/companies', json=question())).json()
                    page = await (await client.get(f"/companies/{made['id']}?offset=0&limit=50")).json()
                    # The download reads the whole list in one answer (GET /companies/{id}/rows): its rows carry the same contacts.
                    whole = await client.get(f"/companies/{made['id']}/rows")
                    self.assertEqual((whole.status, whole.headers['Content-Encoding']), (200, 'gzip'))
                    head, *rows = [json.loads(line) for line in (await whole.text()).splitlines()]
        self.assertEqual((head['id'], len(rows)), (made['id'], 6))
        self.assertEqual(rows, page['rows'])
        site = {r['name']: r['site'] for r in page['rows']}
        self.assertEqual(site['Beispiel Metall'], {
            'emails': [{'address': 'info@beispiel-metall.example', 'page': 'https://www.beispiel-metall.example/impressum/'}],
            'phones': [{'number': '+49 (0) 3600 / 46 77 – 0', 'page': 'https://www.beispiel-metall.example/impressum/'}], 'read': '2026-12-23'})
        self.assertEqual(site['Hotel'], {'emails': [{'address': 'stay@hotel.example', 'page': 'https://hotel.example/contact'}],
                                         'phones': [{'number': '01803 555 225', 'page': 'https://hotel.example/contact'}], 'read': '2026-12-22'})
        self.assertEqual([e['address'] for e in site['Erosion Control']['emails']], ['office@erosion.example'])
        self.assertIsNone(site['Not Read'])
        self.assertEqual((site['Lakeside Clinic'], site['Harbour Dental']), (None, None))

    def test_a_company_listed_by_one_page_of_a_site_it_does_not_own_shows_none_of_that_sites_contacts(self):
        # Review of #2589: a site builder or directory that only one company of a list is on counts as "its own site", so whatever that
        # host's cached pages print, another company's contacts included, went on its row.
        printed = [{'url': 'https://sites.hosting.example/view/other-firm', 'read_at': 1798041600,
                    'html': '<a href="tel:+15550100200">Call</a>'}]

        class Pages:
            def pages(self, host):
                return [{**p, 'url': p['url'].replace('sites.hosting.example', host)} for p in printed]

        with tempfile.TemporaryDirectory() as folder:
            made = base.Base(folder, pages=Pages())

            def phones(name, website, email=None):
                found = made.site({'name': name, 'website': website, 'own_site': True, 'listed_email': email})
                return found and [p['number'] for p in found['phones']]

            self.assertIsNone(phones('Lakeside Clinic', 'https://sites.hosting.example/view/lakeside'))
            self.assertIsNone(phones('Lakeside Clinic', 'https://www.local-listings.example/?listing=812'))
            for website, email in (('https://clinic.example', None), ('https://clinic.example/', None),
                                   ('https://clinic.example/en-gb/index.html', None), ('https://clinic.example/?utm_source=listing', None),
                                   ('https://lakeside.example/locations/north', None),
                                   ('https://lcg.example/locations/north', 'north@lcg.example')):
                self.assertEqual(phones('Lakeside Clinic', website, email), ['+15550100200'], website)

    def test_the_service_as_its_install_steps_put_it_reads_contacts_from_the_page_cache_the_page_reader_fills(self):
        # Review of #2589: the service was started with no page cache, so no company ever showed a contact. Then its install steps
        # (docs/COMPANY-BASE.md) put company_base.py alone in the service's folder, and the service, which opens the cache through
        # company_pages.py and reads its pages through contact_crawler.py, stopped at start: every search would lose its list.
        import shutil
        import subprocess
        import sys
        import company_pages
        ops = Path(__file__).resolve().parent
        steps = (ops.parent / 'docs' / 'COMPANY-BASE.md').read_text(encoding='utf-8')
        with tempfile.TemporaryDirectory() as home:
            service = Path(home) / '.local/share/dazl-company-base'
            service.mkdir(parents=True)
            for name in re.findall(r'^install -m 644 ops/(\w+\.py) ~/\.local/share/dazl-company-base/\1$', steps, re.M):
                shutil.copy(ops / name, service / name)
            path = str(Path(home) / 'pages.sqlite')
            company_pages.Cache(path).put('clinic.example', {'status': 'read', 'url': 'https://clinic.example/', 'pages': [
                {'url': 'https://clinic.example/', 'html': '<a href="mailto:desk@clinic.example">Write</a>'}]}, 1798041600)
            # As the unit starts it: the service's folder first on the path, and nothing of this checkout.
            started = subprocess.run([sys.executable, '-I', '-c', 'import json, sys; sys.path.insert(0, sys.argv[1]); import company_base; '
                                      'print(json.dumps(company_base.serving().site({"name": "Clinic", "website": "https://clinic.example/", "own_site": True})))',
                                      str(service)], env={'HOME': home, 'DAZL_COMPANY_PAGES': path, 'DAZL_COMPANY_BASE_DIR': home},
                                     capture_output=True, text=True, timeout=60)
        self.assertEqual(started.returncode, 0, started.stderr)
        self.assertEqual([e['address'] for e in json.loads(started.stdout)['emails']], ['desk@clinic.example'])

    async def test_a_whole_list_is_one_read_of_its_kept_file_passed_on_as_it_arrives(self):
        # #2550: a page re-reads the list from its start, so a whole list read in pages costs time that grows with its square.
        from aiohttp.test_utils import TestClient, TestServer
        import transport_launcher

        with tempfile.TemporaryDirectory() as folder:
            kept_list(folder, [row(f'{i:05}', f'Hôtel {i}', listed_email=f'desk{i}@hotel{i}.example' if i % 3 else None) for i in range(3000)])
            async with TestServer(base.app(base.Base(folder))) as inner:
                # auto_decompress off: the bytes as the search service sends them, so they can be held against the file on disk.
                async with TestClient(TestServer(transport_launcher.search_app(companies=str(inner.make_url('')).rstrip('/'))), auto_decompress=False) as client:
                    made = await (await client.post('/companies', json=question())).json()
                    whole = await client.get(f"/companies/{made['id']}/rows")
                    self.assertEqual(whole.status, 200)
                    self.assertEqual((whole.headers['Content-Type'], whole.headers['Content-Encoding']), ('application/x-ndjson', 'gzip'))
                    sent = await whole.read()
                    kept = (Path(folder) / 'lists' / f"{made['id']}.gz").read_bytes()
                    self.assertEqual(sent, kept)
                    self.assertEqual(int(whole.headers['Content-Length']), len(kept))
                    head, *rows = [json.loads(line) for line in gzip.decompress(sent).decode().splitlines()]
                    self.assertEqual((head['id'], head['kept'], head['with_email']), (made['id'], 3000, 2000))
                    paged = []
                    for offset in range(0, 3000, base.MAX_PAGE):
                        paged += (await (await client.get(f"/companies/{made['id']}?offset={offset}&limit={base.MAX_PAGE}")).json())['rows']
                    self.assertEqual(rows, paged)
                    gone = await client.get(f"/companies/{'0' * 24}/rows")
                    self.assertEqual((gone.status, json.loads(await gone.read())), (404, {'error': 'list_not_kept'}))
            async with TestClient(TestServer(base.app(base.Base(folder)))) as direct:
                self.assertEqual((await direct.get('/companies/not-a-list/rows')).status, 400)

    async def test_the_search_service_passes_a_whole_list_on_while_it_comes_and_breaks_with_it(self):
        from aiohttp import ClientPayloadError, web
        from aiohttp.test_utils import TestClient, TestServer
        import transport_launcher
        body = gzip.compress(b''.join(json.dumps({'id': f'{i:05}', 'name': f'Hotel {i}'}).encode() + b'\n' for i in range(2000)))
        more, cut = asyncio.Event(), {'at': None}

        async def rows(request):
            out = web.StreamResponse(headers={'Content-Type': 'application/x-ndjson', 'Content-Encoding': 'gzip'})
            out.content_length = len(body)
            await out.prepare(request)
            await out.write(body[:100])
            await more.wait()
            if cut['at']:
                await out.write(body[100:cut['at']])
                request.transport.close()
                return out
            await out.write(body[100:])
            return out
        inner_app = web.Application()
        inner_app.router.add_get('/companies/{id}/rows', rows)
        async with TestServer(inner_app) as inner:
            async with TestClient(TestServer(transport_launcher.search_app(companies=str(inner.make_url('')).rstrip('/'))), auto_decompress=False) as client:
                answer = await client.get(f"/companies/{'a' * 24}/rows")
                # The first bytes are here while the company base still holds the rest: nothing waits for the whole list.
                first = await asyncio.wait_for(answer.content.read(100), 5)
                more.set()
                self.assertEqual(first + await answer.read(), body)
                more.clear()
                cut['at'] = 500
                broken = await client.get(f"/companies/{'a' * 24}/rows")
                more.set()
                with self.assertRaises(ClientPayloadError):
                    await broken.read()

    async def test_without_the_service_the_search_service_says_so(self):
        from aiohttp.test_utils import TestClient, TestServer
        import transport_launcher
        async with TestClient(TestServer(transport_launcher.search_app(companies='http://127.0.0.1:9'))) as client:
            self.assertEqual((await client.get('/companies/categories')).status, 503)

    async def test_a_list_needs_room_on_disk_and_what_a_stopped_service_left_goes_at_start(self):
        from aiohttp.test_utils import TestClient, TestServer
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / 'categories.json').write_text(json.dumps({'release': RELEASE, 'tree': TREE}))
            store = base.Base(folder)
            (store.building / 'stopped.tmp').mkdir(parents=True)
            (store.building / 'stopped.tmp' / 'spill.block').write_bytes(b'x' * 100)
            store.lists.mkdir()
            (store.lists / 'stopped.part').write_bytes(b'x')
            (store.lists / f"{'a' * 24}.gz").write_bytes(b'x')
            with mock.patch.object(base, 'BUILD_FREE_BYTES', shutil.disk_usage(folder).free + 10 ** 12):
                async with TestClient(TestServer(base.app(store))) as client:
                    self.assertFalse(store.building.exists(), 'what a stopped build left is gone when the service starts')
                    answer = await client.post('/companies', json=question())
                    self.assertEqual((answer.status, await answer.json()), (503, {'error': 'not_enough_disk'}))
            self.assertEqual([p.name for p in store.lists.iterdir()], [f"{'a' * 24}.gz"], 'finished lists stay and no list was made')

    async def test_old_lists_go_when_the_store_is_full(self):
        with tempfile.TemporaryDirectory() as folder:
            store = base.Base(folder)
            store.lists.mkdir()
            for i, name in enumerate(('a' * 24, 'b' * 24, 'c' * 24)):
                (store.lists / f'{name}.gz').write_bytes(b'x' * 100)
                os.utime(store.lists / f'{name}.gz', (i, i))
            store.trim('a' * 24, most=150)
            self.assertEqual(sorted(p.stem[0] for p in store.lists.glob('*.gz')), ['a', 'c'])


@unittest.skipUnless(HAS_DUCKDB, 'needs duckdb with its spatial extension installed')
class RealQuery(unittest.TestCase):
    def test_classifier_exclusions_only_use_primary_paths_but_rivals_use_alternates_too(self):
        parent = 'services_and_business'
        rows = [place('rejected', 'Rejected Primary', category='caterer', kinds=[parent, 'caterer']),
                place('kept', 'Retained Primary', category='property_management', kinds=[parent, 'property_management'], also=['caterer']),
                place('rival', 'Seller Rival', category='property_management', kinds=[parent, 'property_management'], also=['hotel'])]
        _, got = built(rows, categories=[parent], exclude_primary_categories=['caterer'], exclude_categories=['hotel'])
        self.assertEqual(sorted(got), ['kept'])

    def test_only_open_businesses_of_the_kind_inside_the_boundary_are_read(self):
        rows = [place('in', 'In', x=4, y=5), place('corner', 'Corner', x=9.5, y=9.5), place('outside', 'Outside', x=12, y=5), place('abroad', 'Abroad', country='FR'),
                place('no_country', 'No Country', x=4, y=4, country=None), place('closed', 'Closed', status='permanently_closed'),
                place('unsure', 'Unsure', confidence=0.2), place('other', 'Other', category='caterer', kinds=['top', 'caterer']),
                place('rival', 'Rival', also=['caterer'])]
        triangle = {'type': 'Polygon', 'coordinates': [[[0, 0], [10, 0], [0, 10], [0, 0]]]}
        for shape, ids in ((None, ['corner', 'in', 'no_country']), (SQUARE, ['corner', 'in', 'no_country']), (triangle, ['in', 'no_country'])):
            places = [{'box': [0, 0, 10, 10], 'country': 'GB', 'shape': shape}]
            made, got = built(rows, exclude_categories=['caterer'], places=places)
            self.assertEqual(sorted(got), ids)
        self.assertEqual((got['no_country']['country'], got['in']['sources']), ('GB', ['meta']))

    def test_a_business_inside_two_asked_places_is_listed_once(self):
        made, got = built([place('both', 'Both', x=5, y=5), place('west', 'West', x=1, y=5)],
                          places=[{'box': [0, 0, 10, 10], 'country': 'GB', 'shape': None}, {'box': [0, 4, 10, 10], 'country': 'GB', 'shape': None}])
        self.assertEqual((sorted(got), made['listings']), (['both', 'west'], 2))


if __name__ == '__main__':
    unittest.main()
