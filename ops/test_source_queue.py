import asyncio
import json
import unittest
from free_buyer_sources import SOURCES, SearchState, search_queries


class SourceQueue(unittest.IsolatedAsyncioTestCase):
    async def overlapping(self, first, second, *, refuse=False, respond=None, probe=False,
                          cancel=None, second_locale='en-GB'):
        # The app can repeat a timed-out request while the search service is still answering it.
        calls = []
        entered, release = asyncio.Event(), asyncio.Event()
        queued = asyncio.Event()
        now = [0]

        class ObservedState(SearchState):
            def cached(self, query, locale=None):
                if entered.is_set():
                    queued.set()
                return super().cached(query, locale)

        async def fetch(source, query):
            calls.append(source)
            entered.set()
            await release.wait()
            if respond:
                return respond(source)
            if refuse:
                raise ValueError('source_unavailable')
            return [{'title': 'Studio design funding', 'url': 'https://studio.example/events',
                     'snippet': 'Studio design funding'}]

        state = ObservedState(gap=0, clock=lambda: now[0])
        if probe:
            for name in SOURCES:
                state.refused(name)
            now[0] += state.PROBE_GAP
        elif refuse:
            for name in SOURCES[1:]:
                state.refused(name)
        a = asyncio.create_task(search_queries([first], fetch, state, 'en-GB'))
        await asyncio.wait_for(entered.wait(), 2)
        if probe:
            now[0] += state.PROBE_GAP
        b = asyncio.create_task(search_queries([second], fetch, state, second_locale))
        try:
            await asyncio.wait_for(queued.wait(), 2)
            if cancel is not None:
                task = (a, b)[cancel]
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
        finally:
            release.set()
        answers = await asyncio.gather(*(t for t in (a, b) if not t.cancelled()))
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

    async def test_retry_after_multiple_timeouts_shares_the_fallback_chain(self):
        # Exercise the staging timeout/retry pattern while the first fallback chain is active.
        query = 'first sales hire'
        def respond(source):
            if source in SOURCES[:2]:
                raise TimeoutError()
            return [{'title': query, 'url': 'https://example.org/job', 'snippet': query}]

        with self.assertLogs('free_buyer_sources', level='WARNING') as logs:
            answers, calls, _, _ = await self.overlapping(query, query, respond=respond)
        self.assertEqual(calls, list(SOURCES[:3]))
        self.assertTrue(answers[0]['results'][query])
        self.assertEqual(answers[0]['results'], answers[1]['results'])
        self.assertEqual([json.loads(log.getMessage()) for log in logs.records], [{
            'type': 'buyer_search_source_failures', 'queries': 1, 'attempts': 3,
            'timeouts': 2, 'unanswered': 0, 'refusals': 0, 'other_errors': 0,
        }])

    async def test_empty_and_unavailable_are_shared_only_during_active_work(self):
        query = 'first sales hire'
        def timeout(source):
            raise TimeoutError()
        for unavailable, respond in [(False, lambda source: []), (True, timeout)]:
            with self.subTest(unavailable=unavailable):
                answers, calls, state, fetch = await self.overlapping(query, query, respond=respond)
                self.assertEqual(calls, list(SOURCES))
                for answer in answers:
                    self.assertEqual(answer['all_unavailable'], unavailable)
                    self.assertEqual(answer['results'][query], [])
                    self.assertIsNone(answer['sources'][query])
                await search_queries([query], fetch, state, 'en-GB')
                self.assertEqual(len(calls), 2 * len(SOURCES), 'never cache misses or outages')

    async def test_a_new_refusal_invalidates_a_waiting_recovery_probe(self):
        answers, calls, _, _ = await self.overlapping('studio funding', 'studio directors',
                                                       refuse=True, probe=True)
        self.assertTrue(all(a['all_unavailable'] for a in answers))
        self.assertEqual(calls, [SOURCES[0]], 'recheck probe permission at dispatch')

    async def test_concurrent_requests_for_different_locales_stay_separate(self):
        query = 'studio design funding'
        answers, calls, _, _ = await self.overlapping(query, query, second_locale='en-CA')
        self.assertEqual(len(calls), 2)
        self.assertTrue(all(a['sources'][query] in SOURCES for a in answers))

    async def test_cancelling_either_caller_leaves_the_other_a_real_answer(self):
        query = 'studio design funding'
        for cancelled in (0, 1):
            answers, calls, state, _ = await self.overlapping(query, query, cancel=cancelled)
            self.assertEqual(len(calls), 2 if cancelled == 0 else 1)
            self.assertTrue(answers[0]['results'][query])
            self.assertEqual(state.inflight, {})
