"""#2550: a search's listed companies have their own websites read on the search host and passed to the search as they are read,
and the people the search checked on those pages come back to the list (ops/list_pages.py). The sites are invented; their pages
are laid out as small companies' sites are."""
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from aiohttp.test_utils import TestClient, TestServer

import company_base as base
import company_pages
import list_pages
import transport_launcher
from test_company_base import HAS_DUCKDB, place, question, release_copy

TOKEN = 'fixture-token'
AUTH = {'Authorization': f'Bearer {TOKEN}'}
HOME = ('<html><head><title>Harbour Hotel</title><script>var tracking = "Ann Example";</script><style>p{color:red}</style></head>'
        '<body><p>Rooms by the quay.</p><a href="/our-team/">Our team</a> <a href="/contact/">Contact</a></body></html>')
TEAM = ('<html><body><!-- old: Former Manager --><h2>Our team</h2><p>Mara Quayle</p><p>General manager</p>'
        '<p><a href="mailto:mara@harbourhotel.example">Email Mara</a></p><noscript>Turn on scripts</noscript></body></html>')


class Sites:
    """The internet, as company_pages.Web asks it: one answer a page, a page that is not here is gone."""

    def __init__(self, pages):
        self.pages, self.asked = pages, []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def fetch(self, url):
        self.asked.append(url)
        html = self.pages.get(url)
        return company_pages.Page(url, 200 if html else 404, 'text/html', html or '', None)


@unittest.skipUnless(HAS_DUCKDB, 'needs duckdb with its spatial extension installed')
class SearchService(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        release_copy(folder, [place('1', 'Harbour Hotel', 'https://harbourhotel.example/'), place('2', 'Moor View', None),
                              place('3', 'Quay Lodge', 'https://quaylodge.example/')])
        self.inner = await self.enterAsyncContext(TestServer(base.app(base.Base(folder))))
        self.sites = Sites({'https://harbourhotel.example/': HOME, 'https://harbourhotel.example/our-team/': TEAM})
        self.store = list_pages.Store(str(Path(folder) / 'pages.sqlite'))
        app = transport_launcher.search_app(companies=str(self.inner.make_url('')).rstrip('/'), token=TOKEN, pages=self.store,
                                            web_pages=lambda: self.sites)
        self.client = await self.enterAsyncContext(TestClient(TestServer(app)))
        self.list = (await (await self.client.post('/companies', json=question())).json())['id']

    async def read(self, **headers):
        answer = await self.client.post(f'/companies/{self.list}/pages', json={'most': 10}, headers=headers)
        return answer.status, [json.loads(line) for line in (await answer.text()).splitlines()] if answer.status == 200 else []

    async def test_each_listed_website_is_read_once_and_passed_on_as_it_is_read_without_what_no_reader_shows(self):
        status, lines = await self.read(**AUTH)
        self.assertEqual(status, 200)
        *companies, done = lines
        self.assertEqual(sorted(c['company_id'] for c in companies), ['1', '3'], 'a company with no website of its own has nothing to read')
        harbour = next(c for c in companies if c['company_id'] == '1')
        self.assertEqual((harbour['status'], [(p['url'], p['kind']) for p in harbour['pages']]),
                         ('read', [('https://harbourhotel.example/', 'home'), ('https://harbourhotel.example/our-team/', 'team'),]))
        sent = ''.join(p['html'] for p in harbour['pages'])
        for gone in ('tracking', 'color:red', 'Former Manager', 'Turn on scripts'):
            self.assertNotIn(gone, sent)
        for kept in ('<title>Harbour Hotel</title>', 'Mara Quayle', 'mailto:mara@harbourhotel.example'):
            self.assertIn(kept, sent)
        self.assertEqual(done, {'done': True, 'sites': 2, 'statuses': {'read': 1, 'http_404': 1}})
        # The cache keeps the page whole, for the contact crawler's on-page addresses.
        self.assertIn('var tracking', self.store.pages.get('harbourhotel.example')['pages'][0]['html'])

        asked = len(self.sites.asked)
        self.assertEqual(len((await self.read(**AUTH))[1]), 3)
        self.assertEqual(len(self.sites.asked), asked, 'a site read minutes ago is not read again')

        self.assertEqual((await self.read())[0], 401, 'only the search makes this host read websites')
        self.assertEqual((await self.read(Authorization='Bearer '))[0], 401)

    async def test_a_checked_team_read_is_shown_with_its_company_on_every_page_of_the_list(self):
        read = {'company_id': '1', 'website': 'https://www.harbourhotel.example/', 'emails': ['mara@harbourhotel.example'],
                'people': [{'name': 'Mara Quayle', 'title': 'General manager', 'email': 'mara@harbourhotel.example',
                            'source_url': 'https://harbourhotel.example/our-team/'}]}
        stranger = await self.client.post(f'/companies/{self.list}/people', json={'rows': [read]})
        self.assertEqual(stranger.status, 401)
        early = await self.client.post(f'/companies/{self.list}/people', json={'rows': [read]}, headers=AUTH)
        self.assertEqual(await early.json(), {'kept': 0}, 'people are kept only for a site this list was sent')
        await self.read(**AUTH)
        other = {**read, 'website': 'https://elsewhere.example/'}
        answer = await self.client.post(f'/companies/{self.list}/people', json={'rows': [read, other, {'website': 'not a site', 'people': [], 'emails': []}]}, headers=AUTH)
        self.assertEqual(await answer.json(), {'kept': 1})
        page = await (await self.client.get(f'/companies/{self.list}?offset=0&limit=50')).json()
        team = {r['id']: r.get('team') for r in page['rows']}
        self.assertEqual(team['1']['people'], read['people'])
        self.assertEqual(team['1']['emails'], read['emails'])
        self.assertIsNone(team['3'])


class ReadList(unittest.IsolatedAsyncioTestCase):
    async def test_a_website_listed_twice_is_sent_once_and_a_cache_that_cannot_be_written_costs_only_its_own_site(self):
        store = list_pages.Store(str(Path(self.enterContext(tempfile.TemporaryDirectory())) / 'pages.sqlite'))
        put = store.pages.put

        def full(host, read, at):
            if host == 'quaylodge.example':
                raise sqlite3.OperationalError('database or disk is full')
            put(host, read, at)

        store.pages.put = full
        sites = Sites({'https://harbourhotel.example/': HOME, 'https://harbourhotel.example/our-team/': TEAM,
                       'https://quaylodge.example/': HOME.replace('Harbour Hotel', 'Quay Lodge')})
        rows = [place('1', 'Harbour Hotel', 'https://harbourhotel.example/', own_site=True),
                place('2', 'Harbour Hotel Bar', 'https://www.harbourhotel.example/', own_site=True),
                place('3', 'Quay Lodge', 'https://quaylodge.example/', own_site=True)]
        sent = [(r['id'], read['status']) async for r, read in list_pages.read_list(rows, sites.fetch, store)]
        self.assertEqual(sorted(sent), [('1', 'read'), ('3', 'read')])
        self.assertEqual(sites.asked.count('https://harbourhotel.example/'), 1)
        self.assertIsNone(store.pages.get('quaylodge.example'), 'the read that could not be kept is still sent')

    def test_a_site_read_is_shown_only_on_rows_whose_website_is_their_own(self):
        store = list_pages.Store(str(Path(self.enterContext(tempfile.TemporaryDirectory())) / 'pages.sqlite'))
        store.put_read('harbourhotel.example', 1, [{'name': 'Mara Quayle', 'title': None, 'email': None, 'source_url': None}], [])
        body = json.dumps({'rows': [place('1', 'Harbour Hotel', 'https://harbourhotel.example/', own_site=True),
                                    place('2', 'Harbour Hotel Bar', 'https://harbourhotel.example/', own_site=False)]}).encode()
        self.assertEqual(['team' in r for r in json.loads(list_pages.with_reads(body, lambda: store))['rows']], [True, False])


class PageKinds(unittest.TestCase):
    def test_a_team_page_or_legal_notice_in_another_language_is_not_read_last(self):
        for path, kind in (('/nuestro-equipo/', 'team'), ('/ansprechpartner.html', 'team'), ('/impressum', 'about'), ('/mentions-legales/', 'about'),
                           ('/%D9%81%D8%B1%D9%8A%D9%82%D9%86%D8%A7', 'team'), ('/kontakt', 'contact'), ('/chi-siamo', 'about'), ('/services', None)):
            self.assertEqual(list_pages.kind('https://firm.example' + path, False), kind, path)


if __name__ == '__main__':
    unittest.main()
