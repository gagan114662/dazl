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
        self.assertEqual(calls, ['searxng', 'bing-rss'])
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

