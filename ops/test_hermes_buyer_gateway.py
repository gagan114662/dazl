import importlib.util
import os
from pathlib import Path
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location('buyer_gateway', Path(__file__).with_name('hermes_buyer_gateway.py'))
assert spec is not None and spec.loader is not None
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)

CODEX_NOTICE = (b'WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately '
                b'rejects approval requests it receives.\n- To review requests yourself, run this turn from the TUI.\n'
                b"- To change the thread's saved reviewer, pass `--config 'approvals_reviewer=\"auto_review\"'` to `codex exec resume`.\n"
                b'- To disable approval prompts for this and future turns, pass `--config` to `codex exec resume`.\n')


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
        # #2608: the two plain facts the app's end-buyer rule reads (web/lib/search/end-buyer.ts). This schema allows no other
        # field, so one missing here never reaches the app.
        for fact in ('requested_kind', 'sells_offer'):
            self.assertEqual(item['properties'][fact]['type'], 'boolean', fact)
            self.assertIn(fact, item['required'])
        import json
        self.assertLessEqual(len(json.dumps(fmt['schema']).encode()), gateway.SCHEMA_MAX_BYTES)
        self.assertNotIn('tools', sent[0])

    def test_a_team_read_goes_to_the_small_model_with_its_shape_in_the_prompt_not_a_schema(self):
        # web/lib/search/team-read.ts: held to a schema the small model wrote about three times slower and calls asked at
        # once waited for each other, so the app states the shape and checks every field against the company's pages.
        calls, deps = self.fixture()
        gateway.complete_once({'prompt': 'Fixture pages', 'max_tokens': 4096, 'model': 'claude-haiku-4-5', 'response_kind': 'buyer_team_read'}, **deps)
        sent = [kw for name, kw in calls if name == 'create']
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0]['model'], 'claude-haiku-4-5')
        self.assertNotIn('output_config', sent[0])
        self.assertEqual([kw for name, kw in calls if name == 'resolve'][0]['target_model'], 'claude-haiku-4-5')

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
        self.assertEqual(set(SCHEMAS['buyer_company_plan']['required']), (set(SCHEMAS['buyer_plan']['required']) - {'venues'}) | {'rival_types', 'local_queries', 'signal_kinds'})
        self.assertEqual(SCHEMAS['buyer_venues']['required'], ['venues'])
        self.assertEqual(SCHEMAS['buyer_venues']['properties']['venues'], SCHEMAS['buyer_plan']['properties']['venues'])
        record = SCHEMAS['buyer_research_turn']['properties']['record']
        self.assertIn('located_in', record['required'])
        # #1592: the type of the company event, one of the app's words or 'none'.
        self.assertEqual(record['properties']['event_kind'], {'type': 'string', 'enum': ['funding', 'expansion', 'launch', 'contract', 'other', 'none']})
        self.assertIn('event_kind', record['required'])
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
    async def test_2726_unsupported_plan_transport_reports_no_dispatch(self):
        from aiohttp.test_utils import TestClient, TestServer
        calls = []
        async with TestClient(TestServer(gateway.create_app('fixture-service-token', calls.append, codex_ready=False))) as client:
            response = await client.post('/api/hermes/analyze', headers={'Authorization': 'Bearer fixture-service-token'},
                                         json={'prompt': 'Extract the buyer location', 'transport': 'plans'})
            self.assertEqual((response.status, await response.json()), (400, {'error': 'invalid_completion', 'not_dispatched': True}))
            self.assertEqual(calls, [])

    async def test_local_setup_errors_do_not_reserve_a_billable_call(self):
        from aiohttp.test_utils import TestClient, TestServer
        from unittest.mock import patch
        calls, deps = BoundedCompletion().fixture()
        def fail(*args, **kwargs):
            raise RuntimeError('private setup diagnostic')
        def complete(payload):
            stage = payload['prompt']
            if stage == 'import':
                with patch.dict('sys.modules', {'hermes_cli.runtime_provider': None}):
                    return gateway.native_complete(payload)
            return gateway.complete_once(payload, **{**deps, stage: fail})
        client = TestClient(TestServer(gateway.create_app('fixture-service-token', complete, codex_ready=False)))
        await client.start_server()
        try:
            for stage in ['import', 'resolve', 'build', 'kwargs_for']:
                with self.subTest(stage=stage):
                    response = await client.post('/api/hermes/analyze',
                        headers={'Authorization': 'Bearer fixture-service-token'}, json={'prompt': stage})
                    self.assertEqual((response.status, await response.json()), (400, {'error': 'invalid_completion'}))
            self.assertFalse(any(name == 'create' for name, _ in calls))
        finally:
            await client.close()

    async def test_native_dispatch_or_reply_failure_cannot_release_the_hold(self):
        from aiohttp.test_utils import TestClient, TestServer
        calls = []
        def create(**kwargs):
            case = kwargs['messages'][0]['content']
            calls.append(case)
            if case == 'timeout':
                raise TimeoutError('private diagnostic')
            if case == 'refused':
                error = RuntimeError('private diagnostic')
                error.status_code = 429
                raise error
            def usage():
                if case == 'decode':
                    raise ValueError('private diagnostic')
                if case == 'encode':
                    return {'unserializable': object()}
                return {'input_tokens': 10, 'output_tokens': 3}
            return SimpleNamespace(model=gateway.MODEL, content=[], usage=SimpleNamespace(model_dump=usage))
        def close():
            raise ValueError('private cleanup diagnostic')
        def complete(payload):
            return gateway.complete_once(payload,
                resolve=lambda **kw: {'provider': 'anthropic', 'api_mode': 'anthropic_messages', 'api_key': 'fixture'},
                build=lambda *a, **kw: SimpleNamespace(messages=SimpleNamespace(create=create), close=close),
                kwargs_for=lambda **kw: {k: kw[k] for k in ('model', 'messages', 'max_tokens')})
        client = TestClient(TestServer(gateway.create_app('fixture-service-token', complete, codex_ready=False)))
        await client.start_server()
        try:
            async def request(prompt):
                return await client.post('/api/hermes/analyze', headers={'Authorization': 'Bearer fixture-service-token'},
                                         json={'prompt': prompt})
            invalid = await request('')
            self.assertEqual((invalid.status, await invalid.json()), (400, {'error': 'invalid_completion'}))
            self.assertEqual(calls, [])
            for case in ('timeout', 'decode', 'encode'):
                response = await request(case)
                self.assertEqual((response.status, await response.json()), (502, {'error': 'accounting_uncertain'}))
            refused = await request('refused')
            self.assertEqual(refused.status, 429)
            success = await request('success')
            self.assertEqual(success.status, 200)
            self.assertEqual((await success.json())['usage'], {'input_tokens': 10, 'output_tokens': 3})
            self.assertEqual(calls, ['timeout', 'decode', 'encode', 'refused', 'success'])
        finally:
            await client.close()

    async def test_only_a_proven_provider_limit_is_passed_on_as_one(self):
        from aiohttp.test_utils import TestClient, TestServer
        def failure(body, headers, status=429):
            error = RuntimeError('private diagnostic')
            error.status_code, error.body, error.response, error.sent_once = status, body, SimpleNamespace(headers=headers), True
            return error
        proof = {'type': 'error', 'error': {'type': 'rate_limit_error', 'message': 'private message'}, 'request_id': 'req_1'}
        head = {'request-id': 'req_1', 'retry-after': '90'}
        unknown = (429, {'error': 'completion_unavailable'})
        detail = lambda **extra: {**proof, 'error': {**proof['error'], **extra}}
        cases = {
            'proven': (failure(proof, head), (429, {'error': 'provider_rate_limited', 'retry_after_s': 90})),
            'ramp': (failure(detail(details={'error_code': 'ramp_limit_exceeded'}), head), (429, {'error': 'provider_rate_limited', 'retry_after_s': 90})),
            'no time': (failure(proof, {'request-id': 'req_1'}), (429, {'error': 'provider_rate_limited'})),
            'a date': (failure(proof, {**head, 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT'}), (429, {'error': 'provider_rate_limited'})),
            'other id': (failure(proof, {'request-id': 'req_2'}), unknown),
            'no id': (failure(proof, {}), unknown),
            'usage': (failure({**proof, 'usage': {'input_tokens': 1}}, head), unknown),
            'content': (failure({**proof, 'content': []}, head), unknown),
            'other reason': (failure(detail(details={'error_code': 'credits'}), head), unknown),
            'other type': (failure(detail(type='api_error'), head), unknown),
            'no message': (failure(detail(message=''), head), unknown),
            'text body': (failure('Too many requests', head), unknown),
            'no body': (failure(None, head), unknown),
            'other status': (failure(proof, head, 500), (502, {'error': 'accounting_uncertain'})),
        }
        def complete(payload):
            raise cases[payload['prompt']][0]
        client = TestClient(TestServer(gateway.create_app('fixture-service-token', complete, codex=complete, codex_ready=True)))
        await client.start_server()
        try:
            for name, (_, expected) in cases.items():
                with self.subTest(name=name):
                    response = await client.post('/api/hermes/analyze', headers={'Authorization': 'Bearer fixture-service-token'}, json={'prompt': name})
                    self.assertEqual((response.status, await response.json()), expected)
            response = await client.post('/api/hermes/analyze', headers={'Authorization': 'Bearer fixture-service-token'}, json={'prompt': 'proven', 'transport': 'codex'})
            self.assertEqual((response.status, await response.json()), unknown)
        finally:
            await client.close()

    async def test_a_client_that_may_send_twice_never_proves_a_limit(self):
        class Limited(RuntimeError):
            status_code = 429
            body = {'type': 'error', 'error': {'type': 'rate_limit_error', 'message': 'private message'}, 'request_id': 'req_1'}
            response = SimpleNamespace(headers={'request-id': 'req_1'})
        def create(**kwargs):
            raise Limited()
        for retries, proven in ((0, True), (2, False), (None, False)):
            client = SimpleNamespace(messages=SimpleNamespace(create=create), close=lambda: None, **({} if retries is None else {'max_retries': retries}))
            with self.subTest(retries=retries), self.assertRaises(Limited) as raised:
                gateway.complete_once({'prompt': 'fixture'},
                    resolve=lambda **kw: {'provider': 'anthropic', 'api_mode': 'anthropic_messages', 'api_key': 'fixture'},
                    build=lambda *a, **kw: client, kwargs_for=lambda **kw: {k: kw[k] for k in ('model', 'messages', 'max_tokens')})
            self.assertEqual(gateway.provider_limit(raised.exception), {'error': 'provider_rate_limited'} if proven else None)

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
            # The gateway says it answers team reads, and names the small model among those it serves.
            self.assertEqual(contract.get('team_read'), 'v1')
            self.assertIn('claude-haiku-4-5', contract.get('models'))
            result = await client.post('/api/hermes/analyze', headers=headers, json={'prompt': 'fixture', 'model': gateway.MODEL, 'max_tokens': 1024})
            self.assertEqual(result.status, 200)
            self.assertEqual((await result.json()).get('model'), gateway.MODEL)
            self.assertEqual(len(calls), 1)
        finally:
            await client.close()

class ConcurrentResearch(unittest.IsolatedAsyncioTestCase):
    async def test_abandoned_call_is_never_dispatched_under_shipping_server_defaults(self):
        await self.exercise_queue(cancel_handlers=False)

    async def test_cancelled_http_task_cannot_give_away_a_running_provider_slot(self):
        await self.exercise_queue(cancel_handlers=True)

    async def exercise_queue(self, cancel_handlers):
        import asyncio, threading, time
        from aiohttp import ClientSession, ClientTimeout, web
        release = threading.Event()
        all_entered = threading.Event()
        started = []
        lock = threading.Lock()

        def callback(payload):
            with lock:
                started.append(payload['prompt'])
                if len(started) == 8:
                    all_entered.set()
            release.wait(8)
            return {'response': 'fixture'}

        app = gateway.create_app('local-fixture', complete=callback, codex=callback, codex_ready=True)
        runner = web.AppRunner(app, handler_cancellation=cancel_handlers, access_log=None)
        await runner.setup()
        self.addAsyncCleanup(runner.cleanup)
        await web.TCPSite(runner, '127.0.0.1', 0).start()
        url = 'http://127.0.0.1:' + str(runner.addresses[0][1])
        client = ClientSession(headers={'Authorization': 'Bearer local-fixture'})
        self.addAsyncCleanup(client.close)

        async def send(name, *, codex=False, timeout=7, deadline=None):
            headers = {} if deadline is None else {gateway.DEADLINE_HEADER: str(deadline)}
            data = {'prompt': name}
            if codex:
                data['transport'] = 'codex'
            async with client.post(url + '/api/hermes/analyze', headers=headers, json=data,
                                   timeout=ClientTimeout(total=timeout)) as response:
                return response.status, await response.json()

        async def counts():
            async with client.get(url + '/health') as response:
                return (await response.json())['admission']

        async def until(key, expected):
            for _ in range(100):
                if (await counts())[key] == expected:
                    return
                await asyncio.sleep(.01)
            self.fail((key, expected, await counts()))

        tasks = [asyncio.create_task(send(str(i), codex=i % 2 == 0)) for i in range(8)]
        try:
            self.assertTrue(await asyncio.to_thread(all_entered.wait, 2))
            if cancel_handlers:
                tasks[0].cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await tasks.pop(0)
            with self.assertRaises(asyncio.TimeoutError):
                await send('abandoned', codex=True, timeout=.12)
            await until('queued', 1)
            if cancel_handlers:
                await until('abandoned', 1)
            self.assertEqual((await counts())['started'], 8)
            self.assertEqual(await send('expired', deadline=int(time.time()*1000)+100),
                             (429, {'error': 'gateway_expired'}))
            self.assertEqual((await send('invalid', deadline='NaN'))[0], 400)
            self.assertEqual((await send('old', deadline=1))[0], 429)
            waiting = 8 if cancel_handlers else 7
            tasks.extend(asyncio.create_task(send('waiting-' + str(i))) for i in range(waiting))
            await until('queued', 2 + waiting)
            self.assertEqual(await send('overload'), (429, {'error': 'gateway_refused'}))
            self.assertEqual((await counts())['started'], 8)
        finally:
            release.set()
            responses = await asyncio.gather(*tasks, return_exceptions=True)
        self.assertTrue(all(isinstance(r, tuple) and r[0] == 200 for r in responses))
        for codex in (True, False):
            self.assertEqual((await send('after', codex=codex))[0], 200)
        self.assertCountEqual(started, [str(i) for i in range(8)] +
                              ['waiting-' + str(i) for i in range(waiting)] + ['after', 'after'])
        self.assertEqual(await counts(), dict(started=len(started), finished=len(started),
                         queued=2+waiting, refused=1, expired=2, abandoned=1))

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

class CodexTestRoute(unittest.TestCase):
    """The operator's own ChatGPT test route: one `codex exec` run per request, read-only, schema-bound, no secrets passed on."""
    def setUp(self):
        import os
        real = gateway.user_uid
        self.addCleanup(setattr, gateway, 'user_uid', real)
        users = {'dazl-codex': 4242, 'root': 0, 'gateway-self': os.geteuid()}
        gateway.user_uid = lambda name: real(name) if name.startswith('#') else users.get(name)
    def run_codex(self, payload, stdout='{"ok": true}', code=0, stderr='', environ=None):
        import json, os
        seen = {}
        def run(command, **kw):
            seen['command'], seen['kw'] = command, kw
            if '--output-schema' in command:
                with open(os.path.join(kw['cwd'], command[command.index('--output-schema') + 1])) as f:
                    seen['schema'] = json.load(f)
                seen['mode'] = os.stat(kw['cwd']).st_mode & 0o777
            return SimpleNamespace(returncode=code, stdout=stdout, stderr=stderr)
        env = {'PATH': '/usr/bin', 'HOME': '/home/gw', 'DAZL_HERMES_GATEWAY_TOKEN': 'secret-token', 'ANTHROPIC_API_KEY': 'k', 'DAZL_CODEX_COMMAND': 'sudo -n -H -u dazl-codex codex'}
        env.update(environ or {})
        return gateway.codex_complete(payload, run=run, environ=env), seen

    def test_one_read_only_run_with_the_schema_and_no_secrets(self):
        kind = sorted(gateway.SCHEMAS)[0]
        result, seen = self.run_codex({'prompt': 'Fixture page text', 'max_tokens': 1024, 'response_kind': kind})
        command = seen['command']
        self.assertEqual(command[:9], ['sudo', '-n', '-H', '-u', 'dazl-codex', 'codex', 'exec', '--skip-git-repo-check', '--sandbox'])
        self.assertEqual(command[9], 'read-only')
        self.assertEqual(seen['kw']['timeout'], gateway.CODEX_TIMEOUT_S)
        self.assertLess(gateway.CODEX_TIMEOUT_S, 120, 'the answer lands before the app stops waiting')
        self.assertEqual(seen['schema'], gateway.SCHEMAS[kind])
        self.assertEqual(command[-2:], ['--ephemeral', '-'])
        self.assertNotIn('Fixture page text', ' '.join(command))
        self.assertEqual(seen['kw']['input'], gateway.CODEX_PREAMBLE + 'Fixture page text')
        self.assertEqual(seen['kw']['env'], {'PATH': '/usr/bin'}, 'no token, no HOME, no login reaches Codex')
        self.assertNotIn('stdin', seen['kw'])
        self.assertEqual(seen['mode'], 0o755)
        self.assertEqual(result['model'], 'chatgpt-codex')
        self.assertEqual(result['usage'], {'input_tokens': 0, 'output_tokens': 0})
        self.assertEqual(result['response'], '{"ok": true}')

    def test_a_team_read_answer_in_lines_passes_where_a_kind_with_a_schema_must_be_json(self):
        lines = 'person | 1 | Fixture Person | Partner | -\ninbox | 1 | info@fixture.example'
        result, seen = self.run_codex({'prompt': 'Fixture pages', 'response_kind': 'buyer_team_read'}, stdout=lines)
        self.assertNotIn('--output-schema', seen['command'])
        self.assertEqual(result['response'], lines)
        with self.assertRaises(gateway.CodexFailed):
            self.run_codex({'prompt': 'Fixture pages', 'response_kind': 'buyer_company_kinds'}, stdout=lines)

    def test_private_prompts_are_absent_from_command_and_error_logs(self):
        import contextlib, io
        brief = '--model private text\n' + '長文' * 4000
        _, seen = self.run_codex({'prompt': brief}, stdout='plain')
        self.assertEqual(seen['kw']['input'], gateway.CODEX_PREAMBLE + brief)
        self.assertNotIn('private text', ' '.join(seen['command']))
        log = io.StringIO()
        with contextlib.redirect_stderr(log), self.assertRaises(gateway.CodexFailed):
            self.run_codex({'prompt': brief}, code=1, stderr='request failed: ' + brief + ' confidential detail')
        self.assertEqual(log.getvalue().strip(), 'codex_failed exit=1 reason=unavailable')

    @staticmethod
    def research_reply():
        return '\n'.join(['{"type":"thread.started"}', '{"type":"turn.started"}',
                          '{"type":"item.completed","item":{"type":"agent_message","text":"{}"}}', '{"type":"turn.completed"}'])

    def test_research_uses_only_completed_text_and_never_recovers_a_refusal(self):
        payload = {'prompt': 'private', 'response_kind': 'buyer_research_turn'}
        result, _ = self.run_codex(payload, stdout=self.research_reply())
        self.assertEqual(result['response'], '{}')
        for tail, status in [('{"type":"error","message":"HTTP 429"}', 429), ('{"type":"turn.failed"}', 502),
                             ('{"type":"item.completed","item":{"type":"command_execution"}}', 502),
                             ('incomplete', 502)]:
            with self.assertRaises(gateway.CodexFailed) as error:
                self.run_codex(payload, stdout=self.research_reply() + '\n' + tail)
            self.assertEqual(error.exception.status_code, status)

    def test_rate_limit_must_come_from_a_diagnostic_and_not_the_lead(self):
        for event, code, status in [
                ('{"type":"turn.failed","error":{"status":429}}', 0, 429),
                ('{"type":"error","status_code":"429"}', 1, 429),
                ('{"type":"item.completed","item":{"type":"agent_message","text":"API rate limits"}}', 1, 502)]:
            with self.assertRaises(gateway.CodexFailed) as result:
                self.run_codex({'prompt': 'private', 'response_kind': 'buyer_research_turn'}, stdout=event, code=code)
            self.assertEqual(result.exception.status_code, status)

    def test_no_recovery_after_a_partial_answer_uncertain_cleanup_or_error(self):
        import subprocess
        start = b'{"type":"turn.started"}\n'
        for output, diagnostic, reaped, status in [
                (start, b'HTTP 429', True, 429),
                (b'{"type":"turn.started","refusal":true}', b'', True, 502),
                (b'{"type":"turn.started","status_code":429}', b'', True, 429),
                (b'{"type":"thread.started","error":"denied"}\n' + start, b'', True, 502),
                (b'{"type":"thread.started","thread_id":"abc"}\n' + start, b'', True, 504),
                (start + b'{"type":"item.completed","item":{"text":"API rate limits"}}', b'', True, 502),
                (start, b'Authentication required', True, 502),
                # Codex prints this notice on every non-interactive run (seen on the box, 2026-12-22): it is not an error.
                (start, CODEX_NOTICE, True, 504),
                (start, CODEX_NOTICE + b'Authentication required\n', True, 502),
                (start, CODEX_NOTICE + b'HTTP 429\n', True, 429),
                (start, CODEX_NOTICE, False, 502),
                (start, b'', False, 502),
                (b'', b'', True, 502),
                (start + b'{"type":"error","message":"usage_limit_reached"}', b'', True, 429),
                (start + b'{"type":"turn.failed"}', b'', True, 502),
                (start + b'{"type":"item.completed","item":{"type":"agent_message"}}', b'', True, 502),
                (start + b'incomplete', b'', True, 502)]:
            def run(cmd, **kw):
                error = subprocess.TimeoutExpired(cmd, kw['timeout'], output=output, stderr=diagnostic)
                error.reaped = reaped
                raise error
            with self.assertRaises(gateway.CodexFailed) as late:
                gateway.codex_complete({'prompt': 'private', 'response_kind': 'buyer_qualify'}, run=run,
                    environ={'DAZL_CODEX_COMMAND': 'sudo -n -H -u dazl-codex codex'})
            self.assertEqual(late.exception.status_code, status)

    def test_structured_research_has_no_extra_tools_or_implicit_provider(self):
        # A research turn and a qualification both ran past 100 seconds on the
        # same founder search. These turns only read the supplied text.
        for kind in ('buyer_research_turn', 'buyer_qualify'):
            _, seen = self.run_codex({'prompt': 'Check this hiring notice', 'response_kind': kind}, stdout=self.research_reply())
            self.assertIn('--json', seen['command'])
            self.assertEqual(seen['kw']['timeout'], 45)
            command = seen['command']
            self.assertIn('--ignore-user-config', command)
            for value in ('model_reasoning_effort="low"', 'web_search="disabled"', 'mcp_servers={}',
                          'forced_login_method="chatgpt"', 'model_provider="openai"'):
                self.assertIn(['-c', value], [command[i:i+2] for i in range(len(command))])
            disabled = {command[i+1] for i, flag in enumerate(command) if flag == '--disable'}
            self.assertTrue({'apps', 'plugins', 'multi_agent', 'shell_tool', 'unified_exec'} <= disabled)

    def test_a_budget_limited_worker_must_not_be_reported_as_an_ordinary_timeout(self):
        import contextlib, io, subprocess
        def run(command, **kw):
            raise subprocess.TimeoutExpired(command, kw['timeout'], stderr=b'HTTP 429 Too Many Requests\nprivate material')
        log = io.StringIO()
        with contextlib.redirect_stderr(log), self.assertRaises(gateway.CodexFailed) as caught:
            gateway.codex_complete({'prompt': 'private brief'}, run=run, environ={'DAZL_CODEX_COMMAND': 'sudo -n -H -u dazl-codex codex'})
        self.assertEqual(caught.exception.status_code, 429)
        self.assertNotIn('private', log.getvalue())

    def test_ordinary_digits_are_not_a_backoff_but_early_provider_errors_are(self):
        for text in (b'elapsed=429ms', b'company +1 555 429 4123', '2026-12-18T03:42:31.429Z', '429 Acacia Street'):
            self.assertFalse(gateway._codex_limited(text))
        for text in (b'HTTP 429\n' + b'x' * 5000, 'unexpected status 429', 'HTTP/2 429',
                     'usage_limit_reached', 'rate_limit_exceeded', '429 Too Many Requests'):
            self.assertTrue(gateway._codex_limited(text))

    def test_the_model_comes_from_the_environment_and_the_timeout_never_passes_the_apps(self):
        _, seen = self.run_codex({'prompt': 'x'}, stdout='plain', environ={'DAZL_CODEX_MODEL': 'gpt-5-codex', 'DAZL_CODEX_TIMEOUT_S': '600'})
        self.assertIn('--model', seen['command'])
        self.assertNotIn('--output-schema', seen['command'])
        self.assertEqual(seen['kw']['timeout'], gateway.CODEX_TIMEOUT_S)

    def test_codex_never_runs_as_the_gateways_own_user(self):
        import os
        me = os.geteuid()
        for command in ('codex', '', 'sudo -u dazl-codex codex', 'sudo -n -u root codex', 'sudo -n -u gateway-self codex', f"sudo -n -H -u #{me} codex",
                        'sudo -n -H -u #0 codex', 'sudo -n -u no-such-user codex', 'sudo -n -E -u dazl-codex codex', 'sudo -n -u dazl-codex', 'doas -n -u dazl-codex codex'):
            with self.assertRaises(gateway.CodexFailed, msg=command):
                self.run_codex({'prompt': 'x'}, environ={'DAZL_CODEX_COMMAND': command})
        self.assertEqual(gateway.codex_runs_as(['sudo', '-n', '-H', '-u', 'dazl-codex', 'codex'], me), 'dazl-codex')
        self.assertEqual(gateway.codex_runs_as(['sudo', '-n', '-H', '-u', '#4242', 'codex'], me), '#4242', 'a uid of another user is fine')

    def test_a_run_that_takes_too_long_is_a_502(self):
        import subprocess
        def run(command, **kw):
            raise subprocess.TimeoutExpired(command, kw['timeout'])
        with self.assertRaises(gateway.CodexFailed) as late:
            gateway.codex_complete({'prompt': 'x'}, run=run, environ={'DAZL_CODEX_COMMAND': 'sudo -n -H -u dazl-codex codex'})
        self.assertEqual(late.exception.status_code, 502)

    def test_completed_worker_receives_text_on_stdin_and_returns_separate_streams(self):
        import sys
        script = 'import sys; print(sys.stdin.read()); print("diagnostic", file=sys.stderr)'
        command = [sys.executable, '-I', '-c', script]
        result = gateway._run_codex(command, input='résumé', timeout=5, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), 'résumé')
        self.assertEqual(result.stderr.strip(), 'diagnostic')
        self.assertNotIn('résumé', result.args)

    @unittest.skipUnless(os.name == 'posix', 'the gateway runs on POSIX')
    def test_timeout_allows_the_launcher_to_stop_its_worker(self):
        import sys, tempfile
        from unittest.mock import patch
        # sudo forwards TERM to the other user's worker. KILL leaves it behind.
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder) / 'stopped'
            script = (
                'import pathlib,signal,sys,time\n'
                'def stop(*args):\n'
                '    pathlib.Path(sys.argv[1]).touch()\n'
                '    sys.exit(0)\n'
                'signal.signal(signal.SIGTERM, stop)\n'
                'time.sleep(20)\n'
            )
            command = [sys.executable, '-I', '-c', script, str(marker)]
            with patch.object(gateway, 'codex_command', return_value=command), \
                 patch.object(gateway, 'codex_runs_as', return_value='operator'), \
                 self.assertRaises(gateway.CodexFailed) as late:
                gateway.codex_complete({'prompt': 'fixture'}, environ={'DAZL_CODEX_TIMEOUT_S': '1'})
            self.assertEqual(late.exception.status_code, 502)
            self.assertTrue(marker.exists(), 'timeout must signal the launcher before a hard kill')

    def test_a_used_up_plan_reads_as_429_and_anything_else_as_502(self):
        with self.assertRaises(gateway.CodexFailed) as limit:
            self.run_codex({'prompt': 'x'}, code=1, stderr="You've hit your usage limit.")
        self.assertEqual(limit.exception.status_code, 429)
        with self.assertRaises(gateway.CodexFailed) as other:
            self.run_codex({'prompt': 'x'}, code=1, stderr='not logged in')
        self.assertEqual(other.exception.status_code, 502)
        with self.assertRaises(gateway.CodexFailed) as bad:
            self.run_codex({'prompt': 'x', 'response_kind': sorted(gateway.SCHEMAS)[0]}, stdout='not json')
        self.assertEqual(bad.exception.status_code, 502)

    def test_bad_requests_never_start_codex(self):
        for payload in ({'prompt': ''}, {'prompt': 'x', 'tools': []}, {'prompt': 'x', 'max_tokens': 0}, {'prompt': 'x', 'response_kind': 'nope'}, {'prompt': 'x' * 40000}):
            with self.assertRaises(ValueError):
                gateway.codex_complete(payload, run=lambda *a, **k: self.fail('codex started'), environ={'DAZL_CODEX_COMMAND': 'sudo -n -H -u dazl-codex codex'})

    def test_off_unless_switched_on(self):
        self.assertFalse(gateway.codex_available({'PATH': '/usr/bin:/bin'}))
        self.assertFalse(gateway.codex_available({'DAZL_CODEX_TEST': '1', 'DAZL_CODEX_COMMAND': 'no-such-sudo -n -H -u dazl-codex codex', 'PATH': '/usr/bin:/bin'}))
        self.assertFalse(gateway.codex_available({'DAZL_CODEX_TEST': '1', 'DAZL_CODEX_COMMAND': 'codex', 'PATH': '/usr/bin:/bin'}), 'never as the gateway user')
        import os, shutil, tempfile
        bin_dir = tempfile.mkdtemp()
        os.symlink(shutil.which('true'), os.path.join(bin_dir, 'sudo'))
        self.assertTrue(gateway.codex_available({'DAZL_CODEX_TEST': '1', 'DAZL_CODEX_COMMAND': 'sudo -n -H -u dazl-codex codex', 'PATH': bin_dir}))
        self.assertFalse(gateway.codex_available({'DAZL_CODEX_TEST': '1', 'DAZL_CODEX_COMMAND': f'sudo -n -H -u #{os.geteuid()} codex', 'PATH': bin_dir}), 'not by uid either')

class CodexRouting(unittest.IsolatedAsyncioTestCase):
    async def serve(self, ready):
        from aiohttp.test_utils import TestClient, TestServer
        calls = []
        def complete(payload):
            calls.append(('native', payload))
            return {'response': '[]', 'model': gateway.MODEL, 'usage': {'input_tokens': 1, 'output_tokens': 1}}
        def codex(payload):
            calls.append(('codex', payload))
            return {'response': '[]', 'model': 'chatgpt-codex', 'usage': {'input_tokens': 0, 'output_tokens': 0}}
        client = TestClient(TestServer(gateway.create_app('fixture-service-token', complete, codex=codex, codex_ready=ready)))
        await client.start_server()
        return client, calls

    async def test_only_a_marked_request_reaches_codex_and_only_when_it_is_on(self):
        headers = {'Authorization': 'Bearer fixture-service-token'}
        client, calls = await self.serve(True)
        try:
            self.assertIs((await (await client.get('/health', headers=headers)).json()).get('codex_test'), True)
            self.assertEqual((await client.post('/api/hermes/analyze', headers=headers, json={'prompt': 'a'})).status, 200)
            self.assertEqual((await client.post('/api/hermes/analyze', headers=headers, json={'prompt': 'b', 'transport': 'codex'})).status, 200)
            self.assertEqual((await client.post('/api/hermes/analyze', headers=headers, json={'prompt': 'c', 'transport': 'other'})).status, 400)
        finally:
            await client.close()
        self.assertEqual(calls, [('native', {'prompt': 'a'}), ('codex', {'prompt': 'b'})])
        client, calls = await self.serve(False)
        try:
            self.assertIs((await (await client.get('/health', headers=headers)).json()).get('codex_test'), False)
            self.assertEqual((await client.post('/api/hermes/analyze', headers=headers, json={'prompt': 'b', 'transport': 'codex'})).status, 400)
        finally:
            await client.close()
        self.assertEqual(calls, [])

    async def test_only_a_reaped_private_research_timeout_can_offer_a_second_attempt(self):
        import sys
        from aiohttp.test_utils import TestClient, TestServer
        from unittest.mock import patch
        # No network or model. A real subprocess reaches the start of a
        # turn but never delivers an answer, like the stalled research turn.
        def codex(payload):
            script = 'import time; print(\'{"type":"turn.started"}\',flush=True); time.sleep(20)'
            with patch.object(gateway, 'codex_command', return_value=[sys.executable, '-I', '-c', script]), \
                 patch.object(gateway, 'codex_runs_as', return_value='operator'):
                return gateway.codex_complete(payload, environ={'DAZL_CODEX_TIMEOUT_S': '1'})
        def native(payload):
            raise gateway.CodexFailed(504)
        client = TestClient(TestServer(gateway.create_app('fixture-service-token', native, codex=codex, codex_ready=True)))
        await client.start_server()
        try:
            for private in (True, False):
                payload = {'prompt': 'private', 'response_kind': 'buyer_research_turn'}
                if private:
                    payload['transport'] = 'codex'
                response = await client.post('/api/hermes/analyze', headers={'Authorization': 'Bearer fixture-service-token'}, json=payload)
                self.assertEqual(response.status, 504 if private else 502)
                self.assertEqual(await response.json(), {'error': 'codex_turn_timeout' if private else 'accounting_uncertain'})
        finally:
            await client.close()

    async def test_a_used_up_plan_comes_back_as_429(self):
        from aiohttp.test_utils import TestClient, TestServer
        def codex(payload):
            raise gateway.CodexFailed(429)
        client = TestClient(TestServer(gateway.create_app('fixture-service-token', lambda p: {}, codex=codex, codex_ready=True)))
        await client.start_server()
        try:
            r = await client.post('/api/hermes/analyze', headers={'Authorization': 'Bearer fixture-service-token'}, json={'prompt': 'x', 'transport': 'codex'})
            self.assertEqual(r.status, 429)
        finally:
            await client.close()

class PlanHandover(unittest.IsolatedAsyncioTestCase):
    """Intent (brief, 2026-12-21): a test account uses the Claude plan first and the ChatGPT plan when Claude is at its limit; when
    both are spent the refusal says when the search can run, and a spent plan is not asked again before then."""
    HEAD = {'Authorization': 'Bearer fixture-service-token'}

    @staticmethod
    def claude_limit(wait):
        error = RuntimeError('private diagnostic')
        body = {'type': 'error', 'error': {'type': 'rate_limit_error', 'message': 'private message'}, 'request_id': 'req_1'}
        error.status_code, error.body, error.sent_once = 429, body, True
        error.response = SimpleNamespace(headers={'request-id': 'req_1', 'retry-after': str(wait)})
        return error

    async def serve(self, claude, codex, clock):
        from aiohttp.test_utils import TestClient, TestServer
        client = TestClient(TestServer(gateway.create_app('fixture-service-token', claude, codex=codex, codex_ready=True, plans=gateway.PlanLedger(clock))))
        await client.start_server()
        return client

    async def ask(self, client):
        r = await client.post('/api/hermes/analyze', headers=self.HEAD, json={'prompt': 'p', 'transport': 'plans'})
        return r.status, await r.json()

    async def test_claude_first_then_chatgpt_at_its_limit_then_both_spent_with_the_time(self):
        now, calls = [1000.0], []
        def claude(payload):
            calls.append('claude')
            if now[0] < 1000.0:
                return {'response': 'c', 'model': gateway.MODEL}
            raise self.claude_limit(600)
        def codex(payload):
            calls.append('codex')
            if len(calls) > 3:
                raise gateway.CodexFailed(429)
            return {'response': 'x', 'model': 'chatgpt-codex'}
        client = await self.serve(claude, codex, lambda: now[0])
        try:
            self.assertEqual((await self.ask(client))[1]['model'], 'chatgpt-codex')
            self.assertEqual(calls, ['claude', 'codex'])
            now[0] = 1100.0
            self.assertEqual((await self.ask(client))[1]['model'], 'chatgpt-codex')
            self.assertEqual(calls, ['claude', 'codex', 'codex'])  # Claude is known spent until 1600: not asked again
            now[0] = 1700.0  # Claude's reset has passed, so it is asked again, refuses again, and ChatGPT is at its limit
            status, body = await self.ask(client)
            self.assertEqual(calls[3:], ['claude', 'codex'])
            self.assertEqual((status, body['error']), (429, 'provider_rate_limited'))
            self.assertEqual(body['retry_after_s'], 600)  # Claude's own reset is the earlier of the two
            now[0] = 1800.0
            calls.clear()
            self.assertEqual((await self.ask(client))[0], 429)
            self.assertEqual(calls, [])  # both known spent: nothing is asked
        finally:
            await client.close()

    async def test_a_failure_that_is_not_a_proven_limit_hands_nothing_over(self):
        calls = []
        def claude(payload):
            calls.append('claude')
            raise gateway.CodexFailed(500)
        def codex(payload):
            calls.append('codex')
            return {'response': 'x', 'model': 'chatgpt-codex'}
        client = await self.serve(claude, codex, lambda: 1000.0)
        try:
            self.assertEqual((await self.ask(client))[0], 502)
            self.assertEqual((await self.ask(client))[0], 502)
            self.assertEqual(calls, ['claude', 'claude'])
        finally:
            await client.close()

    async def test_health_says_whether_the_handover_is_on(self):
        client = await self.serve(lambda p: {}, lambda p: {}, lambda: 1000.0)
        try:
            health = await (await client.get('/health', headers=self.HEAD)).json()
            self.assertIs(health['plan_handover'], True)
            self.assertEqual(health['plans_spent_until'], {'claude': None, 'codex': None})
        finally:
            await client.close()


class ClaudeCodeRoute(unittest.TestCase):
    """Intent (brief, 2026-12-21): prefer calling Claude Code itself on the plan; a limit it reports is proof of a spent plan and
    carries its reset, and a login that is not a plan (an API key in use) is never answered."""
    ENV = {'PATH': '/usr/bin:/bin', 'HOME': '/home/tester'}

    @staticmethod
    def stream(*events):
        import json
        return '\n'.join(json.dumps(e) for e in events)

    INIT = {'type': 'system', 'subtype': 'init', 'apiKeySource': 'none', 'tools': [], 'model': 'claude-sonnet-5-5'}
    RESULT = {'type': 'result', 'subtype': 'success', 'is_error': False, 'result': 'hello', 'usage': {'input_tokens': 12, 'output_tokens': 3}, 'modelUsage': {'claude-sonnet-5-5': {}}}

    def run_with(self, stdout, code=0):
        seen = []
        def run(command, **kwargs):
            seen.append((command, kwargs))
            return SimpleNamespace(returncode=code, stdout=stdout, stderr='')
        return run, seen

    def test_one_plain_answer_with_no_tools_no_session_and_only_path_and_home(self):
        run, seen = self.run_with(self.stream(self.INIT, self.RESULT))
        out = gateway.claude_code_complete({'prompt': 'say hi'}, run=run, environ=self.ENV)
        self.assertEqual(out, {'response': 'hello', 'model': 'claude-sonnet-5-5', 'usage': {'input_tokens': 12, 'output_tokens': 3}, 'stop_reason': 'end_turn'})
        command, kwargs = seen[0]
        self.assertEqual(command[command.index('--tools') + 1], '')
        for flag in ('--no-session-persistence', '--restricted', '--safe-mode'):
            self.assertIn(flag, command)
        self.assertEqual(kwargs['env'], self.ENV)
        self.assertEqual(kwargs['input'], 'say hi')

    def test_2726_missing_cli_usage_is_not_replaced_with_zero_counters(self):
        for usage in (None, {'input_tokens': 12}, {'input_tokens': 12, 'output_tokens': 3, 'cache_read_input_tokens': 14}):
            with self.subTest(usage=usage):
                run, _ = self.run_with(self.stream(self.INIT, {**self.RESULT, 'usage': usage}))
                out = gateway.claude_code_complete({'prompt': 'Read the search request'}, run=run, environ=self.ENV)
                self.assertEqual(out['usage'], usage or {})

    def test_a_rejected_rate_limit_event_is_a_spent_plan_with_the_time_it_resets(self):
        info = {'status': 'rejected', 'resetsAt': 5000}
        run, _ = self.run_with(self.stream(self.INIT, {'type': 'rate_limit_event', 'rate_limit_info': info}, {**self.RESULT, 'is_error': True}))
        with self.assertRaises(gateway.ClaudeLimited) as caught:
            gateway.claude_code_complete({'prompt': 'x'}, run=run, environ=self.ENV, now=lambda: 4000)
        self.assertEqual(caught.exception.retry_after_s, 1000)

    def test_paid_overage_counts_as_the_limit(self):
        run, _ = self.run_with(self.stream(self.INIT, {'type': 'rate_limit_event', 'rate_limit_info': {'status': 'allowed', 'isUsingOverage': True}}, self.RESULT))
        with self.assertRaises(gateway.ClaudeLimited):
            gateway.claude_code_complete({'prompt': 'x'}, run=run, environ=self.ENV)

    def test_an_api_key_in_use_or_a_failed_run_is_never_an_answer(self):
        for init, code in (({**self.INIT, 'apiKeySource': 'ANTHROPIC_API_KEY'}, 0), (self.INIT, 1)):
            run, _ = self.run_with(self.stream(init, self.RESULT), code)
            with self.assertRaises(gateway.ClaudeFailed):
                gateway.claude_code_complete({'prompt': 'x'}, run=run, environ=self.ENV)

    def test_a_slow_research_turn_can_be_asked_again_and_other_slow_answers_cannot(self):
        import subprocess
        limits = []
        def run(command, **kwargs):
            limits.append(kwargs['timeout'])
            raise subprocess.TimeoutExpired(command, kwargs['timeout'])
        for kind in ('buyer_research_turn', 'buyer_qualify'):
            with self.assertRaises(gateway.CodexTurnTimeout):
                gateway.claude_code_complete({'prompt': 'x', 'response_kind': kind}, run=run, environ=self.ENV)
        for kind in ('buyer_candidates', None):
            with self.assertRaises(gateway.ClaudeFailed):
                gateway.claude_code_complete({'prompt': 'x', **({'response_kind': kind} if kind else {})}, run=run, environ=self.ENV)
        self.assertEqual(limits, [45, 45, 100, 100], 'two research turns must fit in the time the app waits')

    def test_a_team_read_runs_on_the_model_it_names_without_a_schema(self):
        run, seen = self.run_with(self.stream(self.INIT, self.RESULT))
        gateway.claude_code_complete({'prompt': 'x', 'model': 'claude-haiku-4-5', 'response_kind': 'buyer_team_read'}, run=run, environ=self.ENV)
        command = seen[0][0]
        self.assertEqual(command[command.index('--model') + 1], 'claude-haiku-4-5')
        self.assertNotIn('--json-schema', command)
        # Any other kind runs on the gateway's own model, whatever it names.
        run, seen = self.run_with(self.stream(self.INIT, self.RESULT))
        gateway.claude_code_complete({'prompt': 'x', 'model': 'claude-haiku-4-5', 'response_kind': 'buyer_company_kinds'}, run=run, environ=self.ENV)
        command = seen[0][0]
        self.assertEqual(command[command.index('--model') + 1], gateway.CLAUDE_CODE_MODEL)

    def test_a_team_read_is_answered_without_thinking_and_other_kinds_as_before(self):
        import json
        def settings(command):
            return json.loads(command[command.index('--settings') + 1]) if '--settings' in command else {}
        run, seen = self.run_with(self.stream(self.INIT, self.RESULT))
        gateway.claude_code_complete({'prompt': 'x', 'model': 'claude-haiku-4-5', 'response_kind': 'buyer_team_read'}, run=run, environ=self.ENV)
        command, kwargs = seen[0]
        self.assertIs(settings(command).get('alwaysThinkingEnabled'), False)
        # The settings files stay unread and the environment stays PATH and HOME.
        self.assertEqual(command[command.index('--setting-sources') + 1], '')
        self.assertEqual(kwargs['env'], self.ENV)
        for kind in ('buyer_research_turn', 'buyer_company_kinds', None):
            run, seen = self.run_with(self.stream(self.INIT, self.RESULT))
            gateway.claude_code_complete({'prompt': 'x', **({'response_kind': kind} if kind else {})}, run=run, environ=self.ENV)
            self.assertNotIn('alwaysThinkingEnabled', settings(seen[0][0]), kind)

    def test_the_model_asked_is_the_one_the_gateway_says_it_serves(self):
        # dazl stops a search whose answer comes from a model it has no price for.
        run, seen = self.run_with(self.stream(self.INIT, self.RESULT))
        gateway.claude_code_complete({'prompt': 'x'}, run=run, environ=self.ENV)
        command = seen[0][0]
        self.assertEqual(command[command.index('--model') + 1], gateway.MODEL)

    def test_a_proven_claude_code_limit_hands_over_to_chatgpt(self):
        ledger = gateway.PlanLedger(lambda: 100.0)
        def claude(payload):
            raise gateway.ClaudeLimited(300)
        out = gateway.plans_complete({'prompt': 'x'}, claude=claude, codex=lambda p: {'model': 'chatgpt-codex'}, ledger=ledger)
        self.assertEqual(out, {'model': 'chatgpt-codex'})
        self.assertEqual(ledger.spent_until('claude'), 400.0)


# The gateway process under test: the shipped serve() with the box's two apps (model gateway and search bridge), on the
# sockets the test passes the way systemd passes a .socket unit's. Its model call is a stand-in that, like the claude or
# codex run of a plan call, works in a child process; a turn whose prompt starts with HOLD waits there for the test.
RESTART_SERVICE = r'''
import asyncio, importlib.util, os, subprocess, sys
ops, release, started, model_port, search_port = sys.argv[1:6]
sys.path.insert(0, ops)
spec = importlib.util.spec_from_file_location('gateway_under_test', os.path.join(ops, 'hermes_buyer_gateway.py'))
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)
import transport_launcher

def complete(payload):
    if payload['prompt'].startswith('HOLD'):
        with open(started, 'w') as signal:
            signal.write('1')
        subprocess.run(['head', '-c1', release], check=True, capture_output=True)
    return {'response': '{"companies": []}', 'model': gateway.MODEL, 'usage': {'input_tokens': 2140, 'output_tokens': 96}, 'stop_reason': 'end_turn'}

async def fetch_source(client, source, query, upstream, locale=None):
    return [{'title': 'Office relocation notice', 'url': 'https://www.example.org/news/relocation', 'snippet': query}]
transport_launcher.fetch_source = fetch_source

async def main():
    await gateway.serve([(gateway.create_app('restart-fixture-token', complete=complete), int(model_port)),
                         (transport_launcher.search_app('http://searx.invalid'), int(search_port))])
asyncio.run(main())
'''


class RestartDrain(unittest.IsolatedAsyncioTestCase):
    """#2124: on 2026-12-20 the box's gateways died mid-search; the app counts a lost answer as possibly billed and ended
    the search with 0 leads. A restart (SIGTERM from systemd) must let the running call finish; a new question must wait
    for it before getting the busy answer, so the app's next try finds the next process (a drill of 2026-12-22 that
    turned questions away at once lost three of six companies); a question sent down a connection the caller kept open
    from before the stop must be answered, not cut (the same drill lost one that way, ending the search); and a question
    sent while the old process has gone and the new one is starting must wait for the new one instead of being refused."""

    async def test_a_restart_answers_the_running_call_and_the_next_process_answers_what_came_in_between(self):
        import asyncio, contextlib, json, re, signal, socket, subprocess, sys, tempfile
        from aiohttp import ClientSession, ClientTimeout, TCPConnector
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        script, release, started = (os.path.join(work.name, name) for name in ('service.py', 'release', 'started'))
        with open(script, 'w') as f:
            f.write(RESTART_SERVICE)
        os.mkfifo(release)
        os.mkfifo(started)
        # The test holds the listening sockets as systemd does across a restart.
        listeners = []
        for _ in range(2):
            sock = socket.socket()
            sock.bind(('127.0.0.1', 0))
            sock.listen(16)
            self.addCleanup(sock.close)
            listeners.append(sock)
        model_port, search_port = (sock.getsockname()[1] for sock in listeners)
        ops = str(Path(__file__).resolve().parent)

        def start():
            fds = [sock.fileno() for sock in listeners]
            handoff = 'LISTEN_PID=$$ LISTEN_FDS=2 exec "$0" "$@" 3<&%d 4<&%d %d<&- %d<&-' % (*fds, *fds)
            proc = subprocess.Popen(['sh', '-c', handoff, sys.executable, script, ops, release, started, str(model_port), str(search_port)],
                                    pass_fds=fds, stderr=subprocess.PIPE, text=True)
            self.addCleanup(proc.stderr.close)
            self.addCleanup(lambda: proc.poll() is None and proc.kill())
            return proc

        def through_fifo(path, mode):
            with open(path, mode) as fifo:
                return fifo.write('1') if mode == 'w' else fifo.read()

        def read_until(proc, word):
            seen = []
            for line in proc.stderr:
                seen.append(line)
                if line.startswith(word):
                    return seen
            self.fail('%s never logged; it wrote %r' % (word, seen))

        async def off_loop(blocking, unblock, *args):
            # A thread blocked on a fifo or a pipe outlives a cancelled wait and would keep the test run from ending, so a
            # wait that runs out first unblocks it: the other end of the fifo opened, or the gateway killed.
            waiting = asyncio.ensure_future(asyncio.to_thread(blocking, *args))
            if not (await asyncio.wait({waiting}, timeout=30))[0]:
                unblock()
                with contextlib.suppress(Exception):
                    await waiting
                self.fail('%s%r still waiting after 30 s' % (blocking.__name__, args[1:]))
            return waiting.result()

        def fifo(path, mode):
            other_end = os.O_RDONLY if mode == 'w' else os.O_WRONLY
            return off_loop(through_fifo, lambda: os.close(os.open(path, other_end | os.O_NONBLOCK)), path, mode)

        def logged(proc, word):
            return off_loop(read_until, proc.kill, proc, word)

        # This client opens a connection per request; the connection kept open between requests is `kept` below.
        client = ClientSession(headers={'Authorization': 'Bearer restart-fixture-token'}, timeout=ClientTimeout(total=30),
                               connector=TCPConnector(force_close=True))
        self.addAsyncCleanup(client.close)
        model = 'http://127.0.0.1:%d' % model_port

        async def kept_send(method, path, body=b''):
            kept_writer.write(b'%s %s HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer restart-fixture-token\r\n'
                              b'Content-Type: application/json\r\nContent-Length: %d\r\n\r\n%s' % (method, path, len(body), body))
            await kept_writer.drain()
            head = (await asyncio.wait_for(kept_reader.readuntil(b'\r\n\r\n'), 30)).decode().lower()
            body = json.loads(await kept_reader.readexactly(int(re.search(r'content-length: (\d+)', head).group(1))))
            return head.split(' ')[1], 'connection: close' in head, body

        async def ask(prompt):
            async with client.post(model + '/api/hermes/analyze', json={'prompt': prompt, 'max_tokens': 1024}) as response:
                return response.status, await response.json()

        async def health():
            async with client.get(model + '/health') as response:
                return response.status, (await response.json())['draining']

        old = start()
        self.assertEqual(await health(), (200, False))
        kept_reader, kept_writer = await asyncio.open_connection('127.0.0.1', model_port)
        self.addCleanup(kept_writer.close)
        status, closing, body = await kept_send(b'GET', b'/health')
        self.assertEqual((status, closing, body['draining']), ('200', False, False))
        held = asyncio.create_task(ask('HOLD research turn for the company on the evidence page'))
        await fifo(started, 'r')
        old.send_signal(signal.SIGTERM)
        await logged(old, 'gateway_draining')

        self.assertEqual(await health(), (200, True))
        turned = asyncio.create_task(ask('Research turn asked while the gateway stops'))
        async with client.post('http://127.0.0.1:%d/search' % search_port, json={'queries': ['companies announcing a new office']}) as response:
            self.assertEqual(response.status, 200)
        self.assertFalse(held.done())
        self.assertFalse(turned.done())

        await fifo(release, 'w')
        self.assertEqual((await held)[0], 200)
        self.assertEqual(await turned, (429, {'error': 'gateway_refused'}))
        question = json.dumps({'prompt': 'Research turn sent down the connection kept from before the stop', 'max_tokens': 1024})
        self.assertEqual(await kept_send(b'POST', b'/api/hermes/analyze', question.encode()),
                         ('429', True, {'error': 'gateway_refused'}))
        self.assertEqual(await asyncio.wait_for(kept_reader.read(), 30), b'')
        await logged(old, 'gateway_drained')
        self.assertEqual(await asyncio.to_thread(old.wait, 20), 0)

        between = asyncio.create_task(ask('Research turn asked between the two processes'))
        new = start()
        status, answer = await between
        self.assertEqual((status, answer['response']), (200, '{"companies": []}'))
        new.send_signal(signal.SIGTERM)
        self.assertEqual(await asyncio.to_thread(new.wait, 20), 0)


class StopHolding(unittest.IsolatedAsyncioTestCase):
    """#2124: while the gateway stops, a question that has not run waits for the running calls and then gets the busy
    answer, which the app may safely ask again. A question still waiting for a slot when the stop began waits for the
    running calls only, not for other waiting questions; and every held question is answered before its caller gives up
    or the stop's own wait runs out, since an unanswered question counts as possibly billed."""

    async def serve_eight_running(self):
        import asyncio, threading
        from aiohttp import ClientSession, ClientTimeout, web
        release, all_entered, lock, started = threading.Event(), threading.Event(), threading.Lock(), []

        def complete(payload):
            with lock:
                started.append(payload['prompt'])
                if len(started) == 8:
                    all_entered.set()
            release.wait(20)
            return {'response': '{"companies": []}', 'model': gateway.MODEL, 'usage': {'input_tokens': 2140, 'output_tokens': 96}}

        app = gateway.create_app('local-fixture', complete=complete)
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        self.addAsyncCleanup(runner.cleanup)
        await web.TCPSite(runner, '127.0.0.1', 0).start()
        url = 'http://127.0.0.1:%d' % runner.addresses[0][1]
        client = ClientSession(headers={'Authorization': 'Bearer local-fixture'}, timeout=ClientTimeout(total=40))
        self.addAsyncCleanup(client.close)

        async def ask(prompt, deadline_ms=None):
            headers = {} if deadline_ms is None else {gateway.DEADLINE_HEADER: str(deadline_ms)}
            async with client.post(url + '/api/hermes/analyze', headers=headers, json={'prompt': prompt}) as response:
                return response.status, await response.json()

        running = [asyncio.create_task(ask('Research turn %d' % i)) for i in range(8)]
        self.addAsyncCleanup(asyncio.gather, *running, return_exceptions=True)
        self.addCleanup(release.set)
        self.assertTrue(await asyncio.to_thread(all_entered.wait, 5))
        return app[gateway.drain_key()], ask, running, release, started, client, url

    async def test_questions_waiting_for_a_slot_at_the_stop_are_answered_busy_once_the_running_calls_finish(self):
        import asyncio
        drain, ask, running, release, started, client, url = await self.serve_eight_running()
        queued = [asyncio.create_task(ask('Research turn queued before the stop %d' % i)) for i in range(2)]
        for _ in range(100):
            async with client.get(url + '/health') as response:
                if (await response.json())['admission']['queued'] == 2:
                    break
            await asyncio.sleep(0.01)
        drain.draining, drain.ends = True, asyncio.get_running_loop().time() + gateway.DRAIN_MAX_S
        new = asyncio.create_task(ask('Research turn asked after the stop'))
        await asyncio.sleep(0.3)
        self.assertFalse(any(task.done() for task in queued + [new]))
        release.set()
        self.assertEqual([status for status, _ in await asyncio.gather(*running)], [200] * 8)
        answers = await asyncio.wait_for(asyncio.gather(*queued, new), 3)
        self.assertEqual(answers, [(429, {'error': 'gateway_refused'})] * 3)
        self.assertEqual(len(started), 8)

    async def test_a_held_question_is_answered_before_its_caller_or_the_stop_gives_up(self):
        import asyncio, time
        drain, ask, running, release, started, client, url = await self.serve_eight_running()
        loop = asyncio.get_running_loop()
        drain.draining, drain.ends = True, loop.time() + gateway.DRAIN_MAX_S
        # The app sends its own give-up time; 11.5 s from now leaves 1.5 s before the busy answer is due.
        began = loop.time()
        self.assertEqual(await ask('Research turn with little time left', int(time.time() * 1000) + 11500),
                         (429, {'error': 'gateway_refused'}))
        self.assertLess(loop.time() - began, 4)
        drain.ends = loop.time() + 11.5
        began = loop.time()
        self.assertEqual(await ask('Research turn with time to spare', int(time.time() * 1000) + 100000),
                         (429, {'error': 'gateway_refused'}))
        self.assertLess(loop.time() - began, 4)
        self.assertFalse(any(task.done() for task in running))
        release.set()
        self.assertEqual([status for status, _ in await asyncio.gather(*running)], [200] * 8)
        self.assertEqual(len(started), 8)


class SocketHandoff(unittest.TestCase):
    def test_sockets_named_for_another_process_are_not_taken_and_no_child_sees_them(self):
        # systemd names the process its sockets are for (LISTEN_PID, sd_listen_fds(3)); a gateway started by another
        # program that kept these variables must not take that process's descriptors as its listening sockets.
        environ = {'LISTEN_PID': str(os.getppid()), 'LISTEN_FDS': '2', 'LISTEN_FDNAMES': 'model:search', 'HOME': '/home/gateway'}
        self.assertEqual(gateway.listening_sockets(environ), {})
        self.assertEqual(environ, {'HOME': '/home/gateway'})


if __name__ == '__main__':
    unittest.main()
