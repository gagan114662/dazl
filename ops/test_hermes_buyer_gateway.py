import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location('buyer_gateway', Path(__file__).with_name('hermes_buyer_gateway.py'))
assert spec is not None and spec.loader is not None
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)

class BoundedCompletion(unittest.TestCase):
    def fixture(self, reply_error=False):
        calls = []
        def resolve(**kw):
            calls.append(('resolve', kw))
            return {'provider': 'anthropic', 'api_mode': 'anthropic_messages', 'api_key': 'fixture-only', 'base_url': 'https://api.anthropic.com'}
        def create(**kw):
            calls.append(('create', kw))
            if reply_error:
                raise TimeoutError('fixture timeout')
            return SimpleNamespace(model='claude-sonnet-4-6', content=[SimpleNamespace(type='text', text='[]')], usage=SimpleNamespace(model_dump=lambda: {'input_tokens': 100, 'output_tokens': 20}))
        def build(*args, **kw):
            calls.append(('build', kw))
            return SimpleNamespace(messages=SimpleNamespace(create=create), close=lambda: None)
        def kwargs_for(**kw):
            return {k: kw[k] for k in ('model', 'messages', 'max_tokens')}
        return calls, {'resolve': resolve, 'build': build, 'kwargs_for': kwargs_for}

    def test_the_standing_opening_of_a_prompt_is_marked_for_the_cache_and_the_text_sent_is_unchanged(self):
        calls, deps = self.fixture()
        prompt = 'Standing instructions. ' * 20 + 'BUYER: fixture'
        cut = prompt.index('BUYER: ')
        gateway.complete_once({'prompt': prompt, 'cache_prefix_chars': cut}, **deps)
        content = [kw for name, kw in calls if name == 'create'][0]['messages'][0]['content']
        self.assertEqual(''.join(b['text'] for b in content), prompt)
        self.assertEqual(content[0]['cache_control'], {'type': 'ephemeral'})
        self.assertNotIn('cache_control', content[1])
        for bad in (0, -1, len(prompt), True, '5'):
            with self.assertRaises(ValueError):
                gateway.complete_once({'prompt': prompt, 'cache_prefix_chars': bad}, **deps)
        calls.clear()
        gateway.complete_once({'prompt': prompt}, **deps)
        self.assertEqual([kw for name, kw in calls if name == 'create'][0]['messages'][0]['content'], prompt)

    def test_exactly_one_bounded_native_call_returns_real_receipt(self):
        calls, deps = self.fixture()
        out = gateway.complete_once({'prompt': 'Fixture research only', 'max_tokens': 1024, 'model': 'claude-sonnet-4-6'}, **deps)
        sent = [kw for name, kw in calls if name == 'create']
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0]['max_tokens'], 1024)
        self.assertNotIn('tools', sent[0])
        self.assertEqual(out.get('model'), 'claude-sonnet-4-6')
        self.assertEqual(out.get('usage'), {'input_tokens': 100, 'output_tokens': 20})

    def test_invalid_budget_or_extra_tool_input_never_resolves_or_dispatches(self):
        for extra in ({'max_tokens': 4097}, {'max_tokens': 0}, {'max_tokens': True}, {'tools': ['web_search']}, {'model': 'unpriced-model'}, {'prompt': 'x' * 32001}, {'response_kind': 'unknown'}, {'response_kind': []}):
            calls, deps = self.fixture()
            with self.assertRaises(ValueError):
                gateway.complete_once({'prompt': 'fixture', 'max_tokens': 1024, 'model': 'claude-sonnet-4-6', **extra}, **deps)
            self.assertEqual(calls, [])

    def test_buyer_schema_is_enforced_by_native_provider_without_tools_or_retry(self):
        calls, deps = self.fixture()
        gateway.complete_once({'prompt': 'Fixture only', 'response_kind': 'buyer_candidates'}, **deps)
        sent = [kw for name, kw in calls if name == 'create']
        self.assertEqual(len(sent), 1)
        fmt = sent[0].get('output_config', {}).get('format', {})
        self.assertEqual(fmt.get('type'), 'json_schema')
        self.assertFalse(fmt['schema']['additionalProperties'])
        item = fmt['schema']['properties']['candidates']['items']
        self.assertEqual(item['properties']['buyer_fit']['type'], 'boolean')
        self.assertIn('is_competitor', item['required'])
        self.assertIn('competitive_relation', item['required'])
        self.assertEqual(item['properties']['competitive_relation']['enum'], ['end_buyer', 'same_category', 'close_substitute', 'unknown'])
        self.assertNotIn('tools', sent[0])

    def test_research_agent_has_an_enforced_action_and_record_schema(self):
        import json
        calls, deps = self.fixture()
        gateway.complete_once({'prompt': 'Fixture agent turn', 'response_kind': 'buyer_research_turn'}, **deps)
        sent = [kw for name, kw in calls if name == 'create'][0]
        schema = sent['output_config']['format']['schema']
        self.assertEqual(schema['properties']['action']['enum'], ['search', 'read', 'mx', 'finish'])
        self.assertIn('evidence_quote', schema['properties']['record']['properties'])
        self.assertLessEqual(len(json.dumps(schema).encode()), gateway.SCHEMA_MAX_BYTES)

    def test_request_posts_and_the_buyer_kind_are_schema_enforced(self):
        import json
        SCHEMAS, SCHEMA_MAX_BYTES = gateway.SCHEMAS, gateway.SCHEMA_MAX_BYTES
        plan = SCHEMAS['buyer_plan']
        self.assertEqual(plan['properties']['buyer_kind']['enum'], ['organisations', 'individuals', 'both'])
        self.assertIn('request_queries', plan['required'])
        post = SCHEMAS['buyer_requests']['properties']['posts']['items']
        self.assertEqual(post['properties']['role']['enum'], ['person_requesting', 'different_need', 'seller_advertising', 'business_hiring_staff', 'other'])
        self.assertEqual(set(post['required']), {'poster', 'quote', 'post_url', 'date_printed', 'place', 'needed_on_printed', 'role', 'reply_contact'})
        self.assertFalse(post['additionalProperties'])
        self.assertIn('directory_or_list', SCHEMAS['buyer_candidates']['properties']['candidates']['items']['properties']['entity']['enum'])
        venue = SCHEMAS['buyer_plan']['properties']['venues']['items']
        self.assertEqual(set(venue['required']), {'name', 'domain', 'kind', 'search_query', 'listing_url'})
        for schema in SCHEMAS.values():
            self.assertLessEqual(len(json.dumps(schema).encode('utf-8')), SCHEMA_MAX_BYTES)

    def test_roles_and_map_tags_are_small_closed_answers(self):
        SCHEMAS = gateway.SCHEMAS
        self.assertEqual(SCHEMAS['buyer_roles'], {'type': 'object', 'properties': {'roles': {'type': 'array', 'items': {'type': 'string'}}}, 'required': ['roles'], 'additionalProperties': False})
        tags = SCHEMAS['buyer_map_tags']
        self.assertEqual(tags['required'], ['tags'])
        self.assertFalse(tags['additionalProperties'])
        self.assertEqual(tags['properties']['tags'], {'type': 'array', 'items': {'type': 'array', 'items': {'type': 'string'}}})
        person = SCHEMAS['buyer_page_people']['properties']['people']['items']
        self.assertEqual(person['required'], ['name', 'title'])
        self.assertFalse(person['additionalProperties'])
        self.assertEqual(SCHEMAS['buyer_people_links']['properties']['links'], {'type': 'array', 'items': {'type': 'integer'}})
        calls, deps = self.fixture()
        for kind in ('buyer_roles', 'buyer_map_tags', 'buyer_page_people', 'buyer_people_links'):
            gateway.complete_once({'prompt': 'Fixture only', 'response_kind': kind}, **deps)
            self.assertEqual([kw for name, kw in calls if name == 'create'][-1]['output_config']['format'], {'type': 'json_schema', 'schema': SCHEMAS[kind]})

    def test_the_plan_can_be_asked_as_two_questions_and_a_research_record_places_the_organisation(self):
        SCHEMAS = gateway.SCHEMAS
        self.assertEqual(set(SCHEMAS['buyer_company_plan']['required']), (set(SCHEMAS['buyer_plan']['required']) - {'venues'}) | {'rival_types'})
        self.assertEqual(SCHEMAS['buyer_venues']['required'], ['venues'])
        self.assertEqual(SCHEMAS['buyer_venues']['properties']['venues'], SCHEMAS['buyer_plan']['properties']['venues'])
        record = SCHEMAS['buyer_research_turn']['properties']['record']
        self.assertIn('located_in', record['required'])
        self.assertIn('area', record['required'])

    def test_native_gateway_refuses_api_key_auth_before_client_creation(self):
        import sys
        from unittest.mock import patch
        fake_runtime = SimpleNamespace(resolve_runtime_provider=lambda **kw: {'provider': 'anthropic', 'api_mode': 'anthropic_messages', 'api_key': 'fixture-api-key', 'base_url': 'https://api.anthropic.com'})
        fake_adapter = SimpleNamespace(anthropic_route_is_oauth=lambda *a, **kw: False, build_anthropic_client=lambda *a, **kw: self.fail('API-key completion must not be dispatched'), build_anthropic_kwargs=lambda **kw: kw)
        with patch.dict(sys.modules, {'hermes_cli.runtime_provider': fake_runtime, 'agent.anthropic_adapter': fake_adapter}):
            with self.assertRaisesRegex(ValueError, 'subscription_auth_required'):
                gateway.native_complete({'prompt': 'Fixture only'})

    def test_uncertain_transport_is_never_retried(self):
        calls, deps = self.fixture(reply_error=True)
        with self.assertRaises(TimeoutError):
            gateway.complete_once({'prompt': 'fixture', 'max_tokens': 1024, 'model': 'claude-sonnet-4-6'}, **deps)
        self.assertEqual(len([x for x in calls if x[0] == 'create']), 1)

class ResearchModel(unittest.TestCase):
    """The research model thinks before it answers: the transport turns thinking on at the effort asked, and sizes the answer,
    the wait and the prompt for that model only."""
    def fixture(self, adapter_thinks=None):
        calls = []
        def resolve(**kw):
            calls.append(('resolve', kw))
            return {'provider': 'anthropic', 'api_mode': 'anthropic_messages', 'api_key': 'fixture-only', 'base_url': 'https://api.anthropic.com'}
        def create(**kw):
            calls.append(('create', kw))
            return SimpleNamespace(model=kw['model'], content=[SimpleNamespace(type='thinking', thinking='fixture'), SimpleNamespace(type='text', text='{}')], usage=SimpleNamespace(model_dump=lambda: {'input_tokens': 100, 'output_tokens': 20}), stop_reason='end_turn')
        def build(*args, **kw):
            calls.append(('build', kw))
            return SimpleNamespace(messages=SimpleNamespace(create=create), close=lambda: None)
        def kwargs_for(**kw):
            calls.append(('kwargs_for', kw))
            out = {k: kw[k] for k in ('model', 'messages', 'max_tokens')}
            # What the native adapter does for a model that thinks: adaptive thinking, with the effort beside the answer format.
            thinks = bool(kw.get('reasoning_config')) if adapter_thinks is None else adapter_thinks
            if thinks:
                out['thinking'] = {'type': 'adaptive', 'display': 'summarized'}
                out['output_config'] = {'effort': (kw.get('reasoning_config') or {}).get('effort', 'high')}
            return out
        return calls, {'resolve': resolve, 'build': build, 'kwargs_for': kwargs_for}

    def named(self, calls, name):
        return [kw for n, kw in calls if n == name]

    def test_the_research_model_thinks_at_the_effort_asked_with_an_answer_and_a_wait_sized_for_it(self):
        calls, deps = self.fixture()
        out = gateway.complete_once({'prompt': 'Fixture research only', 'model': gateway.RESEARCH_MODEL, 'effort': 'medium', 'max_tokens': 12000}, **deps)
        self.assertEqual(self.named(calls, 'kwargs_for')[0]['reasoning_config'], {'enabled': True, 'effort': 'medium'})
        sent = self.named(calls, 'create')
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0]['thinking']['type'], 'adaptive')
        self.assertEqual(sent[0]['output_config']['effort'], 'medium')
        self.assertEqual(sent[0]['max_tokens'], 12000)
        self.assertNotIn('tools', sent[0])
        # Only the words of the answer come back: what the model thought is not part of it.
        self.assertEqual(out['response'], '{}')
        self.assertGreater(self.named(calls, 'build')[0]['timeout'], 90)
        self.assertEqual(self.named(calls, 'build')[0]['timeout'], gateway.timeout_for(gateway.RESEARCH_MODEL, 12000))

    def test_the_research_model_with_no_effort_named_thinks_at_the_default_effort_and_its_default_answer_length(self):
        calls, deps = self.fixture()
        gateway.complete_once({'prompt': 'Fixture research only', 'model': gateway.RESEARCH_MODEL}, **deps)
        self.assertEqual(self.named(calls, 'kwargs_for')[0]['reasoning_config'], {'enabled': True, 'effort': gateway.DEFAULT_EFFORT})
        self.assertIn(gateway.DEFAULT_EFFORT, gateway.EFFORTS)
        self.assertEqual(self.named(calls, 'create')[0]['max_tokens'], gateway.LIMITS[gateway.RESEARCH_MODEL]['default_tokens'])

    def test_an_effort_off_the_list_or_for_a_model_that_does_not_think_is_refused_before_anything_is_resolved(self):
        for payload in ({'model': gateway.RESEARCH_MODEL, 'effort': 'extreme'}, {'model': gateway.RESEARCH_MODEL, 'effort': 3}, {'model': gateway.RESEARCH_MODEL, 'effort': ''},
                        {'model': gateway.MODEL, 'effort': 'high'}, {'effort': 'low'}, {'model': 'claude-haiku-4-5', 'effort': 'high'}):
            calls, deps = self.fixture()
            with self.assertRaises(ValueError):
                gateway.complete_once({'prompt': 'fixture', **payload}, **deps)
            self.assertEqual(calls, [])

    def test_the_answer_length_and_the_prompt_length_follow_the_model(self):
        research = gateway.LIMITS[gateway.RESEARCH_MODEL]
        self.assertGreater(research['max_tokens'], gateway.MAX_TOKENS)
        self.assertGreater(research['prompt_bytes'], 32000)
        calls, deps = self.fixture()
        gateway.complete_once({'prompt': 'x' * 32001, 'model': gateway.RESEARCH_MODEL, 'effort': 'high', 'max_tokens': research['max_tokens']}, **deps)
        self.assertEqual(len(self.named(calls, 'create')), 1)
        for bad in ({'model': gateway.RESEARCH_MODEL, 'max_tokens': research['max_tokens'] + 1}, {'model': gateway.RESEARCH_MODEL, 'prompt': 'x' * (research['prompt_bytes'] + 1)},
                    {'model': gateway.MODEL, 'max_tokens': gateway.MAX_TOKENS + 1}, {'model': gateway.MODEL, 'prompt': 'x' * 32001}, {'model': 'claude-haiku-4-5', 'max_tokens': 12000}):
            calls, deps = self.fixture()
            with self.assertRaises(ValueError):
                gateway.complete_once({'prompt': 'fixture', **bad}, **deps)
            self.assertEqual(calls, [])
        # The wait grows with the answer asked for, and a call that does not think keeps the wait it always had.
        self.assertEqual(gateway.timeout_for(gateway.MODEL, gateway.MAX_TOKENS), 90)
        self.assertLess(gateway.timeout_for(gateway.RESEARCH_MODEL, 2000), gateway.timeout_for(gateway.RESEARCH_MODEL, research['max_tokens']))
        self.assertLessEqual(gateway.timeout_for(gateway.RESEARCH_MODEL, research['max_tokens']), 600)

    def test_thinking_is_sent_exactly_when_the_model_asked_for_is_one_that_thinks(self):
        # The adapter adds thinking to a call that did not ask for it: refused, as before.
        calls, deps = self.fixture(adapter_thinks=True)
        with self.assertRaisesRegex(ValueError, 'unbounded_completion'):
            gateway.complete_once({'prompt': 'fixture', 'model': gateway.MODEL}, **deps)
        self.assertEqual(self.named(calls, 'create'), [])
        # ...and a research call the adapter would send without thinking is refused too: the effort asked for would not be the effort used.
        calls, deps = self.fixture(adapter_thinks=False)
        with self.assertRaisesRegex(ValueError, 'unbounded_completion'):
            gateway.complete_once({'prompt': 'fixture', 'model': gateway.RESEARCH_MODEL, 'effort': 'high'}, **deps)
        self.assertEqual(self.named(calls, 'create'), [])

    def test_a_structured_answer_and_thinking_are_asked_for_together(self):
        import json
        calls, deps = self.fixture()
        gateway.complete_once({'prompt': 'Fixture agent turn', 'model': gateway.RESEARCH_MODEL, 'effort': 'high', 'response_kind': 'company_agent_turn'}, **deps)
        sent = self.named(calls, 'create')[0]
        self.assertEqual(sent['output_config']['effort'], 'high')
        schema = sent['output_config']['format']['schema']
        self.assertEqual(sent['output_config']['format']['type'], 'json_schema')
        self.assertEqual(schema['properties']['action']['enum'], ['search', 'read', 'finish'])
        self.assertEqual(set(schema['required']), {'note', 'action', 'queries', 'time_range', 'urls', 'part', 'record'})
        record = schema['properties']['record']
        self.assertEqual(record['type'], ['object', 'null'])
        for key in ('competitive_relation', 'area', 'located_in', 'domain', 'evidence_url', 'evidence_quote', 'person', 'title', 'person_source_url', 'email', 'email_source_url', 'linkedin_url', 'reason', 'reason_quote', 'reason_source_url', 'reason_date'):
            self.assertIn(key, record['required'])
        self.assertFalse(record['additionalProperties'])
        self.assertLessEqual(len(json.dumps(schema).encode()), gateway.SCHEMA_MAX_BYTES)

    def test_a_growing_prompt_is_cut_at_the_same_places_every_turn_so_the_part_already_sent_is_kept_by_the_provider(self):
        calls, deps = self.fixture()
        prompt = 'Standing instructions. ' * 10 + 'TURN ONE. ' * 5 + 'TURN TWO. ' * 5 + 'What now?'
        first, second = prompt.index('TURN ONE'), prompt.index('TURN TWO')
        last = prompt.index('What now?')
        gateway.complete_once({'prompt': prompt, 'model': gateway.RESEARCH_MODEL, 'cache_breaks': [first, second, last]}, **deps)
        content = self.named(calls, 'create')[0]['messages'][0]['content']
        self.assertEqual([b['text'] for b in content], [prompt[:first], prompt[first:second], prompt[second:last], prompt[last:]])
        self.assertEqual(''.join(b['text'] for b in content), prompt)
        # Marked: the standing opening (the same for every agent of a search) and everything up to the newest cut (what the next turn repeats).
        self.assertEqual([i for i, b in enumerate(content) if b.get('cache_control') == {'type': 'ephemeral'}], [0, 2])
        calls.clear()
        gateway.complete_once({'prompt': prompt, 'model': gateway.RESEARCH_MODEL, 'cache_breaks': [first]}, **deps)
        content = self.named(calls, 'create')[0]['messages'][0]['content']
        self.assertEqual([i for i, b in enumerate(content) if 'cache_control' in b], [0])
        for bad in ([], [0], [first, first], [second, first], [len(prompt)], [first, len(prompt) + 5], [1.5], ['7'], [True], 'x', list(range(1, 70))):
            calls, deps = self.fixture()
            with self.assertRaises(ValueError):
                gateway.complete_once({'prompt': prompt, 'model': gateway.RESEARCH_MODEL, 'cache_breaks': bad}, **deps)
            self.assertEqual(calls, [])
        calls, deps = self.fixture()
        with self.assertRaises(ValueError):
            gateway.complete_once({'prompt': prompt, 'model': gateway.RESEARCH_MODEL, 'cache_breaks': [first], 'cache_prefix_chars': first}, **deps)
        self.assertEqual(calls, [])

class AuthenticatedGateway(unittest.IsolatedAsyncioTestCase):
    async def test_real_http_auth_precedes_dispatch_and_reports_bounded_contract(self):
        from aiohttp.test_utils import TestClient, TestServer
        calls = []
        def complete(payload):
            calls.append(payload)
            return {'response': '[]', 'model': gateway.MODEL, 'usage': {'input_tokens': 100, 'output_tokens': 20}}
        client = TestClient(TestServer(gateway.create_app('fixture-service-token', complete)))
        await client.start_server()
        try:
            unauthenticated = await client.post('/api/hermes/analyze', json={'prompt': 'fixture'})
            self.assertEqual(unauthenticated.status, 401)
            self.assertEqual(calls, [])
            headers = {'Authorization': 'Bearer fixture-service-token'}
            health = await client.get('/health', headers=headers)
            self.assertEqual(health.status, 200)
            contract = await health.json()
            self.assertEqual(contract.get('completion_contract'), 'single-anthropic-v1')
            self.assertEqual(contract.get('tool_calls'), False)
            self.assertEqual(contract.get('retries'), 0)
            self.assertIs(contract.get('subscription_auth'), False)
            result = await client.post('/api/hermes/analyze', headers=headers, json={'prompt': 'fixture', 'model': gateway.MODEL, 'max_tokens': 1024})
            self.assertEqual(result.status, 200)
            self.assertEqual((await result.json()).get('model'), gateway.MODEL)
            self.assertEqual(len(calls), 1)
        finally:
            await client.close()

class ProviderLimits(unittest.IsolatedAsyncioTestCase):
    async def answer(self, error):
        from aiohttp.test_utils import TestClient, TestServer
        def complete(payload):
            raise error
        client = TestClient(TestServer(gateway.create_app('fixture-service-token', complete)))
        await client.start_server()
        try:
            response = await client.post('/api/hermes/analyze', headers={'Authorization': 'Bearer fixture-service-token'}, json={'prompt': 'fixture'})
            return response.status, await response.json()
        finally:
            await client.close()

    async def test_a_rate_limit_or_an_overloaded_provider_is_passed_back_as_what_it_is_with_the_wait_the_provider_named(self):
        class Limited(Exception):
            status_code = 429
            response = SimpleNamespace(headers={'retry-after': '17'})
        status, body = await self.answer(Limited())
        self.assertEqual((status, body), (429, {'error': 'completion_unavailable', 'provider_status': 429, 'retry_after_s': 17.0}))
        class Overloaded(Exception):
            status_code = 529
        status, body = await self.answer(Overloaded())
        self.assertEqual((status, body), (529, {'error': 'completion_unavailable', 'provider_status': 529, 'retry_after_s': None}))

    async def test_any_other_failure_stays_an_unavailable_completion_and_a_wait_that_is_not_a_number_is_not_passed_on(self):
        class Broken(Exception):
            status_code = 500
            response = SimpleNamespace(headers={'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT'})
        status, body = await self.answer(Broken())
        self.assertEqual((status, body), (502, {'error': 'completion_unavailable', 'provider_status': 500, 'retry_after_s': None}))
        status, body = await self.answer(TimeoutError('fixture timeout'))
        self.assertEqual((status, body), (502, {'error': 'completion_unavailable', 'provider_status': None, 'retry_after_s': None}))
        class Absurd(Exception):
            status_code = 429
            response = SimpleNamespace(headers={'retry-after': '-4'})
        self.assertEqual((await self.answer(Absurd()))[1]['retry_after_s'], None)
        status, body = await self.answer(ValueError('invalid_prompt'))
        self.assertEqual((status, body), (400, {'error': 'invalid_completion'}))

    async def test_the_contract_names_the_research_model_its_efforts_and_its_limits(self):
        from aiohttp.test_utils import TestClient, TestServer
        client = TestClient(TestServer(gateway.create_app('fixture-service-token', lambda payload: {'response': '{}'})))
        await client.start_server()
        try:
            contract = await (await client.get('/health', headers={'Authorization': 'Bearer fixture-service-token'})).json()
        finally:
            await client.close()
        # What the search's other steps check is unchanged.
        self.assertEqual((contract['model'], contract['max_tokens'], contract['tool_calls'], contract['retries'], contract['structured_outputs'], contract['schema_max_bytes']), (gateway.MODEL, 4096, False, 0, True, 4096))
        self.assertIn(gateway.RESEARCH_MODEL, contract['models'])
        research = contract['research']
        self.assertEqual(research['model'], gateway.RESEARCH_MODEL)
        self.assertEqual(research['efforts'], list(gateway.EFFORTS))
        self.assertEqual(research['max_tokens'], gateway.LIMITS[gateway.RESEARCH_MODEL]['max_tokens'])
        self.assertEqual(research['prompt_max_bytes'], gateway.LIMITS[gateway.RESEARCH_MODEL]['prompt_bytes'])
        self.assertIs(research['structured_outputs'], True)
        self.assertEqual(contract['concurrency'], 8)


class ConcurrentResearch(unittest.IsolatedAsyncioTestCase):
    async def test_eight_authenticated_research_agents_are_not_rejected_as_busy(self):
        import asyncio, threading
        from aiohttp.test_utils import TestClient, TestServer
        entered = 0
        lock, release, all_entered = threading.Lock(), threading.Event(), threading.Event()
        def complete(payload):
            nonlocal entered
            with lock:
                entered += 1
                if entered >= 8:
                    all_entered.set()
            release.wait(2)
            return {'response': '{}', 'model': gateway.MODEL, 'usage': {'input_tokens': 100, 'output_tokens': 20}}
        client = TestClient(TestServer(gateway.create_app('fixture-service-token', complete)))
        await client.start_server()
        async def send():
            return await client.post('/api/hermes/analyze', headers={'Authorization': 'Bearer fixture-service-token'}, json={'prompt': 'Fixture research only'})
        tasks = [asyncio.create_task(send()) for _ in range(8)]
        try:
            self.assertTrue(await asyncio.to_thread(all_entered.wait, 0.3), 'eight research agents must reach the native provider concurrently')
            ninth = asyncio.create_task(send())
            tasks.append(ninth)
            await asyncio.sleep(0.02)
            self.assertFalse(ninth.done(), 'discovery beside eight agents must wait instead of receiving a poisoning 429')
        finally:
            release.set()
            responses = await asyncio.gather(*tasks)
            await client.close()
        self.assertEqual([r.status for r in responses], [200] * 9)

class ConfiguredConcurrency(unittest.IsolatedAsyncioTestCase):
    async def held(self, limit, senders, env=None):
        """Starts `senders` calls against a gateway whose limit is `limit` (None: from the environment) and returns how many
        reached the provider at once."""
        import asyncio, os, threading
        from unittest.mock import patch
        from aiohttp.test_utils import TestClient, TestServer
        inside = 0
        peak = 0
        lock, release = threading.Lock(), threading.Event()
        def complete(payload):
            nonlocal inside, peak
            with lock:
                inside += 1
                peak = max(peak, inside)
            release.wait(2)
            with lock:
                inside -= 1
            return {'response': '{}', 'model': gateway.MODEL, 'usage': {'input_tokens': 1, 'output_tokens': 1}}
        with patch.dict(os.environ, env or {}, clear=False):
            app = gateway.create_app('fixture-service-token', complete) if limit is None else gateway.create_app('fixture-service-token', complete, concurrency=limit)
        client = TestClient(TestServer(app))
        await client.start_server()
        async def send():
            return await client.post('/api/hermes/analyze', headers={'Authorization': 'Bearer fixture-service-token'}, json={'prompt': 'Fixture research only'})
        tasks = [asyncio.create_task(send()) for _ in range(senders)]
        try:
            await asyncio.sleep(0.25)
            with lock:
                seen = peak
        finally:
            release.set()
            responses = await asyncio.gather(*tasks)
            await client.close()
        self.assertEqual([r.status for r in responses], [200] * senders, 'a call over the limit waits its turn; it is never refused')
        return seen

    async def test_the_number_of_calls_at_the_provider_at_once_is_the_configured_one(self):
        self.assertEqual(await self.held(2, 5), 2)
        self.assertEqual(await self.held(14, 14), 14, 'a limit above the default worker count is really reached')
        self.assertEqual(await self.held(None, 6, {'DAZL_GATEWAY_CONCURRENCY': '3'}), 3)

    async def test_a_limit_that_is_not_a_sensible_whole_number_stops_the_service_from_starting(self):
        import os
        from unittest.mock import patch
        for bad in (0, -1, 65, 2.5, True, '4'):
            with self.assertRaisesRegex(ValueError, 'gateway_concurrency_invalid'):
                gateway.create_app('fixture-service-token', lambda payload: {}, concurrency=bad)
        for bad in ('0', 'many', '3.5', '65', ' '):
            with patch.dict(os.environ, {'DAZL_GATEWAY_CONCURRENCY': bad}, clear=False):
                with self.assertRaisesRegex(ValueError, 'gateway_concurrency_invalid'):
                    gateway.create_app('fixture-service-token', lambda payload: {})


if __name__ == '__main__':
    unittest.main()
