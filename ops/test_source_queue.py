import asyncio
import json
import unittest
from unittest.mock import patch
from free_buyer_sources import SOURCES, SearchState, fetch_source, search_queries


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

    async def test_repeated_source_failures_do_not_delay_every_queued_query(self):
        # Overlapping three-query batches in the private launch run. Keep
        # the real request shape and use a clock, never an upstream call.
        now = [0.0]
        state = SearchState(clock=lambda: now[0], gap=0)
        bad, healthy = SOURCES[:2]
        for source in SOURCES[2:]:
            state.refused(source)
        calls = []

        async def fetch(source, query):
            calls.append(source)
            await asyncio.sleep(0)
            if source == bad:
                now[0] += 12
                raise TimeoutError('private diagnostic')
            return [{'title': query, 'url': 'https://example.org/job', 'snippet': query}]

        with self.assertLogs('free_buyer_sources', level='WARNING') as logs:
            results = await asyncio.gather(*(search_queries(
                ['first sales hire %d' % (3 * i + j) for j in range(3)], fetch, state)
                for i in range(3)))
        self.assertEqual(calls.count(bad), 2)
        self.assertEqual(calls.count(healthy), 9)
        self.assertTrue(all(rows for result in results for rows in result['results'].values()))
        self.assertEqual(sum(json.loads(log.getMessage())['timeouts'] for log in logs.records), 2)
        self.assertTrue(state.resting(bad))
        self.assertFalse(state.resting(healthy))
        now[0] += state.BACKOFF
        self.assertFalse(state.resting(bad))

    async def test_only_consecutive_timeouts_cool_a_source(self):
        state = SearchState(clock=lambda: 0, gap=0)
        for source in SOURCES[1:]:
            state.refused(source)
        async def fetch(source, query):
            if query == 'slow': raise TimeoutError()
            return [{'title': query, 'url': 'https://example.org/job', 'snippet': query}]
        for query in ['slow', 'healthy', 'slow']:
            await search_queries([query], fetch, state)
            self.assertFalse(state.resting(SOURCES[0]))

    async def test_retry_after_holds_the_endpoint_even_for_other_engines_and_probes(self):
        now = [0.0]
        state = SearchState(clock=lambda: now[0], gap=0)
        calls = []

        class Response:
            status = 429
            headers = {'Retry-After': '120'}
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass

        class Client:
            def get(self, url, **kwargs): return Response()

        async def fetch(source, query):
            calls.append((source, now[0]))
            if now[0] >= 120:
                return [{'title': query, 'url': 'https://example.org/job', 'snippet': query}]
            return await fetch_source(Client(), source, query, 'http://fixture.invalid')

        for when in (0, 20, 61, 119):
            now[0] = when
            result = await search_queries(['first sales hire'], fetch, state)
            self.assertTrue(result['all_unavailable'])
        self.assertEqual(calls, [(SOURCES[0], 0), ('duckduckgo', 0)])
        now[0] = 120
        result = await search_queries(['first sales hire'], fetch, state)
        self.assertFalse(result['all_unavailable'])
        self.assertEqual(len(calls), 3)

        # A gateway-level refusal with no header still applies to every
        # engine on that URL. The usual bounded recovery probe is allowed.
        for status in (429, 503):
            Response.status, Response.headers = status, {}
            calls.clear()
            now[0] = 0
            state = SearchState(clock=lambda: now[0], gap=0)
            for when in (0, 1):
                now[0] = when
                result = await search_queries(['first sales hire'], fetch, state)
                self.assertTrue(result['all_unavailable'])
            self.assertEqual(calls, [(SOURCES[0], 0), ('duckduckgo', 0)])
            now[0] = state.PROBE_GAP
            await search_queries(['first sales hire'], fetch, state)
            self.assertEqual(len(calls), 3)

    async def test_hard_backoff_does_not_block_an_independent_recovery_probe(self):
        now = [0.0]
        state = SearchState(clock=lambda: now[0], gap=0)
        state.refused(SOURCES[0], retry_after=180)
        state.refused('duckduckgo')
        now[0] += state.PROBE_GAP
        self.assertEqual(state.probe(), 'duckduckgo')
        self.assertIsNone(state.probe())

    def test_retry_after_parses_http_dates_without_using_search_text(self):
        from free_buyer_sources import retry_delay
        with patch('time.time', return_value=1000):
            self.assertEqual(retry_delay('Thu, 01 Jan 1970 00:18:40 GMT'), 120)
            self.assertEqual(retry_delay('Thu, 01 Jan 1970 00:01:00 GMT'), 0)
        for value in (None, '', '-1', '429 Too Many Requests', '1.5', 'NaN', '9' * 400):
            self.assertEqual(retry_delay(value), 0)

    def test_a_prolonged_outage_cannot_overflow_the_backoff(self):
        state = SearchState(clock=lambda: 0, gap=0)
        for _ in range(1200):
            state.refused(SOURCES[0])
        self.assertEqual(state.cooling[SOURCES[0]], state.BACKOFF_MAX)
        state.answered(SOURCES[0])
        state.refused(SOURCES[0])
        self.assertEqual(state.cooling[SOURCES[0]], state.BACKOFF)

    async def test_bad_response_is_not_an_empty_search_or_a_reason_to_drop_a_valid_sibling(self):
        state = SearchState(clock=lambda: 0, gap=0)
        for source in SOURCES[1:]:
            state.refused(source)
        bad = {'title': 'Invalid', 'url': 'https://[bad/', 'snippet': 'broken'}
        good = {'title': 'First sales hire', 'url': 'https://example.org/job', 'snippet': 'Open'}
        async def fetch(source, query):
            return [bad, good] if query == 'first sales hire' else [None]
        answered = await search_queries(['first sales hire'], fetch, state)
        self.assertEqual(answered['results']['first sales hire'], [good])
        with self.assertLogs('free_buyer_sources', level='WARNING') as logs:
            for _ in range(3):
                self.assertTrue((await search_queries(['invalid'], fetch, state))['all_unavailable'])
        self.assertEqual([json.loads(r.getMessage())['other_errors'] for r in logs.records], [1, 1, 0])

    async def test_missing_search_results_are_unavailable_but_an_empty_list_is_valid(self):
        class Response:
            status = 200
            @property
            def content(self): return self
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            async def iter_chunked(self, size): yield json.dumps(body).encode()

        class Client:
            def get(self, url, **kwargs): return Response()

        async def get():
            return await fetch_source(Client(), 'searxng', 'first sales hire', 'http://fixture.invalid')

        for body in ({}, {'results': None}, {'results': [None]}):
            with self.assertRaisesRegex(ValueError, 'invalid_source_response'):
                await get()
        body = {'results': []}
        self.assertEqual(await get(), [])
        body = {'results': [None, {'url': 'https://example.org/job', 'title': 'First sales hire'}]}
        self.assertEqual([r['url'] for r in await get()], ['https://example.org/job'])
