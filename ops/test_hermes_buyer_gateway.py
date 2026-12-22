import importlib.util
import os
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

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
            return SimpleNamespace(messages=SimpleNamespace(create=create), close=lambda: None, max_retries=0)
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

    def test_the_plan_can_be_asked_as_two_questions_and_a_research_record_places_the_organisation(self):
        SCHEMAS = gateway.SCHEMAS
        self.assertEqual(set(SCHEMAS['buyer_company_plan']['required']), (set(SCHEMAS['buyer_plan']['required']) - {'venues'}) | {'rival_types', 'local_queries'})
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
                build=lambda *a, **kw: SimpleNamespace(messages=SimpleNamespace(create=create), close=close, max_retries=0),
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

    async def test_native_client_must_have_zero_retries_before_it_sends(self):
        from aiohttp.test_utils import TestClient, TestServer

        class Limited(RuntimeError):
            status_code = 429
            body = {'type': 'error', 'error': {'type': 'rate_limit_error', 'message': 'Rate limit exceeded'}, 'request_id': 'req_1'}
            response = SimpleNamespace(headers={'request-id': 'req_1'})

        class FixedRetryClient(SimpleNamespace):
            @property
            def max_retries(self):
                return 2

            @max_retries.setter
            def max_retries(self, _):
                pass

        dispatches = []
        headers = {'Authorization': 'Bearer fixture-service-token'}
        for client, expected in (
            (SimpleNamespace(max_retries=2), (429, {'error': 'provider_rate_limited'})),
            (FixedRetryClient(), (400, {'error': 'invalid_completion'})),
            (SimpleNamespace(), (400, {'error': 'invalid_completion'})),
        ):
            def create(**kwargs):
                dispatches.append(client.max_retries)
                raise Limited()

            client.messages = SimpleNamespace(create=create)
            client.close = lambda: None

            def complete(payload):
                return gateway.complete_once(payload,
                    resolve=lambda **kw: {'provider': 'anthropic', 'api_mode': 'anthropic_messages', 'api_key': 'fixture'},
                    build=lambda *a, **kw: client, kwargs_for=lambda **kw: {k: kw[k] for k in ('model', 'messages', 'max_tokens')})

            with self.subTest(client=client):
                async with TestClient(TestServer(gateway.create_app('fixture-service-token', complete, codex_ready=False))) as http:
                    response = await http.post('/api/hermes/analyze', headers=headers,
                                               json={'prompt': 'Reply with one word: hello.', 'max_tokens': 128})
                    self.assertEqual((response.status, await response.json()), expected)
        self.assertEqual(dispatches, [0])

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

    def test_claude_dispatch_uses_the_caller_budget_not_the_service_environment(self):
        run, seen = self.run_with(self.stream(self.INIT, self.RESULT))
        environ = {**self.ENV, 'CLAUDE_CODE_MAX_OUTPUT_TOKENS': '32000', 'CLAUDE_CODE_MAX_RETRIES': '10',
                   'CLAUDE_CODE_RETRY_WATCHDOG': '1', 'ANTHROPIC_API_KEY': 'fixture-only',
                   'DAZL_HERMES_GATEWAY_TOKEN': 'fixture-service-token'}
        for request, cap in (({'max_tokens': 128}, '128'), ({}, str(gateway.MAX_TOKENS))):
            with self.subTest(cap=cap):
                seen.clear()
                out = gateway.claude_code_complete({'prompt': 'Reply with one word: hello.', **request}, run=run, environ=environ)
                self.assertEqual(out, {'response': 'hello', 'model': 'claude-sonnet-5-5', 'usage': {'input_tokens': 12, 'output_tokens': 3}, 'stop_reason': 'end_turn'})
                [(command, kwargs)] = seen
                self.assertEqual(command[command.index('--tools') + 1], '')
                for flag in ('--no-session-persistence', '--restricted', '--safe-mode'):
                    self.assertIn(flag, command)
                self.assertEqual(command[command.index('--max-turns') + 1], '1')
                self.assertEqual(kwargs['env'], {
                    'PATH': '/usr/bin:/bin', 'HOME': '/home/tester', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1',
                    'CLAUDE_CODE_MAX_OUTPUT_TOKENS': cap, 'CLAUDE_CODE_MAX_RETRIES': '0',
                    'CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK': '1',
                })
                self.assertEqual(kwargs['input'], 'Reply with one word: hello.')

    def test_invalid_budget_does_not_launch_claude(self):
        run, seen = self.run_with(self.stream(self.INIT, self.RESULT))
        for cap in (0, 4097, True, '128'):
            with self.subTest(cap=cap), self.assertRaisesRegex(ValueError, 'invalid_completion_limit'):
                gateway.claude_code_complete({'prompt': 'Reply with one word: hello.', 'max_tokens': cap}, run=run, environ=self.ENV)
        self.assertEqual(seen, [])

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

    def test_a_proven_claude_code_limit_hands_over_to_chatgpt(self):
        ledger = gateway.PlanLedger(lambda: 100.0)
        def claude(payload):
            raise gateway.ClaudeLimited(300)
        out = gateway.plans_complete({'prompt': 'x'}, claude=claude, codex=lambda p: {'model': 'chatgpt-codex'}, ledger=ledger)
        self.assertEqual(out, {'model': 'chatgpt-codex'})
        self.assertEqual(ledger.spent_until('claude'), 400.0)


class ClaudeCodeAdmission(unittest.IsolatedAsyncioTestCase):
    async def test_unverified_cli_is_not_advertised_or_dispatched(self):
        """A CLI version not proven to make one model request is neither advertised nor run."""
        from aiohttp.test_utils import TestClient, TestServer
        headers = {'Authorization': 'Bearer fixture-service-token'}
        prompt = {'prompt': 'Reply with one word: hello.', 'max_tokens': 128}
        cli = []
        native = []

        def unexpected_cli(*args, **kwargs):
            cli.append((args, kwargs))
            raise AssertionError('The unverified CLI must not run')

        def native_complete(payload):
            native.append(payload)
            return {'response': 'Hello', 'model': gateway.MODEL}

        with patch.dict(os.environ, {'DAZL_CLAUDE_CODE': '1', 'DAZL_CLAUDE_COMMAND': '/usr/bin/claude'}), \
             patch.object(gateway, 'CLAUDE_CODE_BOUNDED_VERSIONS', frozenset()), \
             patch('shutil.which', return_value='/usr/bin/claude'), \
             patch.object(gateway, 'claude_code_complete', unexpected_cli), \
             patch.object(gateway, 'native_complete', native_complete):
            for native_auth in (False, True):
                with self.subTest(native_auth=native_auth), patch.object(gateway, 'native_subscription_auth', return_value=native_auth):
                    app = gateway.create_app('fixture-service-token', codex_ready=True)
                    async with TestClient(TestServer(app)) as client:
                        health = await (await client.get('/health', headers=headers)).json()
                        result = await client.post('/api/hermes/analyze', headers=headers, json={**prompt, 'transport': 'plans'})
                        self.assertFalse(health['claude_code'])
                        self.assertIs(health['plan_handover'], native_auth)
                        self.assertTrue(health['codex_test'])
                        if native_auth:
                            self.assertEqual((result.status, await result.json()), (200, {'response': 'Hello', 'model': gateway.MODEL}))
                        else:
                            self.assertEqual((result.status, await result.json()), (400, {'error': 'invalid_completion'}))
        self.assertEqual(cli, [])
        self.assertEqual(native, [prompt])

    async def test_only_the_proven_cli_is_admitted_at_startup_and_at_dispatch(self):
        from aiohttp.test_utils import TestClient, TestServer
        headers = {'Authorization': 'Bearer fixture-service-token'}
        request = {'prompt': 'Reply with one word: hello.', 'max_tokens': 128, 'transport': 'plans'}
        executable = '/usr/bin/claude'
        admitted, unverified = '2.1.352 (Claude Code)', '2.1.353 (Claude Code)'
        versions = iter((unverified, admitted, admitted, unverified))
        launches = []
        checked = []

        def run(command, **kwargs):
            if command[-1] == '--version':
                checked.append(command)
                return subprocess.CompletedProcess(command, 0, stdout=next(versions) + '\n')
            launches.append((command[0], kwargs['input']))
            stream = ClaudeCodeRoute.stream(ClaudeCodeRoute.INIT, ClaudeCodeRoute.RESULT)
            return subprocess.CompletedProcess(command, 0, stdout=stream)

        with patch.dict(os.environ, {'DAZL_CLAUDE_CODE': '1', 'DAZL_CLAUDE_COMMAND': 'claude'}), \
             patch.object(gateway, 'CLAUDE_CODE_BOUNDED_VERSIONS', {admitted}), \
             patch('shutil.which', return_value=executable), patch('subprocess.run', run), \
             patch.object(gateway, 'native_subscription_auth', return_value=False):
            async with TestClient(TestServer(gateway.create_app('fixture-service-token', codex_ready=True))) as client:
                health = await (await client.get('/health', headers=headers)).json()
                self.assertFalse(health['claude_code'])
                self.assertFalse(health['plan_handover'])
                result = await client.post('/api/hermes/analyze', headers=headers, json=request)
                self.assertEqual(result.status, 400)
            async with TestClient(TestServer(gateway.create_app('fixture-service-token', codex_ready=True))) as client:
                health = await (await client.get('/health', headers=headers)).json()
                self.assertTrue(health['claude_code'])
                self.assertTrue(health['plan_handover'])
                result = await client.post('/api/hermes/analyze', headers=headers, json=request)
                self.assertEqual((result.status, (await result.json())['response']), (200, 'hello'))
                after_upgrade = await client.post('/api/hermes/analyze', headers=headers, json=request)
                self.assertEqual((after_upgrade.status, await after_upgrade.json()),
                                 (502, {'error': 'completion_unavailable'}))
        self.assertEqual(checked, [[executable, '--version']] * 4)
        self.assertEqual(launches, [(executable, request['prompt'])])


if __name__ == '__main__':
    unittest.main()
