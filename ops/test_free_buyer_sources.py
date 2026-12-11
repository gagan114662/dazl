import unittest
from free_buyer_sources import search_queries

class FreeSourceFallback(unittest.IsolatedAsyncioTestCase):
    async def test_dead_primary_uses_an_independent_free_source(self):
        calls = []
        async def fetch(source, query):
            calls.append(source)
            if source == 'searxng': raise ConnectionError('offline fixture')
            return [{'title': 'Fixture Offices', 'url': 'https://offices.example/catering', 'snippet': 'Office catering needs'}]
        got = await search_queries(['office catering Toronto'], fetch)
        self.assertEqual(len(got['results'].get('office catering Toronto', [])), 1)
        self.assertEqual(calls, ['searxng', 'searxng-google-cse'], 'the keyless Google engine is the first fallback; the unlocalised Bing feed is last')
        self.assertFalse(got['all_unavailable'])

    async def test_one_failed_query_cannot_discard_a_successful_sibling(self):
        async def fetch(source, query):
            if query == 'unavailable': raise TimeoutError('offline fixture')
            return [{'title': 'Fixture Hotel', 'url': 'https://hotel.example/suppliers', 'snippet': 'Hotel suppliers'}]
        got = await search_queries(['unavailable', 'available'], fetch)
        self.assertEqual(len(got['results'].get('available', [])), 1)
        self.assertEqual(got['results'].get('unavailable'), [])
        self.assertFalse(got['all_unavailable'])

    async def test_all_sources_failed_is_distinct_from_valid_empty_searches(self):
        async def failed(source, query): raise ConnectionError('offline fixture')
        async def empty(source, query): return []
        self.assertTrue((await search_queries(['query'], failed))['all_unavailable'])
        self.assertFalse((await search_queries(['query'], empty))['all_unavailable'])

class SplitFeedFallback(unittest.IsolatedAsyncioTestCase):
    async def test_primary_selects_independent_free_engines_not_blocked_defaults(self):
        from free_buyer_sources import fetch_source
        testcase=self
        class Response:
            status=200
            @property
            def content(self): return self
            async def __aenter__(self): return self
            async def __aexit__(self,*args): pass
            async def iter_chunked(self,size): yield b'{"results":[]}'
        class Client:
            def get(self,url,**kwargs):
                testcase.assertEqual(kwargs['params'].get('engines'),'brave,yahoo','the blocked default engine pool must not be used')
                return Response()
        self.assertEqual(await fetch_source(Client(),'searxng','fixture hotels','http://fixture.invalid'),[])

    async def test_real_chunked_feed_is_read_completely_before_parsing(self):
        import asyncio
        from aiohttp import web, ClientSession
        from aiohttp.test_utils import TestServer
        from free_buyer_sources import fetch_source
        async def feed(request):
            response=web.StreamResponse(headers={'Content-Type':'application/rss+xml'})
            await response.prepare(request)
            await response.write(b'<rss>')
            await asyncio.sleep(0.03)
            await response.write(b'<channel><item><title>Fixture Hotel</title><link>https://hotel.example/</link><description>Hotel catering</description></item></channel></rss>')
            await response.write_eof()
            return response
        app=web.Application();app.router.add_get('/feed',feed)
        async with TestServer(app) as server:
            async with ClientSession() as client:
                class LocalOnly:
                    def get(self,url,**kwargs):
                        return client.get(server.make_url('/feed' if 'bing.com' in url else '/unavailable'))
                got=await search_queries(['hotel buyers'],lambda source,query:fetch_source(LocalOnly(),source,query,'http://fixture.invalid'))
                self.assertEqual(len(got['results']['hotel buyers']),1,'a valid split feed must survive a dead primary source')
                self.assertEqual(got['sources']['hotel buyers'],'bing-rss')
                self.assertFalse(got['all_unavailable'])

if __name__ == '__main__': unittest.main()

class ExhaustedEngines(unittest.IsolatedAsyncioTestCase):
    async def test_http_success_with_all_engines_failed_is_not_valid_empty(self):
        import json
        from free_buyer_sources import fetch_source
        class Response:
            status=200
            @property
            def content(self): return self
            async def __aenter__(self): return self
            async def __aexit__(self,*args): pass
            async def iter_chunked(self,size): yield json.dumps({'results':[], 'unresponsive_engines':[['brave','timeout'],['yahoo','timeout']]}).encode()
        class Client:
            def get(self,*args,**kwargs): return Response()
        with self.assertRaisesRegex(ValueError,'source_unavailable'):
            await fetch_source(Client(),'searxng','fixture hotels','http://fixture.invalid')


class SearchVolume(unittest.IsolatedAsyncioTestCase):
    async def test_a_repeated_query_is_answered_from_the_cache_without_another_request(self):
        from free_buyer_sources import SearchState
        calls = []
        async def fetch(source, query):
            calls.append((source, query))
            return [{'title': 'Fixture Offices', 'url': 'https://offices.example/', 'snippet': 'Offices'}]
        state = SearchState(clock=lambda: 100.0)
        first = await search_queries(['offices Oakville'], fetch, state)
        again = await search_queries(['offices Oakville', '  Offices   OAKVILLE '], fetch, state)
        self.assertEqual(calls, [('searxng', 'offices Oakville')])
        self.assertEqual(again['results']['offices Oakville'], first['results']['offices Oakville'])
        self.assertEqual(len(again['results']['  Offices   OAKVILLE ']), 1)
        self.assertEqual(again['sources']['offices Oakville'], 'cache')

    async def test_cache_entries_expire_and_empty_answers_are_not_cached(self):
        from free_buyer_sources import SearchState
        now = [0.0]; calls = []
        async def fetch(source, query):
            calls.append(source)
            return [] if query == 'nothing' else [{'title': 'A', 'url': 'https://a.example/', 'snippet': 'a'}]
        state = SearchState(clock=lambda: now[0])
        await search_queries(['q'], fetch, state); now[0] = 1801.0; await search_queries(['q'], fetch, state)
        self.assertEqual(calls.count('searxng'), 2)
        before = len(calls); await search_queries(['nothing'], fetch, state); await search_queries(['nothing'], fetch, state)
        self.assertGreater(len(calls) - before, 4, 'an empty answer is asked again, not remembered')

    async def test_a_refused_source_is_left_alone_with_growing_backoff_then_tried_again(self):
        from free_buyer_sources import SearchState
        now = [0.0]; calls = []
        async def fetch(source, query):
            calls.append(source)
            if source == 'searxng': raise ValueError('source_unavailable')
            return [{'title': 'A', 'url': 'https://a.example/' + query, 'snippet': 'a'}]
        state = SearchState(clock=lambda: now[0])
        await search_queries(['q1'], fetch, state)
        await search_queries(['q2'], fetch, state)
        self.assertEqual(calls.count('searxng'), 1, 'a source that just refused is not asked again straight away')
        now[0] = 61.0; await search_queries(['q3'], fetch, state)
        self.assertEqual(calls.count('searxng'), 2)
        now[0] = 61.0 + 61.0; await search_queries(['q4'], fetch, state)
        self.assertEqual(calls.count('searxng'), 2, 'the second refusal doubles the wait')
        now[0] = 61.0 + 121.0; await search_queries(['q5'], fetch, state)
        self.assertEqual(calls.count('searxng'), 3)

    async def test_every_source_cooling_down_reports_unavailable_not_an_empty_search(self):
        from free_buyer_sources import SearchState
        async def fetch(source, query): raise ConnectionError('offline fixture')
        state = SearchState(clock=lambda: 0.0)
        await search_queries(['q1'], fetch, state)
        self.assertTrue((await search_queries(['q2'], fetch, state))['all_unavailable'])

    async def test_the_keyless_google_engine_is_requested_by_name(self):
        from free_buyer_sources import fetch_source
        seen = {}
        class Response:
            status = 200
            @property
            def content(self): return self
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            async def iter_chunked(self, size): yield b'{"results":[{"title":"A","url":"https://a.example/","content":"a"}]}'
        class Client:
            def get(self, url, **kwargs):
                seen.update(kwargs['params']); return Response()
        rows = await fetch_source(Client(), 'searxng-google-cse', 'fixture', 'http://fixture.invalid')
        self.assertEqual(seen.get('engines'), 'google cse'); self.assertEqual(len(rows), 1)
        self.assertNotIn('key', ' '.join(seen).lower(), 'no API key is ever sent')

    async def test_the_unlocalised_bing_feed_is_never_a_source_and_yandex_is_the_keyless_third(self):
        import free_buyer_sources
        self.assertNotIn('bing-rss', free_buyer_sources.SOURCES, 'it answered Canadian queries with unrelated foreign pages')
        self.assertEqual(free_buyer_sources.SOURCES[:3], ('searxng', 'searxng-google-cse', 'searxng-yandex'))
