import asyncio
import gzip
import json
import os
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
