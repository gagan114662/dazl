import asyncio
import unittest
from free_buyer_sources import SOURCES, SearchState, search_queries


class SourceQueue(unittest.IsolatedAsyncioTestCase):
    async def overlapping(self, first, second, *, refuse=False):
        # The app can repeat a timed-out request while the search service is still answering it.
        calls = []
        entered, release = asyncio.Event(), asyncio.Event()
        queued = asyncio.Event()

        class ObservedState(SearchState):
            def order(self):
                if entered.is_set():
                    queued.set()
                return super().order()

        async def fetch(source, query):
            calls.append(source)
            entered.set()
            await release.wait()
            if refuse:
                raise ValueError('source_unavailable')
            return [{'title': 'Studio design funding', 'url': 'https://studio.example/events',
                     'snippet': 'Studio design funding'}]

        state = ObservedState(gap=0)
        if refuse:
            for name in SOURCES[1:]:
                state.refused(name)
        a = asyncio.create_task(search_queries([first], fetch, state, 'en-GB'))
        await asyncio.wait_for(entered.wait(), 2)
        b = asyncio.create_task(search_queries([second], fetch, state, 'en-GB'))
        try:
            await asyncio.wait_for(queued.wait(), 2)
        finally:
            release.set()
        answers = await asyncio.gather(a, b)
        return answers, calls, state, fetch

    async def test_a_retry_queued_behind_the_original_reuses_its_public_answer(self):
        query = 'studio design funding'
        (a, b), calls, state, fetch = await self.overlapping(query, query.upper())
        self.assertTrue(a['results'][query])
        self.assertEqual(a['results'][query], b['results'][query.upper()])
        self.assertEqual(len(calls), 1, 'a successful answer arrived while the retry was waiting')
        self.assertEqual(b['sources'][query.upper()], 'cache')
        await search_queries([query], fetch, state, 'en-CA')
        self.assertEqual(len(calls), 2, 'ask again for a different market')

    async def test_a_queued_query_respects_a_new_refusal_from_the_last_available_source(self):
        answers, calls, _, _ = await self.overlapping('studio funding', 'studio directors', refuse=True)
        for answer in answers:
            self.assertTrue(answer['all_unavailable'])
        self.assertEqual(calls, [SOURCES[0]], 'a queued request is not a recovery probe')
