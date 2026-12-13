import asyncio
import unittest
import free_buyer_sources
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
            return [{'title': 'Fixture Hotel', 'url': 'https://hotel.example/suppliers', 'snippet': 'Hotel suppliers available'}]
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
                testcase.assertEqual(kwargs['params'].get('engines'),'brave','the blocked default engine pool must not be used, nor the engine that answers with unrelated pages')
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
                # The feed reader is kept (and still must read a split body whole) although the feed is no longer a default source.
                rows=await fetch_source(LocalOnly(),'bing-rss','hotel buyers','http://fixture.invalid')
                self.assertEqual([r['url'] for r in rows],['https://hotel.example/'],'a split feed body is read completely before parsing')


class WebsiteAskedAbout(unittest.IsolatedAsyncioTestCase):
    """An engine that returns nothing from the website the query asks about has not answered it."""
    def rows(self, host, n=3):
        return [{'title': 'Jordan Fixture Brightwell Halls', 'url': 'https://%s/p/%d' % (host, i), 'snippet': 'Jordan Fixture at Brightwell Halls'} for i in range(n)]

    async def test_a_profile_query_goes_on_to_a_source_that_has_profiles(self):
        asked = []
        async def fetch(source, query):
            asked.append(source)
            return self.rows('www.linkedin.com') if source == free_buyer_sources.SOURCES[1] else self.rows('directory.example')
        out = await free_buyer_sources.search_queries(['"Jordan Fixture" "Brightwell Halls" LinkedIn'], fetch)
        self.assertEqual(out['sources']['"Jordan Fixture" "Brightwell Halls" LinkedIn'], free_buyer_sources.SOURCES[1])
        self.assertTrue(all('linkedin.com' in r['url'] for r in out['results']['"Jordan Fixture" "Brightwell Halls" LinkedIn']))
        self.assertEqual(asked, list(free_buyer_sources.SOURCES[:2]), 'stops at the first source that has them')

    async def test_when_no_source_has_the_website_the_first_real_answer_is_kept(self):
        asked = []
        async def fetch(source, query): asked.append(source); return self.rows('directory.example')
        out = await free_buyer_sources.search_queries(['site:linkedin.com/in "Jordan Fixture" Brightwell'], fetch)
        q = 'site:linkedin.com/in "Jordan Fixture" Brightwell'
        self.assertEqual(out['sources'][q], free_buyer_sources.SOURCES[0]); self.assertEqual(len(out['results'][q]), 3); self.assertFalse(out['all_unavailable'])
        self.assertEqual(asked, list(free_buyer_sources.SOURCES[:2]), 'one more source is asked, never all of them')

    async def test_an_ordinary_query_is_answered_by_the_first_source_as_before(self):
        asked = []
        async def fetch(source, query): asked.append(source); return self.rows('directory.example')
        await free_buyer_sources.search_queries(['Jordan Fixture Brightwell Halls'], fetch)
        self.assertEqual(asked, [free_buyer_sources.SOURCES[0]])

    def test_the_website_a_query_names(self):
        w = free_buyer_sources.wanted_host
        self.assertEqual(w('site:linkedin.com/in "A B" Co'), 'linkedin.com'); self.assertEqual(w('site:www.example.org team'), 'example.org')
        self.assertEqual(w('"A B" "Co" LinkedIn'), 'linkedin.com'); self.assertIsNone(w('venues Oakville')); self.assertIsNone(w('linkedinsights report'))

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
            return [{'title': 'Fixture Offices', 'url': 'https://offices.example/', 'snippet': 'Offices in Oakville'}]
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
        await search_queries(['q'], fetch, state); now[0] = SearchState.TTL + 1; await search_queries(['q'], fetch, state)
        self.assertEqual(len(calls), 2, 'asked upstream again once the remembered answer expired')
        before = len(calls); await search_queries(['nothing'], fetch, state); await search_queries(['nothing'], fetch, state)
        self.assertGreater(len(calls) - before, 4, 'an empty answer is asked again, not remembered')

    async def test_a_refused_source_is_left_alone_with_growing_backoff_then_tried_again(self):
        from free_buyer_sources import SearchState
        now = [0.0]; calls = []
        async def fetch(source, query):
            calls.append(source)
            # one source refuses and the others answer with nothing, so each query walks all of them whichever one its turn
            # starts at (with every source resting, the one due back soonest is probed instead: tested below)
            if source == 'searxng': raise ValueError('source_unavailable')
            return []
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

    async def test_when_every_source_is_resting_the_one_due_back_soonest_is_still_asked(self):
        # A search that starts right after a heavy one found every source resting and failed in seconds without asking anyone.
        from free_buyer_sources import SearchState
        now = [0.0]; calls = []; up = [False]
        async def fetch(source, query):
            calls.append(source)
            if not up[0]: raise ConnectionError('offline fixture')
            return [{'title': 'A', 'url': 'https://a.example/', 'snippet': 's'}]
        state = SearchState(clock=lambda: now[0], gap=0)
        await search_queries(['q1'], fetch, state)
        from free_buyer_sources import SOURCES
        self.assertEqual(len(calls), len(SOURCES), 'every source refused and now rests')
        up[0] = True; now[0] = 20.0
        got = await search_queries(['q2'], fetch, state)
        self.assertFalse(got['all_unavailable']); self.assertEqual(len(got['results']['q2']), 1)
        self.assertEqual(len(calls), len(SOURCES) + 1, 'one source was asked, not all of them')

    async def test_resting_sources_are_probed_at_most_once_in_a_while(self):
        from free_buyer_sources import SearchState
        now = [0.0]; calls = []
        async def fetch(source, query):
            calls.append(source); raise ConnectionError('offline fixture')
        state = SearchState(clock=lambda: now[0], gap=0)
        await search_queries(['q1'], fetch, state)
        now[0] = 20.0
        got = await search_queries(['q2', 'q3', 'q4'], fetch, state)
        self.assertTrue(got['all_unavailable'])
        from free_buyer_sources import SOURCES
        self.assertEqual(len(calls), len(SOURCES) + 1, 'three queries cost one probe')
        now[0] = 30.0; await search_queries(['q5'], fetch, state)
        self.assertEqual(len(calls), len(SOURCES) + 1, 'and not another one ten seconds later')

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

    async def test_upstream_searches_go_out_one_at_a_time_with_a_pause_between_them(self):
        from free_buyer_sources import SearchState
        now = [0.0]; slept = []; active = [0]; peak = [0]; started = []
        async def sleep(seconds): slept.append(seconds); now[0] += seconds
        async def fetch(source, query):
            active[0] += 1; peak[0] = max(peak[0], active[0]); started.append(now[0])
            await asyncio.sleep(0); active[0] -= 1
            return [{'title': 'A', 'url': 'https://a.example/' + query, 'snippet': 'a'}]
        state = SearchState(clock=lambda: now[0], sleep=sleep)
        await search_queries(['q1', 'q2', 'q3'], fetch, state)
        self.assertEqual(peak[0], 1, 'never two upstream searches at once')
        self.assertEqual(len(started), 3)
        self.assertTrue(all(b - a >= SearchState.GAP for a, b in zip(started, started[1:])), started)
        before = len(slept); await search_queries(['q1'], fetch, state)
        self.assertEqual(len(slept), before, 'a cached answer waits for nothing')

    async def test_the_unlocalised_bing_feed_is_never_a_source_and_yandex_is_the_keyless_third(self):
        import free_buyer_sources
        self.assertNotIn('bing-rss', free_buyer_sources.SOURCES, 'it answered Canadian queries with unrelated foreign pages')
        self.assertEqual(free_buyer_sources.SOURCES[:3], ('searxng', 'searxng-google-cse', 'searxng-yandex'))


class SpreadAcrossFreeSources(unittest.IsolatedAsyncioTestCase):
    """One caller sending every query to the same engine first gets that engine suspended. Queries take turns across the sources."""
    async def test_successive_queries_start_at_different_sources(self):
        from free_buyer_sources import SearchState, SOURCES
        first = []
        async def fetch(source, query):
            first.append((query, source))
            return [{'title': 'Fixture', 'url': 'https://buyer.example/' + query.replace(' ', '-'), 'snippet': 'x'}]
        state = SearchState(gap=0)
        for i in range(len(SOURCES) * 2): await search_queries(['query %d' % i], fetch, state)
        used = [s for _, s in first]
        self.assertEqual(used[:len(SOURCES)], list(SOURCES), 'each source is asked first once before any is asked twice')
        self.assertEqual(used[len(SOURCES):], list(SOURCES), 'and the turn comes round again')

    async def test_a_refusing_source_is_passed_over_and_the_query_is_still_answered(self):
        from free_buyer_sources import SearchState, SOURCES
        calls = []
        async def fetch(source, query):
            calls.append(source)
            if source == SOURCES[1]: raise ValueError('source_unavailable')
            return [{'title': 'Fixture', 'url': 'https://buyer.example/' + query.replace(' ', '-'), 'snippet': 'x'}]
        state = SearchState(gap=0)
        got = [await search_queries(['q %d' % i], fetch, state) for i in range(len(SOURCES) + 1)]
        self.assertTrue(all(g['results'][q] for g in got for q in g['results']), 'every query is answered')
        self.assertEqual(calls.count(SOURCES[1]), 1, 'the refusing source is asked once, then rested')
        self.assertEqual(calls[1:3], [SOURCES[1], SOURCES[2]], 'its query moves on to the next source')

    async def test_a_one_off_call_still_starts_at_the_first_source(self):
        from free_buyer_sources import SOURCES
        calls = []
        async def fetch(source, query):
            calls.append(source); return [{'title': 'F', 'url': 'https://buyer.example/a', 'snippet': 'the only one'}]
        await search_queries(['only'], fetch)
        self.assertEqual(calls, [SOURCES[0]])


class UnrelatedAnswers(unittest.IsolatedAsyncioTestCase):
    async def test_an_answer_that_has_nothing_to_do_with_the_question_is_not_an_answer(self):
        calls = []
        async def fetch(source, query):
            calls.append(source)
            if len(calls) == 1: return [{'title': 'Plot summary', 'url': 'https://films.example/title/1', 'snippet': 'A film about an event.'}, {'title': 'Cast', 'url': 'https://films.example/title/2', 'snippet': 'Full cast and crew'}]
            return [{'title': 'Harbour Hall | event venue', 'url': 'https://harbourhall.example/', 'snippet': 'Event venues and banquet rooms in Fixtureville'}]
        got = await search_queries(['event venues Fixtureville'], fetch)
        self.assertEqual(len(calls), 2, 'the next source is asked')
        self.assertEqual([r['url'] for r in got['results']['event venues Fixtureville']], ['https://harbourhall.example/'])
        self.assertFalse(got['all_unavailable'])

    async def test_only_unrelated_answers_leave_the_query_empty_and_are_not_remembered(self):
        from free_buyer_sources import SearchState
        async def junk(source, query): return [{'title': 'Something else', 'url': 'https://elsewhere.example/', 'snippet': 'Nothing in common'}]
        state = SearchState(gap=0)
        got = await search_queries(['office managers Fixtureville'], junk, state)
        self.assertEqual(got['results']['office managers Fixtureville'], [])
        self.assertFalse(got['all_unavailable'], 'the sources answered: this is an empty search, not an outage')
        self.assertIsNone(state.cached('office managers Fixtureville'))

    def test_what_counts_as_related(self):
        from free_buyer_sources import related
        row = lambda title, snippet='': [{'title': title, 'url': 'https://x.example/', 'snippet': snippet}]
        self.assertTrue(related('dentistas Lisboa', row('Dentista em Lisboa')), 'an ending does not matter')
        self.assertTrue(related('venues Fixtureville site:linkedin.com/in (owner OR manager)', row('Jo Doe - Fixtureville venues')), 'operators are not words of the query')
        self.assertFalse(related('venues Fixtureville site:linkedin.com/in (owner OR manager)', row('Owner and manager wanted')))
        self.assertTrue(related('\u6771\u4eac \u6b6f\u79d1', row('anything')), 'a query written without spaces is not judged')
        self.assertTrue(related('plumbers', row('Plumbers near you')))
        self.assertFalse(related('event venues Fixtureville', row('The Event', 'a television series')), 'one shared word of three is not enough')
        mixed = row('Harbour Hall event venue Fixtureville') + row('Unrelated') + row('Also unrelated')
        self.assertTrue(related('event venues Fixtureville', mixed), 'a third of the rows is enough')


class UselessSources(unittest.IsolatedAsyncioTestCase):
    async def test_a_source_that_keeps_answering_with_nothing_rests_like_one_that_refuses(self):
        from free_buyer_sources import SearchState, SOURCES
        calls = []
        async def fetch(source, query):
            calls.append(source)
            if source == SOURCES[0]: return []
            return [{'title': 'Harbour offices ' + query, 'url': 'https://offices.example/' + query, 'snippet': 'offices ' + query}]
        state = SearchState(clock=lambda: 0.0, gap=0)
        # each query starts one source further along, and a source that answered with nothing gets fewer turns; ask until
        # the empty source has been tried three times
        for i in range(len(SOURCES) * 6): await search_queries(['offices fixtureville %d' % i], fetch, state)
        self.assertEqual(calls.count(SOURCES[0]), 3, 'three empty answers, then it rests')
        self.assertTrue(state.resting(SOURCES[0]))
        self.assertFalse(state.resting(SOURCES[1]))


ROW = lambda q='x': [{'title': 'Fixture ' + q, 'url': 'https://buyer.example/' + q.replace(' ', '-'), 'snippet': 'about ' + q}]


class RememberedAcrossRestarts(unittest.IsolatedAsyncioTestCase):
    """F1: an answered query is not sent to an engine again for a day, even after the service restarts."""
    def setUp(self):
        import tempfile, os
        self.dir = tempfile.TemporaryDirectory(); self.addCleanup(self.dir.cleanup)
        self.path = os.path.join(self.dir.name, 'cache', 'search.sqlite3')

    async def test_an_answer_survives_a_restart_and_no_engine_is_asked_again(self):
        from free_buyer_sources import SearchState, ResultStore
        calls = []; wall = [1000.0]
        async def fetch(source, query): calls.append(query); return ROW(query)
        first = await search_queries(['offices Oakville'], fetch, SearchState(gap=0, store=ResultStore(self.path, wall=lambda: wall[0])))
        wall[0] += 3600
        restarted = SearchState(gap=0, store=ResultStore(self.path, wall=lambda: wall[0]))
        again = await search_queries(['  OFFICES   oakville '], fetch, restarted)
        self.assertEqual(calls, ['offices Oakville'])
        self.assertEqual(again['results']['  OFFICES   oakville '], first['results']['offices Oakville'])
        self.assertEqual(again['sources']['  OFFICES   oakville '], 'cache')

    async def test_the_answer_is_kept_for_a_day_and_asked_again_after_it(self):
        from free_buyer_sources import SearchState, ResultStore
        self.assertEqual(SearchState.TTL, 86400.0)
        calls = []; wall = [1000.0]
        async def fetch(source, query): calls.append(query); return ROW(query)
        store = lambda: ResultStore(self.path, wall=lambda: wall[0])
        await search_queries(['q'], fetch, SearchState(gap=0, store=store()))
        wall[0] += 86399; await search_queries(['q'], fetch, SearchState(gap=0, store=store()))
        self.assertEqual(len(calls), 1)
        wall[0] += 2; await search_queries(['q'], fetch, SearchState(gap=0, store=store()))
        self.assertEqual(len(calls), 2, 'a day-old answer is asked for again')

    async def test_an_empty_answer_is_never_written(self):
        from free_buyer_sources import SearchState, ResultStore
        async def fetch(source, query): return []
        store = ResultStore(self.path)
        await search_queries(['nothing here'], fetch, SearchState(gap=0, store=store))
        self.assertIsNone(store.get('nothing here')); self.assertEqual(store.count(), 0)

    def test_the_file_is_bounded_and_drops_the_oldest_first(self):
        from free_buyer_sources import ResultStore
        wall = [0.0]; store = ResultStore(self.path, max_entries=5, wall=lambda: wall[0])
        for i in range(9): wall[0] += 1; store.put('q%d' % i, ROW(), 100.0)
        self.assertEqual(store.count(), 5)
        self.assertIsNone(store.get('q0')); self.assertIsNotNone(store.get('q8'))
        import os, stat
        self.assertEqual(stat.S_IMODE(os.stat(self.path).st_mode) & 0o077, 0, 'readable by the service user only')

    async def test_a_cache_file_that_cannot_be_used_never_fails_a_search(self):
        from free_buyer_sources import SearchState, ResultStore
        import os
        os.makedirs(os.path.dirname(self.path))
        with open(self.path, 'w') as f: f.write('not a database at all, ' * 200)
        store = ResultStore(self.path)
        async def fetch(source, query): return ROW(query)
        got = await search_queries(['q'], fetch, SearchState(gap=0, store=store))
        self.assertEqual(len(got['results']['q']), 1); self.assertFalse(got['all_unavailable'])
        blocked = ResultStore('/proc/dazl-nowhere/cache.sqlite3')
        self.assertIsNone(blocked.get('q')); blocked.put('q', ROW(), 10.0)


class SpreadByHealth(unittest.IsolatedAsyncioTestCase):
    """F2: queries go to the engines that are answering, paced per engine, and wait briefly rather than fail when all rest."""
    async def test_an_engine_that_keeps_failing_gets_fewer_first_asks_than_one_that_answers(self):
        from free_buyer_sources import SearchState
        flaky = 'b'; first = []
        async def fetch(source, query):
            if not first or first[-1][0] != query: first.append((query, source))
            if source == flaky and len([1 for q, s in first if s == flaky]) % 2: raise TimeoutError('slow fixture')
            return ROW(query)
        state = SearchState(gap=0, sources=('a', 'b', 'c'))
        for i in range(60): await search_queries(['query %d' % i], fetch, state)
        firsts = [s for _, s in first]
        self.assertGreater(firsts.count('a'), firsts.count('b') + 3, firsts)
        self.assertGreater(firsts.count('b'), 0, 'it is still asked: it may have recovered')
        self.assertLess(state.snapshot()['sources']['b']['score'], state.snapshot()['sources']['a']['score'])

    async def test_each_engine_has_its_own_minimum_gap_with_jitter_and_another_engine_is_used_meanwhile(self):
        from free_buyer_sources import SearchState
        now = [0.0]; slept = []; asked = []
        async def sleep(s): slept.append(s); now[0] += s
        async def fetch(source, query): asked.append((source, now[0])); return ROW(query)
        state = SearchState(clock=lambda: now[0], sleep=sleep, gap=0, source_gap=4.0, jitter=2.0, rng=lambda: 0.5, sources=('a', 'b'))
        for i in range(4): await search_queries(['q%d' % i], fetch, state)
        self.assertEqual([s for s, _ in asked[:2]], ['a', 'b'], 'the second query goes to the other engine instead of waiting')
        self.assertEqual(slept[:1], [5.0], 'both paced: the third waits out the gap plus jitter (4 + 2 * 0.5)')
        for name in 'ab':
            times = [t for s, t in asked if s == name]
            self.assertTrue(all(b - a >= 5.0 for a, b in zip(times, times[1:])), (name, times))

    async def test_a_cooling_engine_is_never_waited_on_while_another_is_healthy(self):
        from free_buyer_sources import SearchState
        now = [0.0]; slept = []; asked = []
        async def sleep(s): slept.append(s); now[0] += s
        async def fetch(source, query):
            asked.append(source)
            if source == 'a': raise ValueError('source_unavailable')
            return ROW(query)
        state = SearchState(clock=lambda: now[0], sleep=sleep, gap=0, wait=8.0, sources=('a', 'b'))
        for i in range(5): await search_queries(['q%d' % i], fetch, state)
        self.assertEqual(asked.count('a'), 1); self.assertEqual(slept, [])

    async def test_when_all_rest_the_query_waits_for_the_soonest_one_within_the_bound(self):
        from free_buyer_sources import SearchState
        now = [0.0]; asked = []; up = [False]
        async def sleep(s): now[0] += s
        async def fetch(source, query):
            asked.append((source, now[0]))
            if not up[0]: raise ValueError('source_unavailable')
            return ROW(query)
        state = SearchState(clock=lambda: now[0], sleep=sleep, gap=0, wait=8.0, sources=('a', 'b'))
        await search_queries(['q1'], fetch, state)   # both refuse and rest for a minute
        up[0] = True; now[0] = 55.0; n = len(asked)
        got = await search_queries(['q2'], fetch, state)
        self.assertFalse(got['all_unavailable']); self.assertEqual(len(got['results']['q2']), 1)
        self.assertEqual(len(asked), n + 1); self.assertGreaterEqual(asked[-1][1], 60.0, 'asked once its rest was over, not before')

    async def test_the_wait_is_bounded_and_then_the_search_reports_unavailable(self):
        from free_buyer_sources import SearchState
        now = [0.0]; slept = []
        async def sleep(s): slept.append(s); now[0] += s
        async def fetch(source, query): raise ValueError('source_unavailable')
        state = SearchState(clock=lambda: now[0], sleep=sleep, gap=0, wait=8.0, sources=('a', 'b'))
        await search_queries(['q1'], fetch, state)
        now[0] = 1.0; slept.clear()
        got = await search_queries(['q2', 'q3'], fetch, state)
        self.assertTrue(got['all_unavailable'])
        self.assertLessEqual(sum(slept), 2 * 8.0 + 0.01); self.assertGreater(sum(slept), 0)

    async def test_queries_that_wait_are_answered_once_a_probe_brings_an_engine_back(self):
        from free_buyer_sources import SearchState
        now = [0.0]; asked = []; up = [False]
        async def sleep(s): now[0] += s; await asyncio.sleep(0)
        async def fetch(source, query):
            asked.append(source)
            if not up[0]: raise ValueError('source_unavailable')
            return ROW(query)
        state = SearchState(clock=lambda: now[0], sleep=sleep, gap=0, wait=8.0, sources=('a', 'b'))
        await search_queries(['q1'], fetch, state)
        up[0] = True; now[0] = 20.0
        got = await search_queries(['q2', 'q3', 'q4'], fetch, state)
        self.assertTrue(all(len(got['results'][q]) == 1 for q in ('q2', 'q3', 'q4')), got['results'])

    async def test_a_captcha_or_suspension_rests_the_engine_longer_than_a_plain_refusal(self):
        from free_buyer_sources import SearchState, SourceRefused
        self.assertEqual(str(SourceRefused('captcha')), 'source_unavailable')
        state = SearchState(clock=lambda: 0.0, sources=('a', 'b', 'c', 'd'))
        state.refused('a'); state.refused('b', 'captcha'); state.refused('c', 'rate')
        self.assertEqual(state.cooling['a'], 60.0); self.assertEqual(state.cooling['b'], 300.0); self.assertEqual(state.cooling['c'], 180.0)
        for _ in range(9): state.refused('b', 'captcha')
        self.assertEqual(state.cooling['b'], SearchState.BACKOFF_MAX, 'doubling stops at the cap')
        jittered = SearchState(clock=lambda: 0.0, spread=0.2, rng=lambda: 0.5, sources=('a',)); jittered.refused('a')
        self.assertAlmostEqual(jittered.cooling['a'], 66.0)

    async def test_three_slow_answers_in_a_row_rest_an_engine_and_one_does_not(self):
        from free_buyer_sources import SearchState
        async def fetch(source, query):
            if source == 'a': raise TimeoutError('slow fixture')
            return ROW(query)
        state = SearchState(clock=lambda: 0.0, gap=0, sources=('a', 'b'))
        await search_queries(['q0'], fetch, state); self.assertFalse(state.resting('a'))
        for i in range(1, 8): await search_queries(['q%d' % i], fetch, state)
        self.assertTrue(state.resting('a'))

    async def test_the_live_service_turns_pacing_waiting_and_the_file_cache_on(self):
        import tempfile, os
        from free_buyer_sources import SearchState
        with tempfile.TemporaryDirectory() as d:
            state = SearchState.live({'DAZL_SEARCH_CACHE_PATH': os.path.join(d, 'c.sqlite3'), 'DAZL_SEARCH_EXTRA_SOURCES': 'searxng-mojeek, nonsense'})
            self.assertGreater(state.source_gap, 0); self.assertGreater(state.jitter, 0); self.assertGreater(state.wait, 0); self.assertGreater(state.spread, 0)
            self.assertIsNotNone(state.store); self.assertEqual(state.sources, free_buyer_sources.SOURCES + ('searxng-mojeek',), 'only a known extra source is added')
            self.assertIsNone(SearchState.live({'DAZL_SEARCH_CACHE_PATH': 'off'}).store)
            self.assertEqual(SearchState.live({'DAZL_SEARCH_CACHE_PATH': 'off'}).sources, free_buyer_sources.SOURCES)


class MoreFreeEngines(unittest.IsolatedAsyncioTestCase):
    """F3: engines that answered from this server are asked too; one that is not loaded must not be answered by all the others."""
    def client(self, body, status=200, seen=None):
        import json
        class Response:
            @property
            def content(self): return self
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            async def iter_chunked(self, size): yield json.dumps(body).encode()
        Response.status = status
        class Client:
            def get(self, url, **kwargs):
                if seen is not None: seen.update(kwargs['params'])
                return Response()
        return Client()

    async def test_naver_is_a_source_and_mojeek_is_known_but_only_on_request(self):
        from free_buyer_sources import fetch_source, SOURCES, EXTRA_SOURCES
        self.assertIn('searxng-naver', SOURCES); self.assertNotIn('searxng-mojeek', SOURCES); self.assertIn('searxng-mojeek', EXTRA_SOURCES)
        for source, engine in (('searxng-naver', 'naver'), ('searxng-mojeek', 'mojeek')):
            seen = {}
            rows = await fetch_source(self.client({'results': [{'title': 'A', 'url': 'https://a.example/', 'content': 'a', 'engine': engine, 'engines': [engine]}]}, seen=seen), source, 'fixture', 'http://fixture.invalid')
            self.assertEqual(seen.get('engines'), engine); self.assertEqual(len(rows), 1)
            self.assertNotIn('key', ' '.join(seen).lower(), 'no API key is ever sent')

    async def test_an_engine_the_search_service_has_not_loaded_is_unavailable_not_answered_by_the_default_pool(self):
        from free_buyer_sources import fetch_source, SourceRefused
        body = {'results': [{'title': 'A', 'url': 'https://a.example/', 'content': 'a', 'engine': 'duckduckgo', 'engines': ['duckduckgo', 'brave']}]}
        with self.assertRaises(SourceRefused) as caught:
            await fetch_source(self.client(body), 'searxng-mojeek', 'fixture', 'http://fixture.invalid')
        self.assertEqual(caught.exception.reason, 'not_loaded')

    async def test_why_an_engine_refused_is_read_from_the_search_service(self):
        from free_buyer_sources import fetch_source, SourceRefused
        for text, reason in (('Suspended: CAPTCHA', 'captcha'), ('too many requests', 'rate'), ('Suspended: access denied', 'denied'), ('timeout', 'timeout')):
            with self.assertRaises(SourceRefused) as caught:
                await fetch_source(self.client({'results': [], 'unresponsive_engines': [['brave', text]]}), 'searxng', 'fixture', 'http://fixture.invalid')
            self.assertEqual(caught.exception.reason, reason, text)
        with self.assertRaises(SourceRefused) as caught:
            await fetch_source(self.client({}, status=429), 'duckduckgo', 'fixture', 'http://fixture.invalid')
        self.assertEqual(caught.exception.reason, 'rate')


class BridgeService(unittest.IsolatedAsyncioTestCase):
    async def test_the_service_reports_each_source_without_asking_an_engine(self):
        from aiohttp.test_utils import TestClient, TestServer
        from free_buyer_sources import SearchState
        import transport_launcher
        state = SearchState(clock=lambda: 0.0, gap=0); state.refused(free_buyer_sources.SOURCES[0], 'captcha')
        async with TestClient(TestServer(transport_launcher.search_app('http://fixture.invalid', state=state))) as client:
            body = await (await client.get('/stats')).json()
        first = body['sources'][free_buyer_sources.SOURCES[0]]
        self.assertEqual(first['resting_for'], 300.0); self.assertEqual(first['last_refusal'], 'captcha')
        self.assertEqual(body['sources'][free_buyer_sources.SOURCES[1]]['resting_for'], 0)
        self.assertIn('cache', body)
