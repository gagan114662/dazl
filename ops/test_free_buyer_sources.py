import asyncio
import unittest
import free_buyer_sources
from free_buyer_sources import search_queries

class FreeSourceFallback(unittest.IsolatedAsyncioTestCase):
    async def test_partial_outage_keeps_hits_and_reports_only_counts(self):
        import json
        state = free_buyer_sources.SearchState(gap=0)
        row = {'title': 'Private fixture', 'url': 'https://example.org/private', 'snippet': 'private'}
        state.remember('answered', [row])
        async def fetch(source, query):
            if query == 'empty': return []
            raise TimeoutError('private upstream detail')
        with self.assertLogs(free_buyer_sources.__name__, level='WARNING') as logs:
            result = await search_queries(['answered', 'empty', 'private query', 'private query'], fetch, state)
        self.assertFalse(result['all_unavailable'])
        self.assertEqual(result['results']['answered'], [row])
        self.assertEqual([json.loads(r.getMessage()) for r in logs.records], [{
            'type': 'buyer_search_source_failures', 'queries': 3, 'unanswered': 1,
            'timeouts': len(free_buyer_sources.SOURCES), 'refusals': 0, 'other_errors': 0,
            'attempts': 2 * len(free_buyer_sources.SOURCES),
        }])

    async def test_refusals_and_cooldown_are_distinguishable_from_an_empty_answer(self):
        import json
        now = [1]
        state = free_buyer_sources.SearchState(clock=lambda: now[0], gap=0)
        async def refuse(source, query): raise ValueError('source_unavailable')
        async def empty(source, query): return []
        with self.assertLogs(free_buyer_sources.__name__, level='WARNING') as logs:
            await search_queries(['empty'], empty)
            for instant in (1, 16, 17):
                now[0] = instant
                self.assertTrue((await search_queries(['private'], refuse, state))['all_unavailable'])
        events = [json.loads(r.getMessage()) for r in logs.records]
        self.assertEqual([e['refusals'] for e in events], [len(free_buyer_sources.SOURCES), 1, 0])
        self.assertEqual([e['attempts'] for e in events], [len(free_buyer_sources.SOURCES), 1, 0])
        self.assertTrue(all(e['unanswered'] == 1 for e in events))

    async def test_recovered_timeout_is_not_an_unanswered_query(self):
        import json
        calls = []
        async def fetch(source, query):
            calls.append(source)
            if len(calls) == 1: raise TimeoutError('private error details')
            return [{'title': 'Example offices', 'url': 'https://offices.example/private', 'snippet': 'offices'}]
        with self.assertLogs(free_buyer_sources.__name__, level='WARNING') as logs:
            result = await search_queries(['example offices'], fetch)
        self.assertFalse(result['all_unavailable'])
        self.assertTrue(result['results']['example offices'])
        self.assertEqual([json.loads(r.getMessage()) for r in logs.records], [{
            'type': 'buyer_search_source_failures', 'queries': 1, 'unanswered': 0,
            'timeouts': 1, 'refusals': 0, 'other_errors': 0, 'attempts': 2,
        }])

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
        await search_queries(['q'], fetch, state); now[0] = 1801.0; await search_queries(['q'], fetch, state)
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

    async def test_yahoo_answers_when_every_other_engine_refuses_and_its_unrelated_pages_are_still_dropped(self):
        import json
        from free_buyer_sources import fetch_source, SearchState
        asked = []
        def client_with(rows):
            class Response:
                status = 200
                def __init__(self, body): self.body = body
                @property
                def content(self): return self
                async def __aenter__(self): return self
                async def __aexit__(self, *args): pass
                async def iter_chunked(self, size): yield json.dumps(self.body).encode()
            class Client:
                def get(self, url, params):
                    engine = params.get('engines', 'direct'); asked.append((engine, params.get('language')))
                    if engine == 'yahoo': return Response({'results': rows})
                    if engine == 'direct': return Response({})
                    return Response({'results': [], 'unresponsive_engines': [[engine, 'CAPTCHA']]})
            return Client()
        query = 'dental clinic Fixtureville'
        async def run(rows):
            asked.clear(); client = client_with(rows)
            return await search_queries([query], lambda s, q: fetch_source(client, s, q, 'http://fixture.invalid', 'en-CA'), SearchState(gap=0), 'en-CA')
        out = await run([{'title': 'Dental clinic in Fixtureville', 'url': 'https://clinic.example/', 'content': 'Dental clinic'}])
        self.assertFalse(out['all_unavailable'])
        self.assertEqual(out['sources'][query], 'searxng-yahoo')
        self.assertEqual([r['url'] for r in out['results'][query]], ['https://clinic.example/'])
        self.assertEqual([l for e, l in asked if e == 'yahoo'], ['en-CA'], 'asked once, in the country of the search')
        junk = await run([{'title': 'Weather today', 'url': 'https://weather.example/', 'content': 'Rain'}])
        self.assertEqual(junk['results'][query], [], 'unrelated pages are never passed on as an answer')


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
        # each query starts one source further along; ask until the empty source has been tried three times
        for i in range(len(SOURCES) * 3): await search_queries(['offices fixtureville %d' % i], fetch, state)
        self.assertEqual(calls.count(SOURCES[0]), 3, 'three empty answers, then it rests')
        self.assertTrue(state.resting(SOURCES[0]))
        self.assertFalse(state.resting(SOURCES[1]))


class SearchLocale(unittest.IsolatedAsyncioTestCase):
    """A search for a place asks the engines in that place's language and country, so local pages come back."""
    def client(self, seen, body=b'{"results":[]}'):
        class Response:
            status=200
            @property
            def content(self): return self
            async def __aenter__(self): return self
            async def __aexit__(self,*args): pass
            async def iter_chunked(self,size): yield body
        class Client:
            def get(self,url,**kwargs):
                seen.append((url,kwargs['params'])); return Response()
        return Client()

    async def test_searxng_is_asked_in_the_locale_and_in_english_without_one(self):
        from free_buyer_sources import fetch_source
        seen=[]
        await fetch_source(self.client(seen),'searxng','hydraulik Kraków','http://fixture.invalid','pl-PL')
        await fetch_source(self.client(seen),'searxng','plumbers Toronto','http://fixture.invalid')
        self.assertEqual([p['language'] for _,p in seen],['pl-PL','en'])

    async def test_duckduckgo_gets_its_own_region_code(self):
        from free_buyer_sources import fetch_source
        seen=[]
        page=b'<a class="result__a" href="https://hydraulik.example.pl/">Hydraulik</a>'
        await fetch_source(self.client(seen,page),'duckduckgo','hydraulik Kraków','http://fixture.invalid','pl-PL')
        await fetch_source(self.client(seen,page),'duckduckgo','plumbers London','http://fixture.invalid','en-GB')
        await fetch_source(self.client(seen,page),'duckduckgo','plumbers Toronto','http://fixture.invalid')
        self.assertEqual([p.get('kl') for _,p in seen],['pl-pl','uk-en',None])
        from free_buyer_sources import ddg_region
        self.assertEqual([ddg_region(l) for l in ['zh-TW','zh-HK','sl-SI','pt-BR']],['tw-tzh','hk-tzh','sl-sl','br-pt'])

    async def test_a_malformed_locale_is_never_sent(self):
        from free_buyer_sources import fetch_source
        seen=[]
        await fetch_source(self.client(seen),'searxng','q','http://fixture.invalid','pl&engines=bing')
        self.assertEqual(seen[0][1]['language'],'en')

    async def test_the_same_words_for_another_country_are_asked_again(self):
        from free_buyer_sources import SearchState
        state=SearchState(gap=0);asked=[]
        def fetcher(locale):
            async def fetch(source, query):
                asked.append(locale)
                return [{'title':'Hydraulik Kraków','url':'https://a.example.pl/','snippet':'hydraulik Kraków'}]
            return fetch
        await search_queries(['hydraulik Kraków'], fetcher('pl-PL'), state, 'pl-PL')
        await search_queries(['hydraulik Kraków'], fetcher('pl-PL'), state, 'pl-PL')
        await search_queries(['hydraulik Kraków'], fetcher(None), state)
        self.assertEqual(asked,['pl-PL',None],'a cached answer is reused only for the same locale')


class SearchAppLocale(unittest.IsolatedAsyncioTestCase):
    async def test_the_app_refuses_a_bad_locale_and_passes_a_good_one_on(self):
        from aiohttp.test_utils import TestServer, TestClient
        import transport_launcher, free_buyer_sources
        passed=[]
        async def fake_fetch(client, source, query, upstream, locale=None):
            passed.append(locale); return [{'title':query,'url':'https://a.example.pl/','snippet':query}]
        original=transport_launcher.fetch_source
        transport_launcher.fetch_source=fake_fetch
        try:
            async with TestClient(TestServer(transport_launcher.search_app('http://fixture.invalid'))) as client:
                bad=await client.post('/search',json={'queries':['hydraulik Kraków'],'locale':'polish'})
                self.assertEqual(bad.status,400)
                self.assertEqual((await bad.json())['error'],'invalid_locale')
                good=await client.post('/search',json={'queries':['hydraulik Kraków'],'locale':'pl-PL'})
                self.assertEqual(good.status,200)
                plain=await client.post('/search',json={'queries':['plumbers Toronto']})
                self.assertEqual(plain.status,200)
        finally:
            transport_launcher.fetch_source=original
        self.assertEqual(passed,['pl-PL',None])
