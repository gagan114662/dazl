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

    def test_a_prompt_that_grows_turn_by_turn_is_marked_where_earlier_turns_ended_and_the_text_sent_is_unchanged(self):
        calls, deps = self.fixture()
        opening, first, second, rest = 'Standing instructions. ' * 20, 'BUYER: fixture\nSTEP 1: read a page. ', 'STEP 2: searched. ', 'TURNS LEFT: 3'
        prompt = opening + first + second + rest
        a, b, c = len(opening), len(opening + first), len(opening + first + second)
        sent = lambda: [kw for name, kw in calls if name == 'create'][-1]['messages'][0]['content']
        # the standing opening and two places where a turn ended: three marked parts, then the part that changes every turn
        gateway.complete_once({'prompt': prompt, 'cache_prefix_chars': a, 'cache_breakpoints': [b, c]}, **deps)
        self.assertEqual([block['text'] for block in sent()], [opening, first, second, rest])
        self.assertEqual([block.get('cache_control') for block in sent()], [{'type': 'ephemeral'}] * 3 + [None])
        self.assertEqual(''.join(block['text'] for block in sent()), prompt)
        # without a standing opening the marks alone are used, and four of them is the most the provider takes
        gateway.complete_once({'prompt': prompt, 'cache_breakpoints': [a, b]}, **deps)
        self.assertEqual([block['text'] for block in sent()], [opening, first, second + rest])
        self.assertEqual([block.get('cache_control') for block in sent()], [{'type': 'ephemeral'}] * 2 + [None])
        gateway.complete_once({'prompt': prompt, 'cache_breakpoints': [5, a, b, c]}, **deps)
        self.assertEqual(len([block for block in sent() if block.get('cache_control')]), gateway.CACHE_MARKS_MAX)
        gateway.complete_once({'prompt': prompt, 'cache_prefix_chars': 5, 'cache_breakpoints': [a, b, c]}, **deps)
        self.assertEqual(len([block for block in sent() if block.get('cache_control')]), 4)
        self.assertEqual(''.join(block['text'] for block in sent()), prompt)
        dispatched = len(calls)
        for bad in ([], [0], [-1], [len(prompt)], [b, a], [a, a], [True], ['5'], [a, None], 'x', 7, {'a': 1}, [1.5], [1, 2, 3, 4, 5]):
            with self.assertRaises(ValueError, msg=repr(bad)):
                gateway.complete_once({'prompt': prompt, 'cache_breakpoints': bad}, **deps)
        # together with the standing opening: every mark lies after it, and the two together are four at most
        for bad in ([a], [a - 1], [5, b], [b, c, c + 1, c + 2]):
            with self.assertRaises(ValueError, msg=repr(bad)):
                gateway.complete_once({'prompt': prompt, 'cache_prefix_chars': a, 'cache_breakpoints': bad}, **deps)
        self.assertEqual(len(calls), dispatched, 'a refused request reaches nobody')
        # the standing opening alone is sent exactly as it always was
        gateway.complete_once({'prompt': prompt, 'cache_prefix_chars': a}, **deps)
        self.assertEqual(sent(), [{'type': 'text', 'text': opening, 'cache_control': {'type': 'ephemeral'}}, {'type': 'text', 'text': first + second + rest}])

    def test_a_marked_prompt_may_be_longer_because_most_of_it_is_read_from_the_cache_and_any_other_prompt_keeps_its_bound(self):
        calls, deps = self.fixture()
        long = 'x' * 40000
        with self.assertRaises(ValueError):
            gateway.complete_once({'prompt': long}, **deps)
        with self.assertRaises(ValueError):
            gateway.complete_once({'prompt': long, 'cache_prefix_chars': 9000}, **deps)
        self.assertEqual(calls, [])
        gateway.complete_once({'prompt': long, 'cache_prefix_chars': 9000, 'cache_breakpoints': [30000]}, **deps)
        self.assertEqual(len([x for x in calls if x[0] == 'create']), 1)
        calls.clear()
        with self.assertRaises(ValueError):
            gateway.complete_once({'prompt': 'x' * (gateway.MARKED_PROMPT_MAX_BYTES + 1), 'cache_breakpoints': [30000]}, **deps)
        # bytes, not characters: a prompt of two-byte letters is twice as long as it looks
        with self.assertRaises(ValueError):
            gateway.complete_once({'prompt': 'é' * (gateway.MARKED_PROMPT_MAX_BYTES // 2 + 1), 'cache_breakpoints': [30000]}, **deps)
        self.assertEqual(calls, [])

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
            # a caller learns from here whether it may mark where earlier turns ended, how many marks and how long a prompt
            self.assertEqual(contract.get('cache_breakpoints'), {'max': 4, 'prompt_max_bytes': gateway.MARKED_PROMPT_MAX_BYTES})
            self.assertIs(contract.get('prompt_cache'), True)
            result = await client.post('/api/hermes/analyze', headers=headers, json={'prompt': 'fixture', 'model': gateway.MODEL, 'max_tokens': 1024})
            self.assertEqual(result.status, 200)
            self.assertEqual((await result.json()).get('model'), gateway.MODEL)
            self.assertEqual(len(calls), 1)
        finally:
            await client.close()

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

if __name__ == '__main__':
    unittest.main()
