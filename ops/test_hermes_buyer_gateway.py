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
