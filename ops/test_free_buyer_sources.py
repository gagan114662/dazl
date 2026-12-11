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

if __name__ == '__main__': unittest.main()
