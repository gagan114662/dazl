import asyncio
import gzip
import json
import tempfile
import unittest
from pathlib import Path

import company_base as base

TREE = 'food_and_drink(restaurant(pizza_restaurant)),services_and_business(caterer,property_management),travel_and_transportation(hotel)'
SQUARE = {'type': 'Polygon', 'coordinates': [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]]}


def row(id, name, website=None, **more):
    site, host = base.site_of(website)
    return {'id': id, 'name': name, 'category': 'hotel', 'kinds': ['travel_and_transportation', 'hotel'], 'website': site, 'host': host, 'email': None,
            'phone': None, 'address': None, 'city': None, 'region': None, 'country': 'GB', 'confidence': 0.8, 'brand': None, 'sources': ['meta'], **more}


def question(**more):
    return {'categories': ['hotel'], 'exclude_categories': [], 'exclude_hosts': [], 'exclude_names': [], 'independent_only': False,
            'places': [{'box': [0, 0, 10, 10], 'country': 'GB', 'shape': None}], **more}


class Categories(unittest.TestCase):
    def test_the_rarest_names_go_first_and_their_parent_stays(self):
        rows = [(['a_top', 'big_kind'], 900), (['a_top', 'big_kind', 'rare_kind'], 2), (['a_top', 'mid_kind'], 50), (['b_top', 'mid_kind'], 3), (None, 9), (['bad name'], 9)]
        self.assertEqual(base.category_tree(rows), 'a_top(big_kind(rare_kind),mid_kind)')
        self.assertEqual(base.category_tree(rows, 30), 'a_top(big_kind,mid_kind)')
        self.assertEqual(base.tree_names('a_top(big_kind,mid_kind)'), {'a_top', 'big_kind', 'mid_kind'})


class Lists(unittest.TestCase):
    def test_one_company_is_one_row_and_a_shared_site_joins_nobody(self):
        rows = [row('1', 'Harbour Hotel', 'https://harbourhotel.example/', address='1 Quay', city='Whitby'),
                row('2', 'The Harbour Hotel & Spa', 'http://www.harbourhotel.example/rooms', email='stay@harbourhotel.example', address='2 Quay', city='Whitby'),
                row('3', 'Moor View', None, address='5 Hill Rd', city='Leeds', phone='+44 113 496 0000'),
                row('4', 'Moor View', None, address='5 hill rd', city='leeds', sources=['Foursquare']),
                row('5', 'Alpha Inn', 'https://social.example/alpha'), row('6', 'Beta Lodge', 'https://social.example/beta'), row('7', 'Gamma House', 'https://social.example/gamma'),
                row('8', 'Branch Agency', 'https://north.agency.co.uk/'), row('9', 'Branch Agency', 'https://south.agency.co.uk/'), row('a', 'Other Agency', 'https://west.other.co.uk/'),
                row('b', 'Builder Alpha', 'https://builder-alpha.wixsite.com/rooms'), row('c', 'Builder Beta', 'https://builder-beta.wixsite.com/rooms')]
        got = {r['id']: r for r in base.merge(rows)}
        self.assertEqual(set(got), {'2', '3', '5', '6', '7', '9', 'a', 'b', 'c'})
        self.assertEqual((got['2']['locations'], got['2']['email']), (2, 'stay@harbourhotel.example'))
        self.assertEqual(got['3']['sources'], ['Foursquare', 'meta'])
        self.assertFalse(got['5']['own_site'])
        self.assertFalse(got['b']['own_site'])
        self.assertFalse(got['c']['own_site'])

    def test_the_seller_known_companies_and_chains_are_left_out_and_the_reachable_come_first(self):
        rows = [row('1', 'Seller Hotel', 'https://www.seller.example/'), row('2', 'Known Hotel'), row('3', 'No Site Hotel', confidence=0.99),
                row('4', 'Quiet Hotel', 'https://quiethotel.example'), row('5', 'Best Hotel', 'https://besthotel.example', email='a@besthotel.example'),
                row('6', 'Brand Hotel', brand='Big Brand'), row('7', 'Seller Branch', 'https://branch.seller.example/'),
                row('8', 'Seller Apex', 'https://other.example/')] + [row(f'c{i}', 'Chain Hotel', address=f'{i} High St', city='York') for i in range(5)]
        spec = question(exclude_hosts=['seller.example', 'shop.other.example'], exclude_names=['known hotel'], independent_only=True)
        self.assertEqual([r['id'] for r in base.arrange(rows, spec)], ['5', '4', '3'])
        self.assertIn('6', [r['id'] for r in base.arrange(rows, {**spec, 'independent_only': False})])

    def test_a_whole_large_country_gets_its_most_reachable_businesses_and_says_there_are_more(self):
        class Connection:
            def execute(self, query, params):
                self.query = query
                return self

            def fetchall(self):
                return [(str(i), f'Name {i}', 'hotel', ['hotel'], None, None, None, None, None, None, 'GB', 0.8, None, []) for i in range(3)]

        connection, original = Connection(), base.MAX_SOURCE_ROWS
        try:
            base.MAX_SOURCE_ROWS = 2
            rows, more = base.read_places(connection, 'places', question())
            self.assertEqual(([r['id'] for r in rows], more), (['0', '1'], True))
            self.assertIn('order by website is null, email is null, confidence desc, id limit 3', connection.query)
            base.MAX_SOURCE_ROWS = 3
            self.assertEqual((len(base.read_places(connection, 'places', question())[0]), base.read_places(connection, 'places', question())[1]), (3, False))
        finally:
            base.MAX_SOURCE_ROWS = original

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


class Service(unittest.IsolatedAsyncioTestCase):
    async def test_a_list_is_built_once_paged_from_disk_and_reached_through_the_search_service(self):
        from aiohttp.test_utils import TestClient, TestServer
        import transport_launcher
        reads = []

        def read(release, spec):
            reads.append(release)
            return [row(f'{i:04}', f'Hotel {i}') for i in range(1000)], False
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / 'categories.json').write_text(json.dumps({'release': '2026-12-16.0', 'tree': TREE}))
            async with TestServer(base.app(base.Base(folder, read))) as inner:
                async with TestClient(TestServer(transport_launcher.search_app(companies=str(inner.make_url('')).rstrip('/')))) as client:
                    self.assertEqual((await (await client.get('/companies/categories')).json())['tree'], TREE)
                    made = await (await client.post('/companies', json={**question(), 'first': 2})).json()
                    self.assertEqual((made['total'], made['listings'], len(made['rows'])), (1000, 1000, 2))
                    self.assertEqual((await (await client.post('/companies', json=question())).json())['id'], made['id'])
                    self.assertEqual(reads, ['2026-12-16.0'])
                    page = await (await client.get(f"/companies/{made['id']}?offset=990&limit=50")).json()
                    self.assertEqual([r['name'] for r in page['rows']], [f'Hotel {i}' for i in range(990, 1000)])
                    self.assertEqual((await client.get(f"/companies/{made['id']}?limit=5000")).status, 400)
                    self.assertEqual((await client.get('/companies/' + '0' * 24)).status, 404)
                    self.assertEqual((await client.post('/companies', data='x')).status, 400)

    async def test_a_company_with_a_dated_filing_comes_first_and_carries_its_filings_newest_first(self):
        # #2550 step 4: the dated SEC Form D filings ops/company_signals.py joined to the base's companies come with each company of a
        # list, and such companies come first, the newest first, because the search researches the top of the list and can make a filing
        # its dated reason. A company merged from two listings carries what either was joined to. The filings are real ones of the
        # 2026Q3 data set and of the day 2026-12-22.
        from aiohttp.test_utils import TestClient, TestServer
        import company_signals

        def filing(accession, cik, kind, day):
            return {'source': 'sec-form-d', 'id': accession, 'kind': kind, 'date': day, 'first_sale': None, 'amount_sold': None, 'amount_offered': None,
                    'industry': 'Other', 'name': 'Hotel', 'city': None, 'region': None, 'country': 'US', 'phone': '',
                    'url': f'https://www.sec.gov/Archives/edgar/data/{cik}/{accession.replace("-", "")}/{accession}-index.htm'}
        newer, middle, older = (filing('0002170568-26-000001', 2170568, 'funding', '2026-12-22'), filing('0002154860-26-000001', 2154860, 'offering', '2026-09-28'),
                                filing('0001193125-26-298515', 1860160, 'offering', '2026-08-04'))
        shown = {s['id']: {k: s[k] for k in ('source', 'id', 'kind', 'date', 'url')} for s in (newer, middle, older)}

        def read(release, spec):
            return [row('a', 'Hotel A', 'https://hotela.example/'), row('b', 'Hotel A', 'https://hotela.example/rooms'), row('c', 'Hotel C'),
                    row('d', 'Hotel D', 'https://hoteld.example/')], False
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / 'categories.json').write_text(json.dumps({'release': '2026-12-16.0', 'tree': TREE}))
            async with TestClient(TestServer(base.app(base.Base(folder, read)))) as client:
                bare = await (await client.post('/companies', json={**question(), 'first': 5})).json()
                self.assertEqual([(r['id'], r['signals']) for r in bare['rows']], [('b', []), ('d', []), ('c', [])], 'with no store of filings the list is as listed')
                store = company_signals.Store(Path(folder) / 'signals.sqlite')
                store.put('sec-form-d', '2026q4', [newer, middle, older])
                store.set_joins('2026-12-16.0', [('a', 'sec-form-d', older['id'], 'phone'), ('b', 'sec-form-d', middle['id'], 'town'),
                                                 ('c', 'sec-form-d', newer['id'], 'town')])
                store.set_joins('2025-01-01.0', [('d', 'sec-form-d', newer['id'], 'town'), ('b', 'sec-form-d', newer['id'], 'town')])
                store.db.close()
                made = await (await client.post('/companies', json={**question(), 'first': 5})).json()
                self.assertNotEqual(made['id'], bare['id'], 'a list made before the filings were joined is not reused')
                page = await (await client.get(f"/companies/{made['id']}?offset=0&limit=5")).json()
                for rows in (made['rows'], page['rows']):
                    self.assertEqual([(r['id'], r['signals']) for r in rows],
                                     [('c', [shown[newer['id']]]), ('b', [shown[middle['id']], shown[older['id']]]), ('d', [])],
                                     'a join made for another release of the base is not this company')
                    self.assertFalse(any('members' in r for r in rows))
                (Path(folder) / 'signals.sqlite').write_bytes(b'not a database' * 100)
                broken = await (await client.post('/companies', json={**question(), 'first': 5})).json()
                self.assertEqual([(r['id'], r['signals']) for r in broken['rows']], [('b', []), ('d', []), ('c', [])], 'a store that cannot be read adds nothing')

    async def test_a_whole_list_is_one_read_of_its_kept_file_passed_on_as_it_arrives(self):
        # #2550: a page re-reads the list from its start, so a whole list read in pages costs time that grows with its square.
        from aiohttp.test_utils import TestClient, TestServer
        import transport_launcher

        def read(release, spec):
            return [row(f'{i:05}', f'Hôtel {i}', email=f'desk{i}@hotel{i}.example' if i % 3 else None) for i in range(3000)], False
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / 'categories.json').write_text(json.dumps({'release': '2026-12-16.0', 'tree': TREE}))
            async with TestServer(base.app(base.Base(folder, read))) as inner:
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
            async with TestClient(TestServer(base.app(base.Base(folder, read)))) as direct:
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

    async def test_old_lists_go_when_the_store_is_full(self):
        with tempfile.TemporaryDirectory() as folder:
            store = base.Base(folder)
            store.lists.mkdir()
            import os
            for i, name in enumerate(('a' * 24, 'b' * 24, 'c' * 24)):
                (store.lists / f'{name}.gz').write_bytes(b'x' * 100)
                os.utime(store.lists / f'{name}.gz', (i, i))
            store.trim('a' * 24, most=150)
            self.assertEqual(sorted(p.stem[0] for p in store.lists.glob('*.gz')), ['a', 'c'])


def spatial():
    try:
        base.connect().close()
        return True
    except Exception:
        return False


@unittest.skipUnless(spatial(), 'needs duckdb with its spatial extension installed')
class RealQuery(unittest.TestCase):
    def test_only_open_businesses_of_the_kind_inside_the_boundary_are_read(self):
        c = base.connect()
        c.execute("""create table src as select * from (values
          ('in', 4, 5, 'hotel', 'GB', null, 0.9, []), ('corner', 9.5, 9.5, 'hotel', 'GB', null, 0.9, []), ('outside', 12, 5, 'hotel', 'GB', null, 0.9, []),
          ('abroad', 5, 5, 'hotel', 'FR', null, 0.9, []), ('no_country', 4, 4, 'hotel', null, null, 0.9, []), ('closed', 5, 5, 'hotel', 'GB', 'permanently_closed', 0.9, []),
          ('unsure', 5, 5, 'hotel', 'GB', null, 0.2, []), ('other', 5, 5, 'caterer', 'GB', null, 0.9, []), ('rival', 5, 5, 'hotel', 'GB', null, 0.9, ['caterer'])
          ) t(id, x, y, cat, country, status, confidence, also)""")
        c.execute("""create view places as select id, {'primary': id} as names, {'primary': cat, 'hierarchy': ['top', cat], 'alternates': also} as taxonomy,
          ['https://' || id || '.example'] as websites, null::varchar[] as emails, null::varchar[] as phones,
          [{'freeform': null::varchar, 'locality': 'Town', 'region': null::varchar, 'country': country}] as addresses, confidence, {'names': {'primary': null::varchar}} as brand,
          [{'dataset': 'meta'}] as sources, status as operating_status, {'xmin': x, 'ymin': y} as bbox from src""")
        with tempfile.TemporaryDirectory() as folder:
            base.slim(c, 'places', f'{folder}/0.parquet')
            triangle = {'type': 'Polygon', 'coordinates': [[[0, 0], [10, 0], [0, 10], [0, 0]]]}
            for shape, ids in ((None, ['corner', 'in', 'no_country']), (SQUARE, ['corner', 'in', 'no_country']), (triangle, ['in', 'no_country'])):
                spec = question(exclude_categories=['caterer'], places=[{'box': [0, 0, 10, 10], 'country': 'GB', 'shape': shape}])
                got, _more = base.read_places(c, f"read_parquet('{folder}/*.parquet')", spec)
                self.assertEqual(sorted(r['id'] for r in got), ids)
            self.assertEqual(got[0]['sources'], ['meta'])


if __name__ == '__main__':
    unittest.main()
